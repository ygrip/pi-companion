/** Registered worktrees of the session repository, probed without letting one delay the rest. */
import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { gitLine, type GitRunner } from './git-run.ts';
import type { GitWorktree } from './protocol.js';
import type { StatusEntry } from './git-status.ts';

export type WorktreeRecord = { path: string; branch: string };

const PROBE_CONCURRENCY = 4;

export async function commonDirectory(git: GitRunner, checkout: string) {
  return realpath(resolve(checkout, gitLine(await git(checkout, ['rev-parse', '--git-common-dir']))));
}

export async function listWorktrees(git: GitRunner, checkout: string): Promise<WorktreeRecord[]> {
  const listing = await git(checkout, ['worktree', 'list', '--porcelain', '-z']);
  const records: WorktreeRecord[] = [];
  for (const block of listing.split('\0\0')) {
    const fields = block.split('\0');
    const path = fields.find(field => field.startsWith('worktree '))?.slice(9);
    if (!path) continue;
    const branch = fields.find(field => field.startsWith('branch '))?.slice(7).replace(/^refs\/heads\//, '') ?? 'Detached HEAD';
    records.push({ path: await realpath(path).catch(() => path), branch });
  }
  return records;
}

export function summarize(record: WorktreeRecord, entries: StatusEntry[]): GitWorktree {
  return {
    path: record.path, branch: record.branch, changedFiles: entries.length,
    stagedFiles: entries.filter(item => item.staged).length,
    unstagedFiles: entries.filter(item => item.unstaged || item.untracked).length
  };
}

export function unchecked(record: WorktreeRecord, error: string): GitWorktree {
  return { path: record.path, branch: record.branch, changedFiles: null, stagedFiles: null, unstagedFiles: null, error };
}

export async function mapBounded<T, R>(items: readonly T[], task: (item: T) => Promise<R>, limit = PROBE_CONCURRENCY): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await task(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}
