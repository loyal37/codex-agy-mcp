import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { runCommand } from './process.mjs';
import { BridgeError, diagnostic, directory, findExecutable, within } from './util.mjs';

const REPO_ENV = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_PREFIX'];

export function workspaceEnvironment() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (REPO_ENV.includes(key.toUpperCase())) delete env[key];
  }
  return env;
}

export class GitClient {
  constructor(settings) {
    this.settings = settings;
  }

  async command(cwd, args, { signal, stdoutLimit, accepted = [0] } = {}) {
    const git = await findExecutable('git', this.settings.gitBin);
    const result = await runCommand(git, [
      '--no-pager', '--literal-pathspecs', '-c', 'core.quotepath=false',
      '-c', 'core.hooksPath=/dev/null', ...args,
    ], {
      cwd, signal, stdoutLimit, timeoutMs: 30_000,
      env: { ...workspaceEnvironment(), GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
    });
    if (!accepted.includes(result.exitCode) || result.stopReason) {
      throw new BridgeError('GIT_FAILED', diagnostic(result.stderr || result.stdout) ||
        `git ${args[0]} exited with code ${result.exitCode} (${result.stopReason ?? 'command failed'}).`);
    }
    return result;
  }

  async discover(cwd, signal) {
    const repo = await this.command(cwd, ['rev-parse', '--show-toplevel'], { signal });
    const root = await directory(repo.stdout.trim(), 'Git repository');
    const head = await this.command(root, ['rev-parse', '--verify', 'HEAD'], { signal });
    return { sourceRoot: root, root, baseCommit: head.stdout.trim() };
  }

  worktreeInfo(repo, worktreesDir, key) {
    return {
      ...repo,
      root: path.join(worktreesDir, key),
      branch: `codex-agy/${key}`,
    };
  }

  async addWorktree(repo, signal) {
    await mkdir(path.dirname(repo.root), { recursive: true });
    await this.command(repo.sourceRoot, ['worktree', 'add', '-b', repo.branch, repo.root, repo.baseCommit], { signal });
  }

  async removeWorktree(repo, signal) {
    await this.command(repo.sourceRoot, ['worktree', 'remove', repo.root], { signal });
  }

  async exportDiff(repo, { file, destination, signal }) {
    const root = await directory(repo.root, 'Git working tree');
    let relativeFile;
    if (file) {
      const target = path.resolve(root, file);
      if (!within(root, target)) throw new BridgeError('INVALID_PATH', 'Diff file must be within the Git working tree.');
      relativeFile = path.relative(root, target).split(path.sep).join('/');
      if (!relativeFile) throw new BridgeError('INVALID_PATH', 'Pass a file path relative to the Git root.');
    }
    const filter = relativeFile ? [relativeFile] : [];
    const [status, untracked, head] = await Promise.all([
      this.command(root, ['status', '--short', '--untracked-files=all', '--', ...filter], { signal, stdoutLimit: 64 * 1024 }),
      this.command(root, ['ls-files', '--others', '--exclude-standard', '-z', '--', ...filter], { signal, stdoutLimit: 64 * 1024 }),
      this.command(root, ['rev-parse', '--verify', 'HEAD'], { signal }),
    ]);
    const untrackedFiles = untracked.stdout.split('\0').filter(Boolean);
    const noIndex = relativeFile && untrackedFiles.includes(relativeFile);
    const args = ['diff', ...(noIndex ? ['--no-index'] : []), '--no-color', '--no-ext-diff', '--no-textconv',
      '--binary', `--output=${destination}`];
    if (noIndex) args.push('--', '/dev/null', relativeFile);
    else args.push(repo.baseCommit, '--', ...filter);
    await this.command(root, args, { signal, accepted: noIndex ? [0, 1] : [0] });
    return {
      gitRoot: root, baseCommit: repo.baseCommit, headCommit: head.stdout.trim(), branch: repo.branch, file: relativeFile,
      status: status.stdout.slice(0, 5000), statusTruncated: status.stdoutTruncated || status.stdout.length > 5000,
      untracked: untrackedFiles.slice(0, 200), untrackedTruncated: untracked.stdoutTruncated || untrackedFiles.length > 200,
    };
  }
}
