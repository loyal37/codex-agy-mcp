import { constants } from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

export class BridgeError extends Error {
  constructor(code, message, details) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

export const windows = process.platform === 'win32';
export const terminalStates = new Set(['succeeded', 'failed', 'cancelled', 'timed_out', 'interrupted']);
export const isTerminal = state => terminalStates.has(state);
export const jobIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export function settingsFromEnv(env = process.env) {
  const parent = windows && env.LOCALAPPDATA
    ? env.LOCALAPPDATA
    : env.XDG_STATE_HOME || path.join(homedir(), '.local', 'state');
  const concurrency = Number(env.AGY_MCP_MAX_JOBS ?? 2);
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 16) {
    throw new BridgeError('INVALID_CONFIG', 'AGY_MCP_MAX_JOBS must be an integer from 1 to 16.');
  }
  return {
    stateDir: path.resolve(env.AGY_MCP_STATE_DIR ?? path.join(parent, 'codex-agy-mcp')),
    agyBin: env.AGY_MCP_BIN,
    gitBin: env.AGY_MCP_GIT_BIN,
    installedAgy: windows && env.LOCALAPPDATA
      ? path.join(env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe')
      : path.join(homedir(), '.local', 'bin', 'agy'),
    concurrency,
  };
}

async function isExecutable(file) {
  try {
    if (windows && !/\.(?:exe|com)$/i.test(file)) return false;
    if (!(await stat(file)).isFile()) return false;
    await access(file, windows ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export async function findExecutable(name, override, preferred) {
  if (override) {
    if (path.isAbsolute(override) && await isExecutable(override)) return override;
    throw new BridgeError('INVALID_EXECUTABLE', `Configure an absolute path to the native ${name} executable.`);
  }
  const filename = windows ? `${name}.exe` : name;
  const pathCandidates = (process.env.PATH ?? '').split(path.delimiter)
    .map(entry => entry.trim().replace(/^"|"$/g, ''))
    .filter(entry => path.isAbsolute(entry))
    .map(entry => path.join(entry, filename));
  for (const candidate of [preferred, ...pathCandidates]) {
    if (candidate && await isExecutable(candidate)) return candidate;
  }
  throw new BridgeError('EXECUTABLE_MISSING', `Could not find the native ${name} executable on this machine.`);
}

export function within(parent, file) {
  const relative = path.relative(parent, file);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

export async function directory(file, label = 'Working directory') {
  if (!path.isAbsolute(file)) throw new BridgeError('INVALID_PATH', `${label} must be an absolute path.`);
  try {
    const resolved = await realpath(file);
    if ((await stat(resolved)).isDirectory()) return resolved;
  } catch {}
  throw new BridgeError('DIRECTORY_MISSING', `${label} is not an accessible directory: ${file}`);
}

export function diagnostic(value, limit = 3000) {
  return String(value ?? '')
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/https?:\/\/accounts\.google\.com\/\S+/gi, '[Google sign-in URL]')
    .replace(/(\bBearer\s+)[\w.+/~=-]+/gi, '$1[redacted]')
    .replace(/\b(?:ya29\.|AIza)[\w.-]{18,}/g, '[redacted]')
    .replace(/(?:^|[\s=])4\/[A-Za-z0-9_-]{30,}/g, ' [authorization code]')
    .slice(0, limit);
}

export function pageText(text, offset, limit, sourceTruncated = false) {
  const start = Math.min(offset, text.length);
  const end = Math.min(start + limit, text.length);
  return {
    text: text.slice(start, end),
    offset: start,
    nextOffset: end < text.length ? end : null,
    totalChars: text.length,
    sourceTruncated,
  };
}
