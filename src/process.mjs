import { spawn } from 'node:child_process';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { windows } from './util.mjs';

const MAX_LINE = 8 * 1024 * 1024;

function capture(limit) {
  let length = 0;
  let truncated = false;
  const chunks = [];
  return {
    feed(chunk) {
      const remaining = limit - length;
      if (remaining > 0) {
        const selected = chunk.subarray(0, remaining);
        chunks.push(selected);
        length += selected.length;
      }
      if (chunk.length > remaining) truncated = true;
    },
    get text() { return Buffer.concat(chunks, length).toString('utf8'); },
    get truncated() { return truncated; },
  };
}

function lineReader(emit) {
  const decoder = new StringDecoder('utf8');
  let pending = '';
  let clipping = false;

  function feed(text) {
    for (;;) {
      const end = text.indexOf('\n');
      const part = end === -1 ? text : text.slice(0, end);
      if (!clipping) {
        if (pending.length + part.length <= MAX_LINE) pending += part;
        else { pending = ''; clipping = true; }
      }
      if (end === -1) return;
      emit(pending.replace(/\r$/, ''), clipping);
      pending = '';
      clipping = false;
      text = text.slice(end + 1);
    }
  }

  return {
    write(chunk) { feed(decoder.write(chunk)); },
    close() {
      feed(decoder.end());
      if (pending || clipping) emit(pending.replace(/\r$/, ''), clipping);
    },
  };
}

function stopProcess(child) {
  const running = () => child.exitCode === null && child.signalCode === null;
  if (!child.pid || !running()) return;
  if (windows) {
    const systemRoot = process.env.SystemRoot || 'C:\\Windows';
    const killer = spawn(path.join(systemRoot, 'System32', 'taskkill.exe'),
      ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    const fallback = () => { if (running()) child.kill('SIGKILL'); };
    killer.once('error', fallback);
    killer.once('exit', code => { if (code !== 0) fallback(); });
    killer.unref();
  } else {
    try { process.kill(-child.pid, 'SIGTERM'); }
    catch { child.kill('SIGTERM'); }
  }

  return setTimeout(() => {
    if (!windows) {
      try { process.kill(-child.pid, 'SIGKILL'); }
      catch { if (running()) child.kill('SIGKILL'); }
    } else if (running()) {
      child.kill('SIGKILL');
    }
    if (!running()) {
      child.stdout.destroy();
      child.stderr.destroy();
    }
  }, 2500).unref();
}

export function runCommand(executable, args, {
  cwd, env = process.env, input, signal, timeoutMs = 20_000,
  stdoutLimit = 1024 * 1024, stderrLimit = 16 * 1024,
  onStdoutLine, onStderrLine,
} = {}) {
  if (signal?.aborted) {
    return Promise.resolve({
      exitCode: null, stopReason: signal.reason ?? 'cancelled',
      stdout: '', stderr: '', stdoutTruncated: false, stderrTruncated: false,
    });
  }

  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      cwd, env, windowsHide: true, shell: false, detached: !windows,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const stdout = capture(stdoutLimit);
    const stderr = capture(stderrLimit);
    let stopped;
    let killTimer;
    let failure;

    function stop(reason) {
      if (stopped) return;
      stopped = reason;
      killTimer = stopProcess(child);
    }

    function emit(callback, line, clipped) {
      if (failure) return;
      try { callback(line, { stop, clipped }); }
      catch (error) { failure = error; stop('processing_error'); }
    }

    const outLines = onStdoutLine && lineReader((line, clipped) => emit(onStdoutLine, line, clipped));
    const errLines = onStderrLine && lineReader((line, clipped) => emit(onStderrLine, line, clipped));
    const abort = () => stop(signal.reason ?? 'cancelled');
    const timer = setTimeout(() => stop('timeout'), timeoutMs).unref();
    signal?.addEventListener('abort', abort, { once: true });

    child.on('error', error => { failure ??= error; });
    child.stdout.on('data', chunk => {
      stdout.feed(chunk);
      outLines?.write(chunk);
    });
    child.stderr.on('data', chunk => {
      stderr.feed(chunk);
      errLines?.write(chunk);
    });
    child.stdin.on('error', error => {
      if (error.code !== 'EPIPE' && error.code !== 'ERR_STREAM_DESTROYED') {
        failure ??= error;
        stop('processing_error');
      }
    });
    child.on('close', (exitCode, exitSignal) => {
      outLines?.close();
      errLines?.close();
      clearTimeout(timer);
      clearTimeout(killTimer);
      signal?.removeEventListener('abort', abort);
      if (failure) { reject(failure); return; }
      resolve({
        exitCode, exitSignal, stopReason: stopped, stdout: stdout.text, stderr: stderr.text,
        stdoutTruncated: stdout.truncated, stderrTruncated: stderr.truncated,
      });
    });
    if (signal?.aborted) abort();
    child.stdin.end(input);
  });
}
