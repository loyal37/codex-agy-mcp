import { readFileSync } from 'node:fs';
import { mkdtemp, rmdir } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';
import { AgyClient } from './agy.mjs';
import { GitClient } from './git.mjs';
import { Jobs } from './jobs.mjs';
import { Store } from './store.mjs';
import { diagnostic, directory, isTerminal, jobIdPattern, settingsFromEnv } from './util.mjs';

const { version: VERSION } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const id = z.string().regex(jobIdPattern).describe('Job ID returned by this bridge.');
const folder = z.string().min(1).describe('Absolute local directory path.');
const prompt = z.string().min(1).max(240_000).refine(value => Boolean(value.trim()), 'Prompt must not be blank.');
const label = z.string().min(1).max(200).refine(value => !value.startsWith('-') && !value.includes('\0'));
const mode = z.enum(['plan', 'accept-edits', 'auto', 'inherit']);
const effort = z.enum(['low', 'medium', 'high', 'xhigh', 'max']);
const timeoutMs = z.number().int().min(1000).max(7_200_000);
const waitMs = z.number().int().min(0).default(0)
  .describe('Requested wait in milliseconds. Zero returns immediately. Each call waits for up to 45000 ms and reports any shorter applied budget.');
const disableSlashCommands = z.boolean().optional()
  .describe('Treat slash commands as literal text. plan requires expansion, so omit this or use false with plan.');
const contextFiles = z.array(z.string().min(1)).max(20).default([])
  .describe('Explicit UTF-8 text attachments, relative to cwd or absolute, at most 128 KiB combined.');
const jsonSchema = z.record(z.string(), z.unknown()).optional()
  .describe('Optional JSON Schema for the final response, passed to the official agy CLI.');
const offset = z.number().int().nonnegative().default(0);
const maxChars = z.number().int().min(100).max(80_000).default(24_000);
const patchChars = z.number().int().min(100).default(24_000);
const gitContext = z.boolean().describe('Capture a local read-only Git patch and provide it to agy as review evidence.');
const states = z.enum(['queued', 'running', 'succeeded', 'failed', 'cancelled', 'timed_out', 'interrupted']);

const instructions = [
  'Delegate bounded tasks to the official local Google Antigravity agent.',
  'Pass the real project directory as cwd and describe the expected deliverable.',
  'Use plan mode for review and analysis. Use a worktree when an implementation should stay separate from the source checkout.',
  'For reviews of Git changes, set gitContext: true so the bridge captures the patch locally.',
  'Use agy_status or agy_events for progress, agy_result for the answer and agy_diff to verify Git changes.',
  'When waiting for a job to finish, keep polling agy_status until it reaches a terminal state.',
  'The CLI uses its own account, permission settings and tools.',
].join(' ');

function tool(server, name, description, inputSchema, options, handler) {
  const { readOnly = false, openWorld = false, destructive = false } = options;
  server.registerTool(name, {
    description, inputSchema,
    annotations: { readOnlyHint: readOnly, openWorldHint: openWorld, destructiveHint: destructive },
  }, async (args, context) => {
    try {
      const value = await handler(args, context?.mcpReq?.signal ?? context?.signal);
      return {
        content: [{ type: 'text', text: JSON.stringify(value) }],
        structuredContent: value,
      };
    } catch (error) {
      const value = {
        error: {
          code: error?.code || 'BRIDGE_ERROR',
          message: diagnostic(error?.message ?? error),
          details: error?.details,
        },
      };
      return { isError: true, content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value };
    }
  });
}

async function inspect(agy, settings, store, probeAuth, signal) {
  const details = await agy.check(signal);
  const info = {
    bridgeVersion: VERSION, ...details, platform: process.platform,
    stateDir: store.stateDir, concurrency: settings.concurrency, auth: 'unknown',
  };
  if (!probeAuth) return info;
  const cwd = await mkdtemp(path.join(store.stateDir, 'auth-probe-'));
  try {
    const result = await agy.run({
      mode: 'plan', timeoutMs: 25_000, additionalDirs: [], disableSlashCommands: false,
    }, { cwd, prompt: 'Reply exactly AGY_MCP_OK without using tools.', signal });
    return {
      ...info,
      auth: result.state === 'succeeded' ? 'verified'
        : result.error?.code === 'AGY_AUTH_REQUIRED' ? 'required' : 'unknown',
      probe: { state: result.state, error: result.error, reply: result.response.slice(0, 120) },
    };
  } finally {
    await rmdir(cwd).catch(error => {
      if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
    });
  }
}

function register(server, { agy, jobs, settings, store }) {
  const query = { readOnly: true };
  const external = { openWorld: true };
  const waitForJob = async (jobId, timeout, signal) => {
    const job = await jobs.status(jobId, timeout, signal);
    return isTerminal(job.state) ? { ...await jobs.result(jobId, 0, 12_000), job } : { job };
  };

  tool(server, 'agy_check',
    'Check the installed CLI, available flags and bridge configuration. probeAuth sends a small fixed prompt from an empty directory.',
    z.object({ probeAuth: z.boolean().default(false) }), { ...query, ...external },
    ({ probeAuth }, signal) => inspect(agy, settings, store, probeAuth, signal));

  tool(server, 'agy_catalog', 'List models, custom agents, or saved conversations using official agy commands.',
    z.object({ kind: z.enum(['models', 'agents', 'conversations']), cwd: folder.optional() }),
    { ...query, ...external }, async ({ kind, cwd }, signal) => agy.catalog(kind, cwd ? await directory(cwd) : undefined, signal));

  tool(server, 'agy_delegate',
    'Queue a new Antigravity task. Workspace mode sees the current checkout. Worktree mode creates a separate branch from committed HEAD.',
    z.object({
      prompt, cwd: folder, mode: mode.default('plan'), isolation: z.enum(['workspace', 'worktree']).default('workspace'),
      model: label.optional().describe('Model slug from agy_catalog. Omit to use your CLI settings.'),
      effort: effort.optional(), agent: label.optional(), sandbox: z.boolean().default(false),
      timeoutMs: timeoutMs.default(600_000), additionalDirs: z.array(folder).max(16).default([]),
      contextFiles, jsonSchema, gitContext: gitContext.default(false), disableSlashCommands, waitMs,
    }), external,
    async ({ waitMs, ...spec }, signal) => waitForJob(await jobs.enqueue(spec), waitMs, signal));

  tool(server, 'agy_status', 'Read job status or wait briefly for it to reach a terminal state.',
    z.object({ id, waitMs }), query, (args, signal) => jobs.status(args.id, args.waitMs, signal));

  tool(server, 'agy_list', 'List recent recorded jobs, optionally filtered by state.',
    z.object({ state: states.optional(), limit: z.number().int().min(1).max(100).default(20) }),
    query, ({ state, limit }) => jobs.list(state, limit));

  tool(server, 'agy_events', 'Page through lifecycle updates, response snippets, tool names, and diagnostics.',
    z.object({ id, after: z.number().int().nonnegative().default(0), limit: z.number().int().min(1).max(100).default(30) }),
    query, ({ id, after, limit }) => jobs.events(id, after, limit));

  tool(server, 'agy_result', 'Read the final answer, usage, structured output, permission denials, and process status.',
    z.object({ id, offset, maxChars }), query, (args) => jobs.result(args.id, args.offset, args.maxChars));

  tool(server, 'agy_cancel', 'Request cancellation of a queued or running job. Use agy_status to confirm it has stopped.',
    z.object({ id }), {}, ({ id }) => jobs.cancel(id));

  tool(server, 'agy_continue', 'Start a new turn in the saved conversation using its original workspace and settings.',
    z.object({
      id, prompt, contextFiles, jsonSchema, mode: mode.optional(), model: label.optional(),
      effort: effort.optional(), agent: label.optional(), timeoutMs: timeoutMs.optional(),
      sandbox: z.boolean().optional(), gitContext: gitContext.optional(), disableSlashCommands, waitMs,
    }), external, async ({ id, waitMs, ...request }, signal) => {
      const overrides = Object.fromEntries(Object.entries(request).filter(([, value]) => value !== undefined));
      return waitForJob(await jobs.continue(id, overrides), waitMs, signal);
    });

  tool(server, 'agy_diff',
    'Capture a complete local Git patch and optionally return an inline page. Use format:file for the full patch path, or snapshotId for stable subsequent pages. Pass one untracked file to include its content.',
    z.object({
      id, file: z.string().min(1).optional().describe('File path relative to the Git root.'),
      offset, maxChars: patchChars, format: z.enum(['inline', 'file']).default('inline'),
      snapshotId: z.string().regex(jobIdPattern).optional().describe('Use the exact saved patch for this job.'),
    }),
    query, ({ id, ...args }, signal) => jobs.diff(id, { ...args, signal }));

  tool(server, 'agy_release_worktree', 'Remove a clean, finished worktree created by the bridge. Its Git branch is kept.',
    z.object({ id }), { destructive: true }, ({ id }, signal) => jobs.releaseWorktree(id, signal));
}

export async function serve({
  settings = settingsFromEnv(),
  agy = new AgyClient(settings),
  git = new GitClient(settings),
} = {}) {
  const store = new Store(settings.stateDir);
  await store.init();
  const jobs = new Jobs({ store, agy, git, concurrency: settings.concurrency });
  let shutdown;
  const stopJobs = () => { shutdown ??= jobs.shutdown(); return shutdown; };
  const handle = serveStdio(() => {
    const server = new McpServer({ name: 'codex-agy-mcp', version: VERSION }, { instructions });
    register(server, { agy, jobs, settings, store });
    server.server.onclose = () => {
      void stopJobs().catch(error => console.error(diagnostic(error.message)));
    };
    return server;
  });
  const close = async () => {
    await stopJobs();
    await handle.close();
  };
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => { void close().catch(error => console.error(diagnostic(error.message))); });
  }
  return { close };
}

async function main() {
  if (process.argv[2] !== '--doctor') { await serve(); return; }
  const settings = settingsFromEnv();
  const store = new Store(settings.stateDir);
  await store.init();
  const result = await inspect(new AgyClient(settings), settings, store, process.argv.includes('--probe-auth'));
  console.log(JSON.stringify(result, null, 2));
  if (process.argv.includes('--probe-auth') && result.auth !== 'verified') process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(`codex-agy-mcp: ${diagnostic(error.message)}`);
    process.exitCode = 1;
  });
}
