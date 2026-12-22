import { realpath } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { BLOCKED_NOTICE, CONFIRM_NOTICE, keepListedSections, newFilePatch, noticeFor, omittedPatch, redactSecretHunks } from './git-preview.ts';
import { createGitRunner, GitDeadlineError, gitLine, MAX_OUTPUT, type GitRunner } from './git-run.ts';
import { checkoutRevision, committedEntries, readBaseline, readStatus, statusEntries, type StatusEntry } from './git-status.ts';
import { commonDirectory, listWorktrees, mapBounded, summarize, unchecked, type WorktreeRecord } from './git-worktrees.ts';
import type { ChangedEntry, GitBaseline, GitChanges, GitWorktree } from './protocol.js';
import { pathSensitivity, type Sensitivity } from './sensitive.ts';

const MAX_NEW_PREVIEWS = 200;
const MAX_WORKTREES = 64;
/** Kept below the browser's 15 second wait so an answer, even partial, arrives first. */
const REQUEST_BUDGET_MS = 12_000;
const SIBLING_BUDGET_MS = 3_000;

export type ReadOptions = {
  /** A file whose heuristically withheld preview the person asked to see. */
  reveal?: string;
  /** Show commits since the baseline instead of staged or unstaged changes. */
  committed?: boolean;
  /** Files this session recorded editing, used to label a whole-worktree view. */
  attributedPaths?: readonly string[];
  signal?: AbortSignal;
  budgetMs?: number;
  siblingBudgetMs?: number;
  /** Injectable for failure tests. */
  createRunner?: typeof createGitRunner;
};

export function gitChangesError(error: unknown): string {
  const failure = error && typeof error === 'object' ? error as { code?: unknown; stderr?: unknown; name?: unknown } : {};
  const stderr = String(failure.stderr ?? '');
  if (/not a git repository/i.test(stderr)) return 'This project is not tracked by git.';
  if (failure.code === 'ENOENT') return 'Git or the selected worktree is unavailable on this computer.';
  if (failure.name === 'AbortError') return 'Replaced by a newer Changes request.';
  return 'Changes unavailable: ' + (stderr.trim().split('\n')[0] || (error instanceof Error ? error.message : String(error)));
}

/** Resolve symlinked parents so session paths compare with Git's canonical checkout paths. */
async function canonicalPaths(cwd: string, paths: readonly string[]) {
  const canonical = async (path: string) => {
    const absolute = resolve(cwd, path);
    let parent = dirname(absolute);
    for (;;) {
      try { return resolve(await realpath(parent), relative(parent, absolute)); }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
        const next = dirname(parent);
        if (next === parent) throw error;
        parent = next;
      }
    }
  };
  return new Set(await Promise.all(paths.map(canonical)));
}

type Filter = (checkout: string, entries: StatusEntry[]) => StatusEntry[];

function sessionFilter(scope: Set<string> | undefined): Filter {
  return (checkout, entries) => {
    if (!scope) return entries;
    return entries.filter(entry => scope.has(resolve(checkout, entry.path)) || Boolean(entry.oldPath && scope.has(resolve(checkout, entry.oldPath))));
  };
}

const spellings = (entry: StatusEntry) => {
  if (entry.oldPath) return [entry.path, entry.oldPath];
  return [entry.path];
};

function withheldByName(entries: StatusEntry[], reveal?: string) {
  const omitted = new Map<string, Sensitivity>();
  for (const entry of entries) {
    const levels = spellings(entry).map(pathSensitivity);
    if (levels.includes('blocked')) omitted.set(entry.path, 'blocked');
    else if (levels.includes('confirm') && entry.path !== reveal) omitted.set(entry.path, 'confirm');
  }
  return omitted;
}

type PatchRequest = {
  checkout: string;
  revisions: string[];
  entries: StatusEntry[];
  shown: StatusEntry[];
  scoped: boolean;
  reveal?: string;
};

type Patch = { diff: string; omitted: Map<string, Sensitivity>; warnings: string[] };

function pathspecs(request: PatchRequest, omitted: Map<string, Sensitivity>) {
  if (request.scoped) {
    const paths = new Set(request.entries.filter(entry => !omitted.has(entry.path)).flatMap(spellings));
    return [...paths].map(path => ':(literal)' + path);
  }
  const withheld = request.entries.filter(entry => omitted.has(entry.path)).flatMap(spellings);
  if (!withheld.length) return [];
  return [':(top)', ...withheld.map(path => ':(exclude,top,literal)' + path)];
}

async function trackedPatch(git: GitRunner, request: PatchRequest): Promise<Patch> {
  const omitted = withheldByName(request.shown, request.reveal);
  const warnings: string[] = [];
  const paths = pathspecs(request, omitted);
  let diff = '';
  try {
    if (!request.scoped || paths.length) {
      const separator = paths.length ? ['--', ...paths] : [];
      diff = await git(request.checkout, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-relative', '--src-prefix=a/', '--dst-prefix=b/', '--find-renames', '--ignore-submodules=none', '--submodule=short', '--output-indicator-new=+', '--output-indicator-old=-', '--output-indicator-context= ', ...request.revisions, ...separator]);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw error;
    warnings.push('Patch output exceeds 4 MiB. The changed-file list is still complete; previews are unavailable for tracked files.');
  }
  const listed = keepListedSections(diff, request.shown.filter(entry => !omitted.has(entry.path)));
  const scanned = redactSecretHunks(listed, request.shown.map(entry => entry.path), request.reveal);
  diff = scanned.diff;
  for (const entry of request.shown) {
    const level = omitted.get(entry.path);
    if (level && !entry.untracked) diff += omittedPatch(entry.path, noticeFor(level));
  }
  for (const path of scanned.redacted) omitted.set(path, 'confirm');
  return { diff, omitted, warnings };
}

async function appendNewFiles(checkout: string, shown: StatusEntry[], patch: Patch, reveal?: string) {
  const untracked = shown.filter(item => item.untracked);
  let outputBytes = Buffer.byteLength(patch.diff);
  for (const entry of untracked.slice(0, MAX_NEW_PREVIEWS)) {
    let preview: string;
    const level = patch.omitted.get(entry.path);
    try {
      if (level) preview = omittedPatch(entry.path, noticeFor(level));
      else {
        const file = await newFilePatch(checkout, entry.path, entry.path === reveal);
        preview = file.patch;
        if (file.secret) patch.omitted.set(entry.path, 'confirm');
      }
    } catch (error) { patch.warnings.push(`${entry.path}: ${gitChangesError(error)}`); continue; }
    const previewBytes = Buffer.byteLength(preview);
    if (outputBytes + previewBytes > MAX_OUTPUT) { patch.warnings.push('New-file previews limited to 4 MiB.'); break; }
    patch.diff += preview;
    outputBytes += previewBytes;
  }
  if (untracked.length > MAX_NEW_PREVIEWS) patch.warnings.push(`Showing previews for the first ${MAX_NEW_PREVIEWS} of ${untracked.length} new files.`);
}

type Snapshot = Patch & { files: ChangedEntry[]; baseline: GitBaseline; head: string; revision: string; entries: StatusEntry[]; stale: boolean };

type SnapshotRequest = { record: WorktreeRecord; staged: boolean; scoped: boolean; filter: Filter; attributed?: Set<string>; options: ReadOptions };

function changedEntry(request: SnapshotRequest, entry: StatusEntry, omitted: Map<string, Sensitivity>): ChangedEntry {
  const file: ChangedEntry = { path: entry.path, untracked: entry.untracked };
  const level = omitted.get(entry.path);
  if (level) file.omitted = level;
  if (!request.attributed) return file;
  file.attribution = 'unknown';
  if (spellings(entry).some(path => request.attributed!.has(resolve(request.record.path, path)))) file.attribution = 'session';
  return file;
}

/** One pass over the selected checkout. `stale` when it changed while being read. */
async function readSnapshot(git: GitRunner, request: SnapshotRequest): Promise<Snapshot> {
  const { record, staged, options } = request;
  const before = await checkoutRevision(git, record.path);
  const entries = request.filter(record.path, statusEntries(before.status));
  const baseline = await readBaseline(git, record.path, record.branch);
  let shown = entries.filter(item => {
    if (staged) return item.staged;
    return item.unstaged || item.untracked;
  });
  let revisions: string[] = [];
  if (staged) revisions = ['--cached'];
  let compared = entries;
  if (options.committed) {
    shown = [];
    if ('base' in baseline) {
      shown = request.filter(record.path, await committedEntries(git, record.path, baseline.base));
      revisions = [baseline.base, 'HEAD'];
    }
    compared = shown;
  }
  let patch: Patch = { diff: '', omitted: new Map(), warnings: [] };
  if (!options.committed || revisions.length) {
    patch = await trackedPatch(git, { checkout: record.path, revisions, entries: compared, shown, scoped: request.scoped, reveal: options.reveal });
  }
  if (!staged && !options.committed) await appendNewFiles(record.path, shown, patch, options.reveal);
  const after = await checkoutRevision(git, record.path);
  const files = shown.map(entry => changedEntry(request, entry, patch.omitted));
  return { ...patch, files, baseline, head: before.head, revision: before.revision, entries, stale: before.token !== after.token };
}

async function probeSiblings(records: WorktreeRecord[], selected: GitWorktree, commonDir: string, filter: Filter, options: ReadOptions, deadline: number) {
  const createRunner = options.createRunner ?? createGitRunner;
  const siblingDeadline = Math.min(deadline, Date.now() + (options.siblingBudgetMs ?? SIBLING_BUDGET_MS));
  const git = createRunner(siblingDeadline, options.signal);
  return mapBounded(records, async record => {
    if (record.path === selected.path) return selected;
    try {
      if (await commonDirectory(git, record.path) !== commonDir) throw new Error('The worktree no longer belongs to this session repository.');
      return summarize(record, filter(record.path, statusEntries(await readStatus(git, record.path))));
    } catch (error) {
      if (options.signal?.aborted) throw error;
      if (error instanceof GitDeadlineError) return unchecked(record, 'Not checked yet: it took too long to read. Select it to try again.');
      return unchecked(record, gitChangesError(error));
    }
  });
}

function limitWorktrees(records: WorktreeRecord[], selectedPath: string, warnings: string[]) {
  if (records.length <= MAX_WORKTREES) return records;
  warnings.push(`Listing ${MAX_WORKTREES} of ${records.length} worktrees.`);
  const listed = records.slice(0, MAX_WORKTREES);
  if (listed.some(record => record.path === selectedPath)) return listed;
  const selected = records.find(record => record.path === selectedPath);
  if (selected) listed[MAX_WORKTREES - 1] = selected;
  return listed;
}

/** Only Git-registered worktrees of the session repository may be selected. */
export async function readGitChanges(cwd: string, staged: boolean, requestedWorktree?: string, touchedPaths?: readonly string[], options: ReadOptions = {}): Promise<GitChanges> {
  if (requestedWorktree && !isAbsolute(requestedWorktree)) throw new Error('Select a registered worktree by its full path.');
  const deadline = Date.now() + (options.budgetMs ?? REQUEST_BUDGET_MS);
  const git = (options.createRunner ?? createGitRunner)(deadline, options.signal);
  let scope: Set<string> | undefined;
  if (touchedPaths !== undefined) scope = await canonicalPaths(cwd, touchedPaths);
  let attributed: Set<string> | undefined;
  if (options.attributedPaths !== undefined) attributed = await canonicalPaths(cwd, options.attributedPaths);

  const sessionRoot = await realpath(gitLine(await git(cwd, ['rev-parse', '--show-toplevel'])));
  const commonDir = await commonDirectory(git, sessionRoot);
  const records = await listWorktrees(git, sessionRoot);
  let selectedPath = sessionRoot;
  if (requestedWorktree) selectedPath = await realpath(requestedWorktree);
  const record = records.find(candidate => candidate.path === selectedPath);
  if (!record) throw new Error('The selected directory is not a registered worktree of this session repository.');
  if (await commonDirectory(git, record.path) !== commonDir) throw new Error('The worktree no longer belongs to this session repository.');

  // The selected checkout is read first, so a slow sibling cannot delay or replace it.
  const filter = sessionFilter(scope);
  const request: SnapshotRequest = { record, staged, scoped: Boolean(scope), filter, attributed, options };
  let snapshot = await readSnapshot(git, request);
  if (snapshot.stale) snapshot = await readSnapshot(git, request);

  const warnings: string[] = [];
  if (scope) warnings.push('Only recorded session edits and applied Pi Jar subagent files are shown. Shell-only edits or delegates without an applied-file report may be missing; shared files can include other changes.');
  if (snapshot.stale) warnings.push('Files changed while this was loading. Refresh for a consistent view.');
  warnings.push(...snapshot.warnings);
  const listed = limitWorktrees(records, record.path, warnings);
  const worktrees = await probeSiblings(listed, summarize(record, snapshot.entries), commonDir, filter, options, deadline);

  const changes: GitChanges = {
    diff: snapshot.diff, files: snapshot.files, worktree: record.path, branch: record.branch, head: snapshot.head,
    revision: snapshot.revision,
    baseline: snapshot.baseline, worktrees, warnings
  };
  if (scope) changes.scope = 'session';
  if (snapshot.stale) changes.stale = true;
  if (options.committed) changes.committed = true;
  return changes;
}
