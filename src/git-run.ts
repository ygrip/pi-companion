/** Git processes bounded by one request deadline and cancellable as a group. */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
export const MAX_OUTPUT = 4 * 1024 * 1024;
const MAX_COMMAND_MS = 15_000;

export type GitRunner = (cwd: string, args: string[]) => Promise<string>;

// Pi may be launched with GIT_DIR, GIT_WORK_TREE or a temporary index
// inherited from a script. Changes reviews the selected checkout's own Git
// state, not that ambient repository, index, config or pathspec override.
function gitEnvironment() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  return { ...env, LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1' };
}

export class GitDeadlineError extends Error {
  constructor() {
    super('Git did not finish in time. Refresh to try again.');
    this.name = 'GitDeadlineError';
  }
}

export function createGitRunner(deadline: number, signal?: AbortSignal): GitRunner {
  return async (cwd, args) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new GitDeadlineError();
    const options = { cwd, env: gitEnvironment(), maxBuffer: MAX_OUTPUT, timeout: Math.min(remaining, MAX_COMMAND_MS), signal };
    try {
      return (await exec('git', ['-c', 'core.fsmonitor=false', '-c', 'core.quotePath=true', ...args], options)).stdout;
    } catch (error) {
      if ((error as { killed?: boolean }).killed && Date.now() >= deadline) throw new GitDeadlineError();
      throw error;
    }
  };
}

export const gitLine = (text: string) => text.replace(/\n$/, '');
