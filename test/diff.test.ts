import assert from 'node:assert/strict';
import { test } from 'node:test';
import { splitChangedFiles, diffLineClass } from '../ui/src/lib/diff.ts';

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

test('copy metadata and literal trailing spaces are kept in structured previews', () => {
  const [copy] = splitChangedFiles('diff --git a/original file b/copied file \nsimilarity index 100%\ncopy from original file\ncopy to copied file ',
    [{ path: 'copied file ', untracked: false }]);
  assert.equal(copy.path, 'copied file ');
  assert.equal(copy.oldPath, 'original file');
  assert.equal(copy.isCopy, true);
  assert.equal(copy.previewUnavailable, false);
});
