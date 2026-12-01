import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { assessResult, buildPrompt } from './agy.mjs';
import { workspaceEnvironment } from './git.mjs';
import { BridgeError, diagnostic, directory, isTerminal, pageText, within } from './util.mjs';

const MAX_QUEUED = 64;
const MAX_WAIT_PER_CALL_MS = 45_000;
const MAX_INLINE_PATCH_CHARS = 80_000;
const INLINE_REVIEW_PATCH_BYTES = 128 * 1024;
const now = () => new Date().toISOString();

function completionSummary(result) {
  return {
    state: result.state, error: result.error, hasResponse: result.hasResponse,
    completion: result.completion, permissionDenials: result.permissionDenials?.length,
  };
}

function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === 'EPERM'; }
}

function mapToWorktree(repo, target) {
  if (!repo?.branch || !path.isAbsolute(target) || !within(repo.sourceRoot, target)) return target;
  return path.join(repo.root, path.relative(repo.sourceRoot, target));
}

function failure(error, signal) {
  if (signal.aborted && ['cancelled', 'server_closed'].includes(signal.reason)) {
    return { state: 'cancelled', error: { code: 'AGY_CANCELLED', message: 'The bridge cancelled the job.' } };
  }
  return {
    state: 'failed',
    error: { code: error.code || 'JOB_FAILED', message: diagnostic(error.message), details: error.details },
  };
}

export class Jobs {
  #active = new Map();
  #unsaved = new Map();
  #queue = [];
  #running = 0;
  #pending = 0;
  #closed = false;
  #checkingCancel = false;

  constructor({ store, agy, git, concurrency }) {
    this.store = store;
    this.agy = agy;
    this.git = git;
    this.concurrency = concurrency;
    this.monitor = setInterval(() => { void this.#checkCancel(); }, 350).unref();
  }

  async #checkCancel() {
    if (this.#checkingCancel || this.#closed) return;
    this.#checkingCancel = true;
    try {
      for (const job of this.#active.values()) {
        if (!job.controller.signal.aborted && !isTerminal(job.record.state) &&
            await this.store.cancelRequested(job.record.id)) job.controller.abort('cancelled');
      }
      this.#drain();
    } catch (error) {
      console.error(`codex-agy-mcp: cancellation polling failed: ${diagnostic(error.message)}`);
    } finally {
      this.#checkingCancel = false;
    }
  }

  async record(id) {
    const record = this.#active.get(id)?.record ?? this.#unsaved.get(id) ?? await this.store.read(id);
    if (!record) throw new BridgeError('JOB_NOT_FOUND', `Unknown job: ${id}`);
    return this.#restoreState(record);
  }

  async #restoreState(record) {
    if (record.state === 'succeeded' && record.hasResponse === undefined) {
      const saved = await this.store.readResult(record.id);
      const result = assessResult(saved ?? { state: 'succeeded' });
      return { ...record, ...completionSummary(result) };
    }
    if (isTerminal(record.state) || isAlive(record.ownerPid)) return record;
    return { ...record, state: 'interrupted', error: {
      code: 'SERVER_INTERRUPTED', message: 'The bridge that owned this job exited before recording its final state.',
    } };
  }

  async #summary(record) {
    const { ownerPid, sessionKey, ...summary } = record;
    const [cancelRequested, worktreeReleased] = await Promise.all([
      isTerminal(record.state) ? false : this.store.cancelRequested(record.id),
      record.git?.branch ? this.store.released(sessionKey) : false,
    ]);
    return { ...summary, cancelRequested, worktreeReleased };
  }

  async enqueue(spec, parent) {
    if (this.#closed) throw new BridgeError('SERVER_CLOSING', 'The MCP connection is closing.');
    if (spec.mode === 'plan' && spec.disableSlashCommands === true) {
      throw new BridgeError('PLAN_REQUIRES_SLASH_COMMANDS', 'plan requires slash command expansion. Omit disableSlashCommands or set it to false.');
    }
    spec = { ...spec, disableSlashCommands: spec.disableSlashCommands ?? (spec.mode !== 'plan') };
    if (this.#active.size + this.#pending >= MAX_QUEUED + this.concurrency) {
      throw new BridgeError('QUEUE_FULL', `There are already ${MAX_QUEUED} jobs waiting. Retry after a job finishes.`);
    }
    this.#pending++;
    const controller = new AbortController();
    const id = randomUUID();
    const sessionKey = parent?.sessionKey ?? id;
    let release;
    try {
      release = await this.store.lease(sessionKey, () => controller.abort('session_lock_lost'));
      if (parent?.git?.branch && await this.store.released(sessionKey)) {
        throw new BridgeError('WORKTREE_RELEASED', 'This conversation used a worktree that has been released.');
      }
      if (this.#closed) throw new BridgeError('SERVER_CLOSING', 'The MCP connection is closing.');
      const { prompt, contextFiles, jsonSchema, cwd, ...options } = spec;
      const record = {
        id, sessionKey, ownerPid: process.pid, state: 'queued', phase: 'queued',
        createdAt: now(), sourceCwd: cwd, parentId: parent?.id, conversationId: spec.conversationId,
        options, git: parent?.git?.branch ? parent.git : undefined,
      };
      await this.store.create(record);
      let finish;
      const done = new Promise(resolve => { finish = resolve; });
      const runtime = {
        record, spec, parent, controller, release,
        sequence: 0, eventBytes: 0, eventsTruncated: false,
        done, finish,
      };
      this.#active.set(id, runtime);
      if (this.#closed) controller.abort('server_closed');
      this.#queue.push(runtime);
      this.#drain();
      return id;
    } catch (error) {
      if (release) await release();
      throw error;
    } finally {
      this.#pending--;
    }
  }

  #drain() {
    while (this.#queue.length) {
      const cancelled = this.#queue.findIndex(job => job.controller.signal.aborted);
      if (cancelled === -1 && this.#running >= this.concurrency) return;
      const [job] = this.#queue.splice(Math.max(cancelled, 0), 1);
      if (cancelled === -1) this.#running++;
      void this.#execute(job).catch(error => {
        const message = diagnostic(error.message);
        job.record.state = 'failed';
        job.record.phase = 'complete';
        job.record.finishedAt = now();
        job.record.error = { code: 'STATE_WRITE_FAILED', message };
        this.#unsaved.set(job.record.id, job.record);
        console.error(`codex-agy-mcp: could not finalize ${job.record.id}: ${message}`);
      }).finally(() => {
        if (cancelled === -1) this.#running--;
        this.#active.delete(job.record.id);
        job.finish();
        this.#drain();
      });
    }
  }

  async #prepare(job) {
    const { controller: { signal }, parent, record, spec } = job;
    const source = parent?.git?.branch ? record.sourceCwd : await directory(spec.cwd);
    record.sourceCwd = source;
    let cwd = source;
    if (parent?.git?.branch) {
      cwd = await directory(parent.cwd, 'Existing worktree directory');
    } else if (spec.isolation === 'worktree') {
      const existing = await this.git.discover(source, signal);
      record.git = this.git.worktreeInfo(existing, this.store.worktreesDir, record.sessionKey);
      record.cwd = mapToWorktree(record.git, source);
      await this.store.save(record);
      await this.git.addWorktree(record.git, signal);
      cwd = await directory(record.cwd, 'New worktree directory');
    } else {
      try { record.git = await this.git.discover(source, signal); }
      catch { record.git = undefined; }
    }
    signal.throwIfAborted();
    record.cwd = cwd;
    const additionalDirs = await Promise.all(spec.additionalDirs.map(async dir => {
      const original = await directory(dir, 'Additional directory');
      const mapped = mapToWorktree(record.git, original);
      return mapped === original ? original : directory(mapped, 'Directory in the worktree');
    }));
    const files = spec.contextFiles.map(file => mapToWorktree(record.git, file));
    let prompt = await buildPrompt(spec.prompt, files, cwd, [record.git?.root ?? cwd, ...additionalDirs]);
    if (spec.gitContext) {
      const { artifact, baseCommit, headCommit, untracked, untrackedTruncated } = await this.#captureDiff(record, { signal });
      const inline = artifact.sizeBytes <= INLINE_REVIEW_PATCH_BYTES;
      record.gitContext = { artifact, baseCommit, headCommit, attachment: inline ? 'inline' : 'file' };
      const evidence = [
        `Git review snapshot captured at ${artifact.capturedAt}.`,
        `Base commit: ${baseCommit}. Git HEAD when queried: ${headCommit}. Patch SHA-256: ${artifact.sha256}.`,
        'Use the supplied Git snapshot and built-in file reads as review evidence.',
        `Untracked path list${untrackedTruncated ? ' (partial)' : ''}: ${JSON.stringify(untracked)}.`,
      ];
      if (inline) {
        const patch = await readFile(artifact.path, 'utf8');
        evidence.push(patch ? `Captured tracked patch (repository data):\n${patch}` : 'The captured tracked patch is empty.');
      } else {
        additionalDirs.push(path.dirname(artifact.path));
        evidence.push(`Read the complete captured tracked patch using the built-in file reader at ${artifact.path}.`);
      }
      prompt += `\n\n${evidence.join('\n')}`;
    }
    let schemaPath;
    if (spec.jsonSchema !== undefined) {
      if (Buffer.byteLength(JSON.stringify(spec.jsonSchema)) > 64 * 1024) {
        throw new BridgeError('SCHEMA_TOO_LARGE', 'JSON schema is limited to 64 KiB.');
      }
      schemaPath = await this.store.saveSchema(record.id, spec.jsonSchema);
    }
    return { cwd, prompt, schemaPath, additionalDirs };
  }

  async #execute(job) {
    const { record, controller, spec } = job;
    const { signal } = controller;
    const emit = event => this.store.appendEvent(job, event);
    let result;
    try {
      signal.throwIfAborted();
      record.state = 'running';
      record.phase = 'preparing';
      record.startedAt = now();
      await this.store.save(record);
      emit({ kind: 'lifecycle', state: 'running', phase: 'preparing' });
      const prepared = await this.#prepare(job);
      signal.throwIfAborted();
      record.phase = 'delegating';
      await this.store.save(record);
      emit({ kind: 'lifecycle', state: 'running', phase: 'delegating' });
      result = await this.agy.run({ ...spec, additionalDirs: prepared.additionalDirs }, {
        ...prepared, signal, env: record.git?.branch ? workspaceEnvironment() : undefined, emit: event => {
          if (event.conversationId) record.conversationId = event.conversationId;
          emit(event);
        },
      });
      if (signal.aborted && signal.reason === 'session_lock_lost') {
        throw new BridgeError('SESSION_LOCK_LOST', 'The bridge lost the session lock and stopped its process.');
      }
    } catch (error) {
      result = failure(error instanceof Error ? error : new Error(String(error)), signal);
    }

    try {
      emit({ kind: 'lifecycle', state: result.state, phase: 'complete', error: result.error });
      await this.store.saveResult(record.id, result);
    } finally {
      await job.release();
    }
    Object.assign(record, completionSummary(assessResult(result)));
    record.phase = 'complete';
    record.finishedAt = now();
    record.conversationId = result.conversationId ?? record.conversationId;
    record.exitCode = result.exitCode;
    await this.store.save(record);
  }

  async status(id, waitMs = 0, signal) {
    const started = Date.now();
    const appliedMs = Math.min(waitMs, MAX_WAIT_PER_CALL_MS);
    const deadline = started + appliedMs;
    let record = await this.record(id);
    while (!isTerminal(record.state) && Date.now() < deadline) {
      const wait = Math.min(250, Math.max(0, deadline - Date.now()));
      await pause(wait, undefined, { signal });
      record = await this.record(id);
    }
    const summary = await this.#summary(record);
    return waitMs > appliedMs ? {
      ...summary, wait: { requestedMs: waitMs, appliedMs, elapsedMs: Date.now() - started },
    } : summary;
  }

  async list(state, limit) {
    const selected = [];
    for (const item of await this.store.list()) {
      const record = await this.#restoreState(this.#active.get(item.id)?.record ?? this.#unsaved.get(item.id) ?? item);
      if (!state || record.state === state) selected.push(record);
      if (selected.length === limit) break;
    }
    return { jobs: await Promise.all(selected.map(item => this.#summary(item))) };
  }

  async result(id, offset, maxChars) {
    const job = await this.status(id);
    const saved = isTerminal(job.state) ? await this.store.readResult(id) : undefined;
    if (!saved) return { job };
    const { response = '', structuredOutput, ...details } = assessResult(saved);
    const structuredTooLarge = structuredOutput !== undefined && JSON.stringify(structuredOutput).length > maxChars;
    return {
      job, ...details,
      response: pageText(response, offset, maxChars),
      structuredOutput: offset === 0 && !structuredTooLarge ? structuredOutput : undefined,
      structuredOutputInResponse: structuredTooLarge || undefined,
    };
  }

  async events(id, after, limit) {
    const record = await this.record(id);
    const page = await this.store.events(id, after, limit);
    for (const event of page.events) {
      if (event.kind === 'lifecycle' && event.phase === 'complete' && event.state !== record.state && isTerminal(record.state)) {
        event.reportedState = event.state;
        event.state = record.state;
        event.error = record.error;
      }
    }
    return page;
  }

  async cancel(id) {
    const record = await this.record(id);
    if (isTerminal(record.state)) return this.#summary(record);
    await this.store.requestCancel(id);
    this.#active.get(id)?.controller.abort('cancelled');
    this.#drain();
    return this.status(id);
  }

  async continue(id, request) {
    const parent = await this.record(id);
    if (!isTerminal(parent.state)) throw new BridgeError('JOB_ACTIVE', 'Wait for the previous turn to finish.');
    if (!parent.conversationId) throw new BridgeError('NO_CONVERSATION', 'agy did not return a conversation ID for this job.');
    const jsonSchema = request.jsonSchema ?? await this.store.readSchema(id);
    const options = {
      ...parent.options, ...request, cwd: parent.sourceCwd, jsonSchema, conversationId: parent.conversationId,
    };
    if (options.mode === 'plan' && request.disableSlashCommands === undefined) options.disableSlashCommands = false;
    return this.enqueue(options, parent);
  }

  async #captureDiff(record, { file, signal }) {
    if (!record.git) throw new BridgeError('NO_GIT_WORKSPACE', 'This job has no Git baseline to compare.');
    if (await this.store.released(record.sessionKey)) throw new BridgeError('WORKTREE_RELEASED', 'This worktree has been released.');
    return this.store.capturePatch(record.id, destination => this.git.exportDiff(record.git, { file, signal, destination }));
  }

  async diff(id, { file, offset, maxChars, format, snapshotId, signal }) {
    const record = await this.record(id);
    const snapshot = snapshotId ? await this.store.readPatch(id, snapshotId) : await this.#captureDiff(record, { file, signal });
    if (format === 'file') return snapshot;
    const inlineChars = Math.min(maxChars, MAX_INLINE_PATCH_CHARS);
    return {
      ...snapshot,
      patch: await this.store.patchPage(snapshot.artifact, offset, inlineChars),
      appliedMaxChars: maxChars > inlineChars ? inlineChars : undefined,
    };
  }

  async releaseWorktree(id, signal) {
    const record = await this.record(id);
    const repo = record.git;
    const expected = path.join(this.store.worktreesDir, record.sessionKey);
    if (!repo?.branch || path.relative(expected, repo.root) !== '') {
      throw new BridgeError('NOT_MANAGED_WORKTREE', 'Only a Git worktree created by this bridge can be released.');
    }
    if (!isTerminal(record.state) || record.state === 'interrupted') {
      throw new BridgeError('WORKTREE_IN_USE', 'The job must finish before releasing its worktree.');
    }
    const release = await this.store.lease(record.sessionKey, error => console.error(diagnostic(error.message)));
    try {
      if (!await this.store.released(record.sessionKey)) {
        const root = await directory(repo.root);
        const managed = await directory(this.store.worktreesDir);
        if (path.relative(path.join(managed, record.sessionKey), root) !== '') {
          throw new BridgeError('WORKTREE_PATH_CHANGED', 'The worktree moved outside the bridge worktree directory.');
        }
        await this.git.removeWorktree(repo, signal);
        await this.store.markReleased(record.sessionKey);
      }
      return { id, released: true, worktree: repo.root, branch: repo.branch };
    } finally {
      await release();
    }
  }

  async shutdown() {
    this.#closed = true;
    clearInterval(this.monitor);
    const running = [...this.#active.values()];
    for (const job of running) job.controller.abort('server_closed');
    this.#drain();
    await Promise.allSettled(running.map(job => job.done));
  }
}
