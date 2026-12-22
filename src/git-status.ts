/** Read-only Git facts about one checkout: changed entries, comparison baseline and revision. */
import { lstat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { gitLine, type GitRunner } from './git-run.ts';
import { createHash } from 'node:crypto';
import type { GitBaseline } from './protocol.js';

export type StatusEntry = { path: string; oldPath?: string; staged: boolean; unstaged: boolean; untracked: boolean };

const MAX_LISTED_COMMITS = 50;

export function statusEntries(output: string): StatusEntry[] {
  const fields = output.split('\0');
  const entries: StatusEntry[] = [];
  for (let index = 0; index < fields.length; index++) {
    const field = fields[index];
    if (field.length < 4) continue;
    const code = field.slice(0, 2);
    const untracked = code === '??';
    const entry: StatusEntry = { path: field.slice(3), staged: !untracked && code[0] !== ' ', unstaged: !untracked && code[1] !== ' ', untracked };
    if (/[RC]/.test(code)) entry.oldPath = fields[++index];
    entries.push(entry);
  }
  return entries;
}

export function readStatus(git: GitRunner, checkout: string) {
  return git(checkout, ['status', '--porcelain=v1', '-z', '--renames', '--untracked-files=all', '--ignore-submodules=none']);
}

/** Files changed by commits between `base` and HEAD. */
export async function committedEntries(git: GitRunner, checkout: string, base: string): Promise<StatusEntry[]> {
  const fields = (await git(checkout, ['diff', '--name-status', '-z', '--find-renames', '--no-relative', base, 'HEAD'])).split('\0');
  const entries: StatusEntry[] = [];
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const entry: StatusEntry = { path: fields[index + 1], staged: false, unstaged: false, untracked: false };
    if (/^[RC]/.test(fields[index])) {
      entry.oldPath = fields[index + 1];
      entry.path = fields[index + 2];
      index += 1;
    }
    entries.push(entry);
  }
  return entries;
}

async function optionalLine(git: GitRunner, checkout: string, args: string[]) {
  try { return gitLine(await git(checkout, args)); }
  catch (error) {
    // Git exits with a number when a ref simply does not exist.
    if (typeof (error as { code?: unknown }).code === 'number') return '';
    throw error;
  }
}

/** The first ref this branch can honestly be compared with: upstream, then a default branch. */
async function comparisonRef(git: GitRunner, checkout: string, branch: string) {
  const upstream = await optionalLine(git, checkout, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']);
  if (upstream) return upstream;
  for (const candidate of ['origin/HEAD', 'main', 'master']) {
    if (candidate === branch) continue;
    if (await optionalLine(git, checkout, ['rev-parse', '--verify', '--quiet', candidate + '^{commit}'])) return candidate;
  }
  return '';
}

export async function readBaseline(git: GitRunner, checkout: string, branch: string): Promise<GitBaseline> {
  const head = await optionalLine(git, checkout, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  if (!head) return { missing: 'This branch has no commits yet.' };
  const ref = await comparisonRef(git, checkout, branch);
  if (!ref) return { missing: 'No upstream or default branch to compare commits with.' };
  const base = await optionalLine(git, checkout, ['merge-base', ref, 'HEAD']);
  if (!base) return { missing: `No common history with ${ref}.` };
  const ahead = Number(gitLine(await git(checkout, ['rev-list', '--count', `${base}..HEAD`])));
  const log = await git(checkout, ['log', '-z', '--format=%h %s', `--max-count=${MAX_LISTED_COMMITS}`, `${base}..HEAD`]);
  const commits = log.split('\0').filter(Boolean).map(record => {
    const space = record.indexOf(' ');
    return { oid: record.slice(0, space), subject: record.slice(space + 1).slice(0, 200) };
  });
  return { ref, base, ahead, commits };
}

/** Staged blob ids, so index-only changes are seen even when porcelain status stays the same. */
function readIndex(git: GitRunner, checkout: string) {
  return git(checkout, ['diff', '--cached', '--raw', '--no-abbrev', '--no-renames', '--ignore-submodules=none', '-z']);
}

/** Changes whenever HEAD, the index or a listed file changes. */
export async function checkoutRevision(git: GitRunner, checkout: string) {
  const [head, status, index] = await Promise.all([
    optionalLine(git, checkout, ['rev-parse', '--verify', '--quiet', 'HEAD']),
    readStatus(git, checkout),
    readIndex(git, checkout)
  ]);
  const files = await Promise.all(statusEntries(status).slice(0, 2000).map(async entry => {
    try {
      const stat = await lstat(resolve(checkout, entry.path));
      return `${stat.mtimeMs}:${stat.size}`;
    } catch { return 'missing'; }
  }));
  const token = [head, status, index, ...files].join('\n');
  return { head, status, token, revision: createHash('sha256').update(token).digest('hex') };
}
