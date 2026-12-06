import assert from 'node:assert/strict';
import { test } from 'node:test';
import { splitChangedFiles, diffLineClass, numberDiffLines, replacementDiff } from '../ui/src/lib/diff.ts';

const splitDiff = (text: string) => splitChangedFiles(text).map((file) => ({
  path: file.path, lines: file.lines, add: file.additions, del: file.deletions
}));

test('splits patches by file and excludes headers from line counts', () => {
  const patch = 'diff --git a/one.ts b/one.ts\n--- a/one.ts\n+++ b/one.ts\n@@ -1 +1 @@\n-old\n+new\ndiff --git a/two.png b/two.png\nBinary files a/two.png and b/two.png differ';
  const files = splitDiff(patch);
  assert.equal(files.length, 2);
  assert.equal(files[0].path, 'one.ts');
  assert.equal(files[0].add, 1);
  assert.equal(files[0].del, 1);
  assert.equal(files[0].lines.join('\n') + '\n' + files[1].lines.join('\n'), patch);
  assert.equal(files[1].path, 'two.png');
  assert.equal(files[1].add, 0);
});

test('preserves renames, deleted files, quoted names and preambles', () => {
  const patch = 'preamble\ndiff --git a/old b/new\nsimilarity index 100%\nrename from old\nrename to new\ndiff --git a/gone b/gone\ndeleted file mode 100644\n--- a/gone\n+++ /dev/null\n-removed\ndiff --git "a/a\\tfile" "b/a\\tfile"\n+added';
  const files = splitDiff(patch);
  assert.equal(files.length, 4);
  assert.equal(files[1].path, 'new');
  assert.equal(files[2].path, 'gone');
  assert.equal(files[3].path, 'a\tfile');
  assert.equal(files.flatMap((file) => file.lines).join('\n'), patch);
});

test('unquoted paths containing spaces use the full destination name', () => {
  const files = splitDiff('diff --git a/folder/old name.ts b/folder/new name.ts\nrename from folder/old name.ts\nrename to folder/new name.ts');
  assert.equal(files[0].path, 'folder/new name.ts');
});

test('empty changes have no files and diff classes do not collide with upload cards', () => {
  assert.deepEqual(splitDiff(''), []);
  assert.deepEqual(splitDiff('\n\n'), []);
  assert.equal(diffLineClass('diff --git a/x b/x'), 'file-header');
  assert.equal(diffLineClass('+++ b/x'), '');
  assert.equal(diffLineClass('--- a/x'), '');
  assert.equal(diffLineClass('+added'), 'add');
  assert.equal(diffLineClass('-removed'), 'del');
  assert.equal(diffLineClass('@@ -1 +1 @@'), 'hunk');
});

test('per-line patch styles respect hunk boundaries and combined prefix columns', () => {
  const [file, combined] = splitChangedFiles([
    'diff --git a/file b/file', '--- a/file', '+++ b/file', '@@ -1 +1 @@',
    '--- deleted source text', '+++ added source text', 'diff --cc combined', '@@@ -1 -1 +1 @@@',
    ' -deleted from second parent', ' +added to second parent'
  ].join('\n'));
  assert.deepEqual(file.lineClasses, ['file-header', '', '', 'hunk', 'del', 'add']);
  assert.equal(file.additions, 1);
  assert.equal(file.deletions, 1);
  assert.deepEqual(combined.lineClasses, ['file-header', 'hunk', 'del', 'add']);
  assert.equal(combined.additions, 1);
  assert.equal(combined.deletions, 1);
});

test('numbered patches track old and new lines across context, removals, additions and hunks', () => {
  const [file] = splitChangedFiles([
    'diff --git a/file b/file', '--- a/file', '+++ b/file', '@@ -4,3 +8,4 @@ title',
    ' context', '-removed', '+added one', '+added two', '\\ No newline at end of file',
    '@@ -10 +13 @@', '-last old', '+last new'
  ].join('\n'));
  const lines = numberDiffLines(file);
  assert.deepEqual(lines.slice(3, 9).map(line => [line.oldLine, line.newLine]), [
    [null, null], [4, 8], [5, null], [null, 9], [null, 10], [null, null]
  ]);
  assert.deepEqual(lines.slice(9).map(line => [line.oldLine, line.newLine]), [[null, null], [10, null], [null, 13]]);
});

test('binary and omitted patch notices remain visible without fabricated source line numbers', () => {
  const files = splitChangedFiles([
    'diff --git a/image b/image', 'Binary files a/image and b/image differ',
    'diff --git a/large b/large', 'Preview omitted: file exceeds limit'
  ].join('\n'));
  assert.ok(files[0].binary);
  assert.deepEqual(files.map(file => numberDiffLines(file).map(line => [line.text, line.oldLine, line.newLine])), [
    [['diff --git a/image b/image', null, null], ['Binary files a/image and b/image differ', null, null]],
    [['diff --git a/large b/large', null, null], ['Preview omitted: file exceeds limit', null, null]]
  ]);
});

test('chat patches show nearby context and use only the recorded before/after text', () => {
  assert.deepEqual(replacementDiff('a\nb\nc\nd\nold\ne\nf\ng\nh', 'a\nb\nc\nd\nnew\ne\nf\ng\nh').map(line => line.marker + line.text), [
    ' b', ' c', ' d', '-old', '+new', ' e', ' f', ' g',
  ]);
  assert.deepEqual(replacementDiff(undefined, 'written\n').map(line => line.marker + line.text), ['+written']);
  assert.deepEqual(replacementDiff('same', 'same'), []);
});

test('copy metadata and literal trailing spaces are kept in structured previews', () => {
  const [copy] = splitChangedFiles('diff --git a/original file b/copied file \nsimilarity index 100%\ncopy from original file\ncopy to copied file ',
    [{ path: 'copied file ', untracked: false }]);
  assert.equal(copy.path, 'copied file ');
  assert.equal(copy.oldPath, 'original file');
  assert.equal(copy.isCopy, true);
  assert.equal(copy.previewUnavailable, false);
});
