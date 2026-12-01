import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { within } from '../src/util.mjs';

const fixture = fileURLToPath(new URL('./fixtures/server.mjs', import.meta.url));

async function setup(t) {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(path.join(temp, 'codex-agy-mcp-test-'));
  const workspace = path.join(root, 'project with spaces');
  const stateDir = path.join(root, 'state files');
  const clients = [];
  await mkdir(workspace);
  t.after(async () => {
    await Promise.allSettled(clients.map(({ client }) => client.close()));
    const resolved = await realpath(root);
    assert.ok(within(temp, resolved) && resolved !== temp);
    await rm(resolved, { recursive: true, force: true, maxRetries: 5 });
  });

  async function connect() {
    const client = new Client({ name: 'bridge-test', version: '1.0.0' });
    const transport = new StdioClientTransport({
      command: process.execPath, args: [fixture], cwd: workspace, stderr: 'pipe',
      env: { ...process.env, AGY_MCP_STATE_DIR: stateDir, AGY_MCP_MAX_JOBS: '1' },
    });
    clients.push({ client });
    await client.connect(transport);
    return client;
  }
  return { workspace, stateDir, connect };
}

function git(cwd, ...args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  return result.stdout.trim();
}

async function call(client, name, args = {}, shouldFail = false) {
  const result = await client.callTool({ name: `agy_${name}`, arguments: args });
  assert.equal(Boolean(result.isError), shouldFail, JSON.stringify(result));
  return result.structuredContent ?? JSON.parse(result.content[0].text);
}

async function finished(client, id) {
  const status = await call(client, 'status', { id, waitMs: 6500 });
  assert.ok(['succeeded', 'failed', 'cancelled', 'timed_out'].includes(status.state), JSON.stringify(status));
  return call(client, 'result', { id });
}

async function waitForInit(client, id) {
  for (let i = 0; i < 30; i++) {
    if ((await call(client, 'events', { id })).events.some(event => event.kind === 'init')) return;
    await pause(100);
  }
  assert.fail('agy fixture did not start');
}

test('MCP stdio advertises tools, stores structured results, and resumes a conversation from a new connection', { timeout: 30_000 }, async t => {
  const { workspace, connect } = await setup(t);
  await writeFile(path.join(workspace, '备注.txt'), '明确附带的中文上下文', 'utf8');
  const client = await connect();
  const tools = await client.listTools();
  assert.equal(tools.tools.length, 11);
  const check = await call(client, 'check', { probeAuth: true });
  assert.equal(check.auth, 'verified');
  assert.equal(check.probe.reply, 'AGY_MCP_OK');
  const catalog = await call(client, 'catalog', { kind: 'models' });
  assert.match(catalog.text, /gemini-fixture/);
  const result = await call(client, 'delegate', {
    cwd: workspace, prompt: '分析这个样例', contextFiles: ['备注.txt'], model: 'gemini-fixture',
    jsonSchema: { type: 'object', properties: { answer: { type: 'string' } } }, waitMs: 5000,
  });
  assert.equal(result.job.state, 'succeeded');
  assert.equal(result.job.options.disableSlashCommands, false);
  assert.equal(result.job.hasResponse, true);
  assert.match(result.response.text, /明确附带的中文上下文/);
  assert.deepEqual(result.structuredOutput, { answer: 'fixture' });
  assert.equal(result.usage.total_tokens, 17);
  const firstPage = await call(client, 'events', { id: result.job.id, limit: 2 });
  assert.equal(firstPage.more, true);
  const tail = await call(client, 'events', { id: result.job.id, after: firstPage.nextAfter });
  assert.ok(tail.events.some(event => event.kind === 'result'));
  await client.close();

  const next = await connect();
  assert.equal((await call(next, 'list')).jobs[0].id, result.job.id);
  const followup = await call(next, 'continue', { id: result.job.id, prompt: '继续', waitMs: 5000 });
  assert.equal(followup.conversationId, result.conversationId);
  assert.equal(followup.turns, 2);
  assert.deepEqual(followup.structuredOutput, { answer: 'fixture' });
  assert.equal(followup.job.parentId, result.job.id);
});

test('Queue, cross-client cancellation, hard timeout, auth detection and invalid results have distinct outcomes', { timeout: 35_000 }, async t => {
  const { workspace, connect } = await setup(t);
  const first = await connect();
  const second = await connect();
  const start = prompt => call(first, 'delegate', { cwd: workspace, prompt });
  const started = await start('slow task');
  await waitForInit(first, started.job.id);
  const queued = await start('this request should stay queued');
  assert.equal(queued.job.state, 'queued');
  await call(second, 'cancel', { id: queued.job.id });
  assert.equal((await finished(first, queued.job.id)).state, 'cancelled');
  await call(second, 'cancel', { id: started.job.id });
  assert.equal((await finished(first, started.job.id)).state, 'cancelled');
  const timed = await call(first, 'delegate', { cwd: workspace, prompt: 'slow task', timeoutMs: 1000 });
  const longWait = await call(first, 'status', { id: timed.job.id, waitMs: 780_000 });
  assert.equal(longWait.state, 'timed_out');
  assert.equal(longWait.wait.requestedMs, 780_000);
  assert.equal(longWait.wait.appliedMs, 45_000);
  const auth = await start('simulate auth');
  assert.equal((await finished(first, auth.job.id)).error.code, 'AGY_AUTH_REQUIRED');
  assert.doesNotMatch(JSON.stringify(await call(first, 'events', { id: auth.job.id })), /state=fixture/);
  const incomplete = await start('no terminal result');
  assert.equal((await finished(first, incomplete.job.id)).error.code, 'AGY_NO_RESULT');
  const denial = await start('simulate denial');
  const soft = await finished(first, denial.job.id);
  assert.equal(soft.state, 'succeeded');
  assert.equal(soft.completion, 'answered_with_permission_denials');
  assert.match(soft.permissionDenials[0], /approval/);
});

test('Plan mode conflicts and empty answers have explicit errors, including legacy saved jobs', { timeout: 30_000 }, async t => {
  const { workspace, stateDir, connect } = await setup(t);
  const client = await connect();
  const conflict = await call(client, 'delegate', { cwd: workspace, prompt: 'review', disableSlashCommands: true }, true);
  assert.equal(conflict.error.code, 'PLAN_REQUIRES_SLASH_COMMANDS');
  const ignored = await call(client, 'delegate', { cwd: workspace, prompt: 'simulate ignored plan', waitMs: 4500 });
  assert.equal(ignored.error.code, 'AGY_PLAN_MODE_UNAVAILABLE');

  const blocked = await call(client, 'delegate', { cwd: workspace, prompt: 'simulate blocked git', waitMs: 4500 });
  assert.equal(blocked.state, 'failed');
  assert.equal(blocked.error.code, 'AGY_PERMISSION_DENIED');
  assert.equal(blocked.exitCode, 0);
  assert.equal(blocked.agyStatus, 'SUCCESS');
  assert.equal(blocked.hasResponse, false);
  assert.equal(blocked.job.permissionDenials, 2);
  const empty = await call(client, 'delegate', { cwd: workspace, prompt: 'simulate blank answer', waitMs: 4500 });
  assert.equal(empty.error.code, 'AGY_EMPTY_RESPONSE');

  const id = randomUUID();
  const conversationId = randomUUID();
  const legacyDir = path.join(stateDir, 'jobs', id);
  await mkdir(legacyDir);
  await writeFile(path.join(legacyDir, 'job.json'), JSON.stringify({
    id, sessionKey: id, state: 'succeeded', phase: 'complete', createdAt: '2026-01-01T00:00:00Z',
    sourceCwd: workspace, cwd: workspace, conversationId, permissionDenials: 1,
    options: { mode: 'plan', isolation: 'workspace', disableSlashCommands: true, timeoutMs: 5000, additionalDirs: [] },
  }));
  await writeFile(path.join(legacyDir, 'result.json'), JSON.stringify({
    state: 'succeeded', exitCode: 0, agyStatus: 'SUCCESS', response: '', permissionDenials: ['Permission denied'],
  }));
  await writeFile(path.join(legacyDir, 'events.ndjson'), JSON.stringify({ seq: 1, kind: 'lifecycle', phase: 'complete', state: 'succeeded' }) + '\n');
  assert.equal((await call(client, 'status', { id })).state, 'failed');
  assert.equal((await call(client, 'result', { id })).error.code, 'AGY_PERMISSION_DENIED');
  assert.equal((await call(client, 'events', { id })).events[0].state, 'failed');
  assert.ok((await call(client, 'list', { state: 'failed' })).jobs.some(job => job.id === id));
  const resumed = await call(client, 'continue', { id, prompt: 'review from earlier context', waitMs: 4500 });
  assert.equal(resumed.state, 'succeeded');
  assert.equal(resumed.job.options.disableSlashCommands, false);
  assert.equal(resumed.conversationId, conversationId);
});

test('Git worktrees isolate edits, expose a newly created file as a patch, and prevent concurrent follow-up', { timeout: 40_000 }, async t => {
  const { workspace, connect } = await setup(t);
  const moduleDir = path.join(workspace, 'nested module');
  await mkdir(moduleDir);
  await writeFile(path.join(moduleDir, 'tracked.txt'), 'original\n');
  git(workspace, 'init', '-b', 'main');
  git(workspace, 'add', '--', '.');
  git(workspace, '-c', 'user.name=Bridge Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'Fixture');
  const one = await connect();
  const two = await connect();
  const edited = await call(one, 'delegate', {
    cwd: moduleDir, isolation: 'worktree', mode: 'accept-edits', prompt: 'edit files', waitMs: 8000,
  });
  assert.equal(edited.state, 'succeeded', JSON.stringify(edited));
  assert.equal(await readFile(path.join(moduleDir, 'tracked.txt'), 'utf8'), 'original\n');
  assert.equal(git(workspace, 'status', '--short'), '');
  const diff = await call(one, 'diff', { id: edited.job.id });
  assert.match(diff.patch.text, /from AGY fixture/);
  assert.deepEqual(diff.untracked, ['nested module/new file.txt']);
  const untracked = await call(one, 'diff', { id: edited.job.id, file: 'nested module/new file.txt' });
  assert.match(untracked.patch.text, /\+new content/);
  const rejected = await call(one, 'release_worktree', { id: edited.job.id }, true);
  assert.equal(rejected.error.code, 'GIT_FAILED');
  const running = await call(one, 'continue', { id: edited.job.id, prompt: 'slow task' });
  const busy = await call(two, 'continue', { id: edited.job.id, prompt: 'conflicting turn' }, true);
  assert.equal(busy.error.code, 'SESSION_BUSY');
  await call(two, 'cancel', { id: running.job.id });
  await finished(one, running.job.id);

  const clean = await call(one, 'delegate', { cwd: moduleDir, isolation: 'worktree', prompt: 'inspect only', waitMs: 6000 });
  assert.equal(clean.state, 'succeeded');
  const released = await call(two, 'release_worktree', { id: clean.job.id });
  assert.equal(released.released, true);
  assert.equal((await call(one, 'status', { id: clean.job.id })).worktreeReleased, true);
  assert.equal(git(workspace, 'branch', '--list', released.branch), released.branch);
});

test('Large review patches are available as complete files and page against a stable snapshot', { timeout: 30_000 }, async t => {
  const { workspace, connect } = await setup(t);
  const file = path.join(workspace, 'tracked.txt');
  await writeFile(file, 'original\n');
  git(workspace, 'init', '-b', 'main');
  git(workspace, 'add', '--', 'tracked.txt');
  git(workspace, '-c', 'user.name=Bridge Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'Fixture');
  await writeFile(file, 'a'.repeat(4 * 1024 * 1024) + '\nEND-OF-TEST-PATCH\n');
  const client = await connect();
  const result = await call(client, 'delegate', {
    cwd: workspace, prompt: 'verify large patch', gitContext: true, sandbox: true, waitMs: 7000,
  });
  assert.equal(result.state, 'succeeded');
  assert.equal(result.job.gitContext.attachment, 'file');
  const snapshotId = result.job.gitContext.artifact.snapshotId;
  const snapshot = await call(client, 'diff', { id: result.job.id, snapshotId, format: 'file' });
  const patch = await readFile(snapshot.artifact.path);
  assert.ok(patch.length > 4 * 1024 * 1024);
  assert.equal(snapshot.artifact.sha256, createHash('sha256').update(patch).digest('hex'));
  assert.equal(snapshot.artifact.sizeBytes, patch.length);
  assert.equal(snapshot.baseCommit, git(workspace, 'rev-parse', 'HEAD'));

  await writeFile(file, 'worktree changed after review capture\n');
  const firstPage = await call(client, 'diff', { id: result.job.id, snapshotId, maxChars: 900_000 });
  assert.equal(firstPage.appliedMaxChars, 80_000);
  assert.equal(firstPage.patch.nextOffset, 80_000);
  const oldTail = await call(client, 'diff', { id: result.job.id, snapshotId, offset: snapshot.artifact.totalChars - 200 });
  assert.match(oldTail.patch.text, /\+END-OF-TEST-PATCH\n$/);
  const fresh = await call(client, 'diff', { id: result.job.id });
  assert.notEqual(fresh.artifact.sha256, snapshot.artifact.sha256);
  assert.match(fresh.patch.text, /worktree changed after review capture/);
});
