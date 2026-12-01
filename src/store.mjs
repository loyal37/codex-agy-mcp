import { appendFileSync, createReadStream } from 'node:fs';
import { mkdir, readFile, readdir, realpath, rename, rmdir, stat, unlink, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { setTimeout as pause } from 'node:timers/promises';
import lockfile from 'proper-lockfile';
import { BridgeError, jobIdPattern } from './util.mjs';

const EVENT_LIMIT = 4 * 1024 * 1024;

async function readJson(file) {
  try { return JSON.parse(await readFile(file, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

async function atomicJson(file, value) {
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(value), { flag: 'wx' });
    for (let attempt = 0; ; attempt++) {
      try { await rename(temp, file); return; }
      catch (error) {
        if (attempt === 4 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
        await pause(20 * (attempt + 1));
      }
    }
  } finally {
    await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
}

async function exists(file) {
  try { await stat(file); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

async function patchMetrics(file) {
  const hash = createHash('sha256');
  const decoder = new StringDecoder('utf8');
  let sizeBytes = 0;
  let totalChars = 0;
  for await (const chunk of createReadStream(file)) {
    hash.update(chunk);
    sizeBytes += chunk.length;
    totalChars += decoder.write(chunk).length;
  }
  return { sizeBytes, totalChars: totalChars + decoder.end().length, sha256: hash.digest('hex') };
}

export class Store {
  constructor(stateDir) {
    this.stateDir = stateDir;
  }

  async init() {
    await mkdir(this.stateDir, { recursive: true });
    const stateDir = await realpath(this.stateDir);
    this.stateDir = stateDir;
    this.jobsDir = path.join(stateDir, 'jobs');
    this.leasesDir = path.join(stateDir, 'sessions');
    this.worktreesDir = path.join(stateDir, 'worktrees');
    await Promise.all([this.jobsDir, this.leasesDir, this.worktreesDir].map(dir => mkdir(dir, { recursive: true })));
  }

  jobPath(id, name) {
    if (!jobIdPattern.test(id)) throw new BridgeError('INVALID_JOB_ID', 'Use the job ID returned by the bridge.');
    return path.join(this.jobsDir, id, name);
  }

  async create(record) {
    await mkdir(path.dirname(this.jobPath(record.id, 'job.json')));
    await this.save(record);
  }

  save(record) { return atomicJson(this.jobPath(record.id, 'job.json'), record); }
  read(id) { return readJson(this.jobPath(id, 'job.json')); }
  saveResult(id, result) { return atomicJson(this.jobPath(id, 'result.json'), result); }
  readResult(id) { return readJson(this.jobPath(id, 'result.json')); }
  readSchema(id) { return readJson(this.jobPath(id, 'schema.json')); }

  async saveSchema(id, schema) {
    const file = this.jobPath(id, 'schema.json');
    await atomicJson(file, schema);
    return file;
  }

  patchDirectory(id, snapshotId) {
    if (!jobIdPattern.test(snapshotId)) throw new BridgeError('INVALID_SNAPSHOT_ID', 'Use the snapshot ID returned by agy_diff.');
    return this.jobPath(id, path.join('patches', snapshotId));
  }

  async capturePatch(id, exportPatch) {
    const snapshotId = randomUUID();
    const dir = this.patchDirectory(id, snapshotId);
    const file = path.join(dir, 'changes.patch');
    await mkdir(path.dirname(dir), { recursive: true });
    await mkdir(dir);
    try {
      await writeFile(file, '', { flag: 'wx' });
      const git = await exportPatch(file);
      const artifact = {
        snapshotId, path: file, capturedAt: new Date().toISOString(), ...await patchMetrics(file),
      };
      const snapshot = { ...git, artifact };
      await atomicJson(path.join(dir, 'snapshot.json'), snapshot);
      return snapshot;
    } catch (error) {
      await unlink(file).catch(() => {});
      await rmdir(dir).catch(() => {});
      throw error;
    }
  }

  async readPatch(id, snapshotId) {
    const dir = this.patchDirectory(id, snapshotId);
    const snapshot = await readJson(path.join(dir, 'snapshot.json'));
    if (!snapshot || !await exists(path.join(dir, 'changes.patch'))) {
      throw new BridgeError('PATCH_SNAPSHOT_MISSING', 'This patch snapshot was not found for the job.');
    }
    return { ...snapshot, artifact: { ...snapshot.artifact, path: path.join(dir, 'changes.patch') } };
  }

  async patchPage({ path: file, totalChars }, offset, maxChars) {
    const start = Math.min(offset, totalChars);
    const end = Math.min(start + maxChars, totalChars);
    const parts = [];
    if (start < end) {
      let read = 0;
      for await (const chunk of createReadStream(file, { encoding: 'utf8' })) {
        const next = read + chunk.length;
        if (next > start) parts.push(chunk.slice(Math.max(0, start - read), end - read));
        if (next >= end) break;
        read = next;
      }
    }
    return {
      text: parts.join(''), offset: start, nextOffset: end < totalChars ? end : null,
      totalChars, sourceTruncated: false,
    };
  }

  async requestCancel(id) {
    await writeFile(this.jobPath(id, 'cancel.request'), '', { flag: 'wx' })
      .catch(error => { if (error.code !== 'EEXIST') throw error; });
  }

  cancelRequested(id) { return exists(this.jobPath(id, 'cancel.request')); }

  async lease(key, onCompromised) {
    if (!jobIdPattern.test(key)) throw new BridgeError('INVALID_JOB_ID', 'Invalid session key.');
    try {
      return await lockfile.lock(path.join(this.leasesDir, key), {
        realpath: false, stale: 20_000, update: 5000, onCompromised,
      });
    } catch (error) {
      if (error.code === 'ELOCKED') {
        throw new BridgeError('SESSION_BUSY', 'A job is already using this conversation or worktree. Wait for it to finish.');
      }
      throw error;
    }
  }

  released(key) {
    if (!jobIdPattern.test(key)) throw new BridgeError('INVALID_JOB_ID', 'Invalid session key.');
    return exists(path.join(this.leasesDir, `${key}.released`));
  }

  async markReleased(key) {
    await writeFile(path.join(this.leasesDir, `${key}.released`), '');
  }

  appendEvent(runtime, event) {
    if (runtime.eventsTruncated) return;
    const line = JSON.stringify({ seq: runtime.sequence + 1, time: new Date().toISOString(), ...event }) + '\n';
    if (runtime.eventBytes + Buffer.byteLength(line) > EVENT_LIMIT) {
      runtime.eventsTruncated = true;
      appendFileSync(this.jobPath(runtime.record.id, 'events.truncated'), '');
      return;
    }
    appendFileSync(this.jobPath(runtime.record.id, 'events.ndjson'), line, 'utf8');
    runtime.sequence++;
    runtime.eventBytes += Buffer.byteLength(line);
  }

  async events(id, after, limit) {
    const [raw, truncated] = await Promise.all([
      readFile(this.jobPath(id, 'events.ndjson'), 'utf8').catch(error => {
        if (error.code === 'ENOENT') return '';
        throw error;
      }),
      exists(this.jobPath(id, 'events.truncated')),
    ]);
    const all = [];
    for (const line of raw.split('\n')) {
      if (!line) continue;
      let event;
      try { event = JSON.parse(line); }
      catch { continue; }
      if (event.seq > after) all.push(event);
      if (all.length > limit) break;
    }
    const events = all.slice(0, limit);
    return { events, nextAfter: events.at(-1)?.seq ?? after, more: all.length > limit, truncated };
  }

  async list() {
    const keys = (await readdir(this.jobsDir, { withFileTypes: true }))
      .filter(entry => entry.isDirectory() && jobIdPattern.test(entry.name)).map(entry => entry.name);
    const records = [];
    for (let i = 0; i < keys.length; i += 32) {
      records.push(...(await Promise.all(keys.slice(i, i + 32).map(id => this.read(id)))).filter(Boolean));
    }
    return records.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
}
