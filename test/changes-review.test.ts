import test from 'node:test';
import assert from 'node:assert/strict';
import { filterChangedFiles, numberDiffLines } from '../ui/src/lib/diff.ts';
import { changeKind, completedTools, navigationIndex, selection, splitPath, summarize, totals, validateReply, viewOf } from '../ui/src/lib/changes/review.ts';
import type { Diff } from '../ui/src/lib/types.ts';

const patch = 'diff --git a/a.ts b/a.ts\n@@ -1 +1 @@\n-old\n+new\n';
const unstaged: Diff = {
  staged: false, text: patch, at: 1, worktree: '/repo', branch: 'main', head: 'a',
  files: [{ path: 'a.ts', untracked: false, attribution: 'session' }, { path: 'new', untracked: true }]
};
const staged: Diff = { ...unstaged, staged: true, files: unstaged.files?.slice(0, 1) };

test('All keeps both patches for a partially staged file and separates untracked inventory', () => {
  const { counts, rows } = summarize({ Unstaged: unstaged, Staged: staged }, false);
  assert.deepEqual(counts, { Unstaged: 1, Staged: 1, Untracked: 1 });
  assert.deepEqual(rows.map(row => row.id), ['Unstaged:a.ts', 'Staged:a.ts', 'Untracked:new']);
  assert.equal(rows[0].entry?.attribution, 'session');
  assert.deepEqual(rows[0].stats, { additions: 1, deletions: 1 });
  assert.equal(rows[2].stats, undefined);
  const hits = filterChangedFiles(rows, ' A.TS ');
  assert.equal(selection(hits, rows[1]), rows[1]);
  assert.equal(selection(hits.slice(1), rows[0]), rows[1]);
  assert.equal(selection(filterChangedFiles(rows, 'missing')), undefined);
});

test('the summary counts files once and names what happened to each', () => {
  const { rows } = summarize({ Unstaged: unstaged, Staged: staged }, false);
  assert.deepEqual(totals(rows), { files: 2, additions: 2, deletions: 2 });
  assert.deepEqual(rows.map(row => changeKind(row).mark), ['M', 'M', 'A']);
  assert.equal(changeKind({ ...rows[0], deleted: true }).label, 'Deleted');
  assert.equal(changeKind({ ...rows[0], oldPath: 'before.ts' }).label, 'Renamed');
  assert.deepEqual(splitPath('src/lib/a.ts'), { name: 'a.ts', directory: 'src/lib' });
  assert.deepEqual(splitPath('new/'), { name: 'new/', directory: '' });
  assert.deepEqual([viewOf('worktree', false), viewOf('session', false), viewOf('worktree', true)], ['all', 'session', 'committed']);
});

test('large, truncated, binary and withheld previews do not invent zero totals', () => {
  const content = Array.from({ length: 2000 }, () => '+line').join('\n');
  const text = [
    `diff --git a/big b/big\n@@ -0,0 +1,2000 @@\n${content}`,
    'diff --git a/partial b/partial\n@@ -1 +1,2 @@\n-old\n+new',
    'diff --git a/icon b/icon\nBinary files a/icon and b/icon differ',
    'diff --git a/generated b/generated\nPreview omitted for generated files.',
    'diff --git a/private b/private\nnew file mode 100644'
  ].join('\n');
  const files = ['big', 'partial', 'icon', 'generated'].map(path => ({ path, untracked: false }));
  const { rows } = summarize({ Unstaged: { ...unstaged, text, files: [...files, { path: 'private', untracked: false, omitted: 'blocked' }] } }, false);
  assert.deepEqual(rows.map(row => row.stats?.additions), [2000, undefined, undefined, undefined, undefined]);
  assert.equal(numberDiffLines(rows[0], 500).at(-1)?.newLine, 498);
  assert.equal(rows[1].truncated, true);
  assert.equal(rows[2].binary, true);
});

test('partial refreshes leave failed counts unknown and report revision changes', () => {
  const partial = summarize({ Unstaged: unstaged, Staged: { ...staged, error: 'timed out' } }, false);
  assert.deepEqual(partial.errors, ['Staged: timed out']);
  assert.equal(partial.counts.Staged, '—');
  const switched = summarize({ Unstaged: unstaged, Staged: { ...staged, head: 'b', previousBranch: 'topic' } }, false);
  assert.ok(switched.stale);
  assert.match(switched.warnings.join(' '), /topic/);
  const committed = { ...unstaged, committed: true, baseline: { ref: 'main', base: 'a', ahead: 1, commits: [] } };
  assert.equal(summarize({ Staged: staged, Committed: committed }, true).rows[0].status, 'Committed');
  assert.equal(validateReply(committed, 'Committed', 'worktree', '/repo'), undefined);
  assert.ok(validateReply(committed, 'Unstaged', 'worktree'));
  assert.ok(validateReply(unstaged, 'Unstaged', 'session'));
  assert.ok(validateReply(unstaged, 'Unstaged', 'worktree', '/other'));
});

test('tool completion changes the refresh key even when an earlier tool finishes last', () => {
  const tool = { id: 1, kind: 'tool' as const, title: 'bash', body: 'git commit', at: 1 };
  const done = { ...tool, id: 2, status: 'ok' as const };
  assert.equal(completedTools([{ ...tool, status: 'running' }, done]), '2');
  assert.equal(completedTools([{ ...tool, status: 'ok' }, done]), '1,2');
});

for (const [key, from, expected] of [['Home', 1, 0], ['End', 0, 2], ['ArrowUp', 0, 0], ['ArrowDown', 0, 1], ['Tab', 0, undefined]] as const) {
  test(`file navigation: ${key}`, () => assert.equal(navigationIndex(key, from, 3), expected));
}
