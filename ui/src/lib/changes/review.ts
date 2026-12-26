import { splitChangedFiles, type ChangedFile } from '../diff.ts';
import type { ActivityEntry } from '../activity.ts';
import type { ChangedEntry, Diff } from '../types.ts';

export type Scope = 'worktree' | 'session';
export type Part = 'Unstaged' | 'Staged' | 'Committed';
export type Status = Part | 'Untracked';
export type Results = Partial<Record<Part, Diff>>;
export type Row = ChangedFile & {
  status: Status;
  part: Part;
  entry?: ChangedEntry;
  truncated: boolean;
  deleted: boolean;
  stats?: { additions: number; deletions: number };
};

export function completedTools(entries: ActivityEntry[]) {
  return entries.filter(entry => entry.kind === 'tool' && (entry.status === 'ok' || entry.status === 'error'))
    .map(entry => entry.id).join(',');
}

export function validateReply(diff: Diff, part: Part, scope: Scope, worktree?: string) {
  if (diff.error) return diff.error;
  if ((diff.scope ?? 'worktree') !== scope) return 'Git returned a different scope.';
  if (worktree && diff.worktree !== worktree) return 'Git returned a different worktree.';
  if (diff.staged !== (part === 'Staged') || Boolean(diff.committed) !== (part === 'Committed')) {
    return 'Git returned a different comparison.';
  }
  if (part === 'Committed' && !diff.baseline) return 'No commit baseline was returned.';
}

// Do not count a cut-off hunk as a complete patch. Metadata-only changes can legitimately be +0/−0.
function incomplete(file: ChangedFile) {
  let old = 0;
  let next = 0;
  for (const line of file.lines) {
    if (line.startsWith('@@ ')) {
      if (old || next) return true;
      const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
      if (!hunk) return true;
      old = Number(hunk[1] ?? 1);
      next = Number(hunk[2] ?? 1);
    } else if (old || next) {
      if (line.startsWith('-') || line.startsWith(' ')) old--;
      if (line.startsWith('+') || line.startsWith(' ')) next--;
    }
  }
  return old !== 0 || next !== 0;
}

function rowsFor(part: Part, diff?: Diff): Row[] {
  if (!diff || diff.error) return [];
  const inventory = new Map(diff.files?.map(entry => [entry.path, entry] as const));
  return splitChangedFiles(diff.text, diff.files).map(file => {
    const entry = inventory.get(file.path);
    let status: Status = part;
    if (part === 'Unstaged' && entry?.untracked) status = 'Untracked';
    const truncated = incomplete(file);
    const deleted = file.lines.some(line => line.startsWith('deleted file mode '));
    const row: Row = { ...file, id: `${status}:${file.path}`, status, part, entry, truncated, deleted };
    if (!file.previewUnavailable && !file.binary && !entry?.omitted && !truncated) {
      row.stats = { additions: file.additions, deletions: file.deletions };
    }
    return row;
  });
}

function count(diff?: Diff, untracked = false) {
  if (!diff || diff.error || !diff.files) return '—';
  if (diff.staged) return diff.files.length;
  return diff.files.filter(file => file.untracked === untracked).length;
}

function comparisonRows(results: Results, committed: boolean) {
  if (committed) return rowsFor('Committed', results.Committed);
  const working = rowsFor('Unstaged', results.Unstaged);
  return [
    ...working.filter(row => row.status === 'Unstaged'),
    ...rowsFor('Staged', results.Staged),
    ...working.filter(row => row.status === 'Untracked')
  ];
}

function changedBetweenReads(diff: Diff, latest: Diff) {
  if (diff.head !== latest.head || diff.branch !== latest.branch) return true;
  if (diff.revision !== latest.revision) return true;
  const before = diff.worktrees?.find(tree => tree.path === diff.worktree);
  const after = latest.worktrees?.find(tree => tree.path === latest.worktree);
  if (!before || !after) return false;
  return before.stagedFiles !== after.stagedFiles || before.unstagedFiles !== after.unstagedFiles || before.changedFiles !== after.changedFiles;
}

export function summarize(results: Results, committed: boolean) {
  const snapshots = Object.values(results).filter(diff => !diff.error);
  const latest = snapshots.at(-1);
  const warnings = new Set(snapshots.flatMap(diff => diff.warnings ?? []));
  let stale = snapshots.some(diff => diff.stale);
  for (const diff of snapshots) {
    if (diff.previousBranch) warnings.add(`Branch switched from ${diff.previousBranch} to ${diff.branch}.`);
    if (latest && changedBetweenReads(diff, latest)) {
      stale = true;
      warnings.add('Worktree changed between comparisons. Refresh before reviewing.');
    }
  }
  const errors: string[] = [];
  for (const [part, diff] of Object.entries(results)) {
    if (diff?.error) errors.push(`${part}: ${diff.error}`);
  }
  const rows = comparisonRows(results, committed);
  const counts = { Unstaged: count(results.Unstaged), Staged: count(results.Staged), Untracked: count(results.Unstaged, true) };
  return { latest, counts, warnings: [...warnings], errors, stale, rows };
}

/** One choice instead of two switches: what to compare, and whose edits. */
export type View = 'all' | 'session' | 'committed';

export function viewOf(scope: Scope, committed: boolean): View {
  if (committed) return 'committed';
  if (scope === 'session') return 'session';
  return 'all';
}

export const statusTitles: Record<Status, string> = { Unstaged: 'Modified', Staged: 'Staged', Untracked: 'New files', Committed: 'Committed' };

/** Git's own letters, plus the words for them. */
export function changeKind(row: Row) {
  if (row.deleted) return { mark: 'D', label: 'Deleted', tone: 'del' } as const;
  if (row.isNew || row.status === 'Untracked') return { mark: 'A', label: 'New', tone: 'add' } as const;
  if (row.oldPath && row.newPath && row.oldPath !== row.newPath) {
    if (row.isCopy) return { mark: 'C', label: 'Copied', tone: 'move' } as const;
    return { mark: 'R', label: 'Renamed', tone: 'move' } as const;
  }
  return { mark: 'M', label: 'Modified', tone: 'edit' } as const;
}

export function splitPath(path: string) {
  const cut = path.replace(/\/$/, '').lastIndexOf('/');
  return { name: path.slice(cut + 1), directory: path.slice(0, Math.max(0, cut)) };
}

/** A file staged and then edited again has two rows but is one file. */
export function totals(rows: Row[]) {
  let additions = 0, deletions = 0;
  for (const { stats } of rows) {
    additions += stats?.additions ?? 0;
    deletions += stats?.deletions ?? 0;
  }
  return { files: new Set(rows.map(row => row.path)).size, additions, deletions };
}

export function selection(rows: Row[], selected?: Pick<Row, 'id' | 'path'>) {
  return rows.find(row => row.id === selected?.id) ?? rows.find(row => row.path === selected?.path) ?? rows[0];
}

export function tabIndex(current: Row | undefined, row: Row) {
  if (current?.id === row.id) return 0;
  return -1;
}

export function navigationIndex(key: string, index: number, length: number) {
  if (key === 'Home') return 0;
  if (key === 'End') return length - 1;
  if (key === 'ArrowDown') return Math.min(length - 1, index + 1);
  if (key === 'ArrowUp') return Math.max(0, index - 1);
}
