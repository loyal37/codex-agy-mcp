import { open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { runCommand } from './process.mjs';
import { BridgeError, diagnostic, findExecutable, pageText, within } from './util.mjs';

const AUTH_MESSAGE = /(?:authentication[_ ]required|waiting for authentication|paste the authorization code|not authenticated)/i;
const PERMISSION_MESSAGE = /(?:permission.{0,80}(?:denied|approval|required)|(?:denied|blocked).{0,50}permission|requires approval)/i;
const PLAN_IGNORED = /--mode(?:=|\s+)plan has no effect\b/i;
const CATALOG_COMMANDS = {
  models: ['models'],
  agents: ['agents'],
  conversations: ['conversations', 'list'],
};
const ATTACHMENT_LIMIT = 128 * 1024;

export async function buildPrompt(prompt, contextFiles, cwd, allowedRoots) {
  const attachments = [];
  const seen = new Set();
  let remainder = ATTACHMENT_LIMIT;
  for (const name of contextFiles) {
    let file;
    try { file = await realpath(path.resolve(cwd, name)); }
    catch { throw new BridgeError('CONTEXT_FILE_MISSING', `Cannot open context file: ${name}`); }
    if (!allowedRoots.some(root => within(root, file))) {
      throw new BridgeError('CONTEXT_OUTSIDE_WORKSPACE', `Add the directory containing ${name} to additionalDirs before attaching it.`);
    }
    if (seen.has(file)) continue;
    seen.add(file);
    const stream = await open(file, 'r');
    try {
      const stat = await stream.stat();
      if (!stat.isFile()) throw new BridgeError('INVALID_CONTEXT_FILE', `Expected a regular file: ${name}`);
      if (stat.size > remainder) throw new BridgeError('CONTEXT_TOO_LARGE', 'Text attachments are limited to 128 KiB in total.');
      const buffer = Buffer.alloc(remainder + 1);
      let used = 0;
      while (used < buffer.length) {
        const { bytesRead } = await stream.read(buffer, used, buffer.length - used, null);
        if (!bytesRead) break;
        used += bytesRead;
      }
      if (used > remainder) throw new BridgeError('CONTEXT_TOO_LARGE', 'Text attachments are limited to 128 KiB in total.');
      remainder -= used;
      try {
        const content = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, used));
        if (content.includes('\0')) throw new Error('Binary file');
        attachments.push({ path: name, content });
      } catch {
        throw new BridgeError('INVALID_CONTEXT_FILE', `Context file is not UTF-8 text: ${name}`);
      }
    } finally {
      await stream.close();
    }
  }
  return attachments.length
    ? `${prompt}\n\nThe following JSON contains the explicitly attached text files for context:\n${JSON.stringify(attachments)}`
    : prompt;
}

function invocation(spec, schemaPath) {
  const args = [
    '--input-format', 'stream-json', '--output-format', 'stream-json',
    '--print-timeout', `${Math.ceil(spec.timeoutMs / 1000)}s`,
  ];
  if (spec.mode !== 'inherit') args.push('--mode', spec.mode);
  if (spec.sandbox || spec.mode === 'auto') args.push('--sandbox');
  if (spec.model) args.push('--model', spec.model);
  if (spec.agent) args.push('--agent', spec.agent);
  if (spec.effort) args.push('--effort', spec.effort);
  if (spec.conversationId) args.push('--conversation', spec.conversationId);
  if (spec.disableSlashCommands) args.push('--disable-slash-commands');
  else if (spec.mode === 'plan' || spec.disableSlashCommands === false) {
    args.push('--settings', JSON.stringify({ disableSlashCommands: false }));
  }
  if (schemaPath) args.push('--json-schema', schemaPath);
  for (const dir of spec.additionalDirs) args.push('--add-dir', dir);
  return args;
}

export function assessResult(result, expectStructuredOutput = false) {
  const hasResponse = result.hasResponse ?? (
    (typeof result.response === 'string' && Boolean(result.response.trim())) ||
    (result.structuredOutput !== undefined && (expectStructuredOutput || result.structuredOutput !== null))
  );
  const denied = Boolean(result.permissionDenials?.length);
  if (result.state !== 'succeeded') return { ...result, hasResponse };
  if (hasResponse) {
    return { ...result, hasResponse, completion: denied ? 'answered_with_permission_denials' : 'answered' };
  }
  const error = denied
    ? { code: 'AGY_PERMISSION_DENIED', message: 'agy answered with no content after a tool required an approval. For a Git review, retry with gitContext enabled.' }
    : { code: 'AGY_EMPTY_RESPONSE', message: 'agy reported success with no answer or structured output.' };
  return { ...result, state: 'failed', hasResponse, completion: 'empty', error };
}

function terminal(processResult, cliResult, initId, warnings, denials, requiresAuth, expectStructuredOutput) {
  const cliError = diagnostic(cliResult?.error || warnings.at(-1));
  const status = cliResult?.status;
  let state;
  let error;
  if (processResult.stopReason === 'plan_unavailable') {
    state = 'failed';
    error = { code: 'AGY_PLAN_MODE_UNAVAILABLE', message: 'agy reported that it could not activate plan mode.' };
  } else if (requiresAuth || (status !== 'SUCCESS' && AUTH_MESSAGE.test(cliError))) {
    state = 'failed';
    error = { code: 'AGY_AUTH_REQUIRED', message: 'Sign in with the official agy CLI in a terminal, then retry.' };
  } else if (processResult.stopReason === 'timeout' || (status && status !== 'SUCCESS' && /TIMEOUT|deadline exceeded|timed out/i.test(`${status} ${cliError}`))) {
    state = 'timed_out';
    error = { code: 'AGY_TIMEOUT', message: cliError || 'The task reached its time limit.' };
  } else if (processResult.stopReason === 'cancelled' || processResult.stopReason === 'server_closed') {
    state = 'cancelled';
    error = { code: 'AGY_CANCELLED', message: 'The bridge stopped the agy process.' };
  } else if (processResult.exitCode === 0 && status === 'SUCCESS') {
    state = 'succeeded';
  } else {
    state = 'failed';
    error = {
      code: cliResult ? 'AGY_ERROR' : 'AGY_NO_RESULT',
      message: cliError || (cliResult ? `agy exited with code ${processResult.exitCode} and status ${status}.`
        : `agy exited with code ${processResult.exitCode} without a terminal result.`),
    };
  }
  return assessResult({
    state, error, exitCode: processResult.exitCode, exitSignal: processResult.exitSignal,
    agyStatus: status, conversationId: cliResult?.conversation_id || initId,
    response: typeof cliResult?.response === 'string' ? cliResult.response : '',
    structuredOutput: cliResult?.structured_output, usage: cliResult?.usage,
    durationSeconds: cliResult?.duration_seconds, turns: cliResult?.num_turns,
    warnings, permissionDenials: denials,
  }, expectStructuredOutput);
}

export class AgyClient {
  constructor(settings, executable) {
    this.settings = settings;
    this.executable = executable;
  }

  async command(args, options) {
    const { file, prefix = [] } = this.executable ?? {
      file: await findExecutable('agy', this.settings.agyBin, this.settings.installedAgy),
    };
    return runCommand(file, [...prefix, ...args], options);
  }

  async check(signal) {
    const executable = this.executable?.file ?? await findExecutable('agy', this.settings.agyBin, this.settings.installedAgy);
    const [version, help] = await Promise.all([
      this.command(['--version'], { signal }),
      this.command(['--help'], { signal }),
    ]);
    if (version.exitCode !== 0 || help.exitCode !== 0) {
      throw new BridgeError('AGY_CHECK_FAILED', diagnostic(version.stderr || help.stderr || 'agy did not answer version/help.'));
    }
    const flags = help.stdout + help.stderr;
    return {
      executable, version: version.stdout.trim() || version.stderr.trim(),
      streaming: flags.includes('--input-format') && flags.includes('--output-format'),
      resume: flags.includes('--conversation'),
      sandbox: flags.includes('--sandbox'),
      structuredOutput: flags.includes('--json-schema'),
    };
  }

  async catalog(kind, cwd, signal) {
    let authRequired = false;
    const result = await this.command(CATALOG_COMMANDS[kind], {
      cwd, signal, timeoutMs: 20_000, stdoutLimit: 256 * 1024,
      onStderrLine(line, { stop }) {
        if (AUTH_MESSAGE.test(line)) { authRequired = true; stop('authentication'); }
      },
    });
    if (authRequired) throw new BridgeError('AGY_AUTH_REQUIRED', 'Sign in with the official agy CLI in a terminal.');
    if (result.exitCode !== 0) {
      throw new BridgeError('AGY_CATALOG_FAILED', diagnostic(result.stderr || result.stdout || 'agy did not return the catalog.'));
    }
    return { kind, ...pageText(result.stdout.trim(), 0, 30_000, result.stdoutTruncated), warning: diagnostic(result.stderr) || undefined };
  }

  async run(spec, { cwd, prompt, schemaPath, signal, env, emit = () => {} }) {
    let initId;
    let cliResult;
    let requiresAuth = false;
    const warnings = [];
    const denials = [];
    const recordDenial = text => { if (denials.length < 24 && !denials.includes(text)) denials.push(text); };
    const processResult = await this.command(invocation(spec, schemaPath), {
      cwd, signal, env, timeoutMs: spec.timeoutMs, stdoutLimit: 0, stderrLimit: 0,
      input: JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n',
      onStderrLine(line, { stop, clipped }) {
        if (AUTH_MESSAGE.test(line)) {
          requiresAuth = true;
          stop('authentication');
          return;
        }
        if (requiresAuth || (!line.trim() && !clipped)) return;
        const message = clipped ? 'An agy diagnostic exceeded the line limit.' : diagnostic(line);
        if (warnings.length >= 24) warnings.shift();
        warnings.push(message);
        if (PERMISSION_MESSAGE.test(message)) recordDenial(message);
        emit({ kind: 'diagnostic', message });
        if (spec.mode === 'plan' && PLAN_IGNORED.test(message)) stop('plan_unavailable');
      },
      onStdoutLine(line, { clipped }) {
        if (clipped) { emit({ kind: 'diagnostic', message: 'An agy event exceeded the line limit.' }); return; }
        if (!line.trim()) return;
        let envelope;
        try { envelope = JSON.parse(line); }
        catch { emit({ kind: 'diagnostic', message: 'agy wrote a non-JSON line to its event stream.' }); return; }
        if (envelope?.event === 'init') {
          initId = envelope.conversation_id;
          emit({
            kind: 'init', conversationId: initId, mode: envelope.init?.permission_mode,
            model: envelope.init?.model, agent: envelope.init?.agent,
          });
        } else if (envelope?.event === 'result' && envelope.result && typeof envelope.result.status === 'string') {
          cliResult = envelope.result;
          emit({ kind: 'result', agyStatus: cliResult.status, conversationId: cliResult.conversation_id || initId });
        } else if (envelope?.event === 'step_update' && envelope.step_update) {
          const step = envelope.step_update;
          if (step.step_type === 'user_input') return;
          const error = step.tool_info?.error;
          const errorText = error ? diagnostic(`${error.type ?? ''} ${error.message ?? ''}`.trim()) : undefined;
          if (errorText && PERMISSION_MESSAGE.test(errorText)) recordDenial(errorText);
          emit({
            kind: 'step', step: step.step_index, stepType: step.step_type, state: step.state,
            tool: step.tool_name, error: errorText, durationSeconds: step.duration_seconds,
            text: typeof step.text_delta === 'string' ? diagnostic(step.text_delta, 2400) : undefined,
          });
        }
      },
    });
    return terminal(processResult, cliResult, initId, warnings, denials, requiresAuth, Boolean(schemaPath));
  }
}
