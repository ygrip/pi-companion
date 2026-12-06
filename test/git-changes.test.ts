import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdtemp, mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { readGitChanges } from '../src/git-changes.ts';
import { splitChangedFiles } from '../ui/src/lib/diff.ts';

const exec = promisify(execFile);
const git = async (cwd: string, ...args: string[]) => exec('git', ['-c', 'user.name=Companion Test', '-c', 'user.email=companion@example.invalid', ...args], { cwd });

async function repository(run: (repo: string, directory: string) => Promise<void>) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'companion-changes-')));
  const repo = join(directory, 'repo');
  await mkdir(repo);
  try {
    await git(repo, 'init', '-q');
    await writeFile(join(repo, 'tracked.txt'), 'original\n');
    await writeFile(join(repo, '.gitignore'), 'ignored/\n');
    await git(repo, 'add', '.');
    await git(repo, 'commit', '-qm', 'initial');
    await run(repo, directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test('unstaged includes new text and empty files while staged stays separate', () => repository(async repo => {
  await writeFile(join(repo, 'tracked.txt'), 'modified\n');
  await writeFile(join(repo, 'new name.txt'), 'new content\n');
  await writeFile(join(repo, 'empty.txt'), '');
  await mkdir(join(repo, 'ignored'));
  await writeFile(join(repo, 'ignored', 'secret.txt'), 'must stay ignored');
  const unstaged = await readGitChanges(repo, false);
  const files = splitChangedFiles(unstaged.diff);
  assert.equal(unstaged.worktree, repo);
  assert.equal(unstaged.worktrees[0].changedFiles, 3);
  assert.equal(files.length, 3);
  assert.equal(files.find(file => file.path === 'new name.txt')?.isNew, true);
  assert.equal(files.find(file => file.path === 'new name.txt')?.additions, 1);
  assert.equal(files.find(file => file.path === 'empty.txt')?.isNew, true);
  assert.ok(!unstaged.diff.includes('secret.txt'));
  assert.equal((await readGitChanges(repo, true)).diff, '');
  await git(repo, 'add', 'new name.txt');
  const staged = await readGitChanges(repo, true);
  assert.equal(splitChangedFiles(staged.diff).length, 1);
  assert.equal(splitChangedFiles(staged.diff)[0].path, 'new name.txt');
  assert.equal(staged.worktrees[0].stagedFiles, 1);
}));

test('registered worktrees have independent file counts and cannot select another repository', () => repository(async (repo, directory) => {
  const worker = join(directory, 'worker');
  await git(repo, 'worktree', 'add', '-q', '-b', 'worker', worker, 'HEAD');
  await writeFile(join(worker, 'tracked.txt'), 'worker changes\n');
  await writeFile(join(worker, 'new.txt'), 'worker new\n');
  const main = await readGitChanges(repo, false);
  assert.equal(main.diff, '');
  assert.equal(main.worktrees.find(tree => tree.path === worker)?.changedFiles, 2);
  const selected = await readGitChanges(repo, false, worker);
  assert.equal(selected.worktree, worker);
  assert.equal(selected.branch, 'worker');
  assert.equal(splitChangedFiles(selected.diff).length, 2);
  assert.ok(selected.diff.includes('worker changes'));
  const fromWorker = await readGitChanges(worker, false);
  assert.equal(fromWorker.worktree, worker, 'default is the session checkout, not the primary worktree');
  const unrelated = join(directory, 'other');
  await mkdir(unrelated);
  await git(unrelated, 'init', '-q');
  await assert.rejects(readGitChanges(repo, false, unrelated), /not a registered worktree/);
}));

test('untracked binaries, symlinks, oversized and generated files remain visible without unsafe previews', () => repository(async (repo, directory) => {
  await writeFile(join(repo, 'binary.bin'), Buffer.from([0, 1, 2]));
  await writeFile(join(repo, 'large.txt'), 'x'.repeat(256 * 1024 + 1));
  await mkdir(join(repo, 'node_modules'));
  await writeFile(join(repo, 'node_modules', 'package.js'), 'generated payload must not render');
  const secret = join(directory, 'outside.txt');
  await writeFile(secret, 'external secret must not render');
  await symlink(secret, join(repo, 'link.txt'));
  const result = await readGitChanges(repo, false);
  const files = splitChangedFiles(result.diff);
  assert.equal(files.length, 4);
  assert.equal(files.find(file => file.path === 'binary.bin')?.binary, true);
  assert.equal(files.find(file => file.path === 'link.txt')?.isNew, true);
  assert.match(result.diff, /Preview omitted for a symlink/);
  assert.match(result.diff, /exceeds 256 KiB/);
  assert.match(result.diff, /generated files/);
  assert.ok(!result.diff.includes('external secret must not render'));
  assert.ok(!result.diff.includes('generated payload must not render'));
}));

test('status rename records count one file and quoted new paths retain their labels', () => repository(async repo => {
  await git(repo, 'mv', 'tracked.txt', 'renamed.txt');
  await writeFile(join(repo, 'tab\tname.txt'), 'one\ntwo');
  const result = await readGitChanges(repo, false);
  assert.equal(result.worktrees[0].changedFiles, 2);
  assert.equal(result.worktrees[0].stagedFiles, 1);
  assert.equal(splitChangedFiles(result.diff)[0].path, 'tab\tname.txt');
  assert.match(result.diff, /No newline at end of file/);
}));

test('new-file preview batches are bounded and disclose omitted files', () => repository(async repo => {
  await Promise.all(Array.from({ length: 202 }, (_, i) => writeFile(join(repo, `${i}.txt`), 'new\n')));
  const result = await readGitChanges(repo, false);
  assert.equal(result.worktrees[0].changedFiles, 202);
  assert.equal(splitChangedFiles(result.diff).length, 200);
  const allFiles = splitChangedFiles(result.diff, result.files);
  assert.equal(allFiles.length, 202, 'preview limits must not hide changed files');
  assert.equal(allFiles.filter(file => file.lines[0].startsWith('Preview unavailable')).length, 2);
  assert.ok(allFiles.every(file => file.isNew));
  assert.match(result.warnings.join(' '), /first 200 of 202/);
}));

test('oversized tracked patches preserve the complete file inventory', () => repository(async repo => {
  await writeFile(join(repo, 'tracked.txt'), 'x'.repeat(4 * 1024 * 1024 + 1));
  const result = await readGitChanges(repo, false);
  assert.equal(result.diff, '');
  assert.deepEqual(result.files, [{ path: 'tracked.txt', untracked: false }]);
  assert.match(result.warnings.join(' '), /exceeds 4 MiB/);
  const files = splitChangedFiles(result.diff, result.files);
  assert.equal(files.length, 1);
  assert.equal(files[0].path, 'tracked.txt');
  assert.equal(files[0].previewUnavailable, true);
}));

test('file inventory stays scoped to selected worktree and staging area', () => repository(async repo => {
  await writeFile(join(repo, 'staged.txt'), 'staged\n');
  await git(repo, 'add', 'staged.txt');
  await writeFile(join(repo, 'new.txt'), 'untracked\n');
  await writeFile(join(repo, 'tracked.txt'), 'modified\n');
  assert.deepEqual((await readGitChanges(repo, true)).files, [{ path: 'staged.txt', untracked: false }]);
  assert.deepEqual((await readGitChanges(repo, false)).files.map(file => file.path).sort(), ['new.txt', 'tracked.txt']);
  await git(repo, 'config', 'diff.noprefix', 'true');
  await git(repo, 'config', 'diff.mnemonicPrefix', 'true');
  const result = await readGitChanges(repo, false);
  assert.equal(splitChangedFiles(result.diff, result.files).filter(file => file.path === 'tracked.txt').length, 1);
  assert.match(result.diff, /diff --git a\/tracked.txt b\/tracked.txt/);
}));

test('session scope excludes unrelated dirt from inventories, patches, previews and counts', () => repository(async repo => {
  await mkdir(join(repo, 'subdir'));
  await writeFile(join(repo, 'tracked.txt'), 'unrelated baseline dirt\n');
  await writeFile(join(repo, 'subdir', 'session.txt'), 'session change\n');
  await writeFile(join(repo, 'unrelated.txt'), 'unrelated new file\n');
  const result = await readGitChanges(join(repo, 'subdir'), false, undefined, [join(repo, 'subdir', 'session.txt')]);
  assert.equal(result.scope, 'session');
  assert.deepEqual(result.files, [{ path: 'subdir/session.txt', untracked: true }]);
  assert.equal(result.worktrees[0].changedFiles, 1);
  assert.equal(result.worktrees[0].unstagedFiles, 1);
  assert.equal(splitChangedFiles(result.diff)[0].path, 'subdir/session.txt');
  assert.ok(!result.diff.includes('unrelated'));
  assert.match(result.warnings.join(' '), /Shell-only edits/);
  const empty = await readGitChanges(repo, false, undefined, []);
  assert.equal(empty.diff, '');
  assert.deepEqual(empty.files, []);
  assert.equal(empty.worktrees[0].changedFiles, 0);
}));

test('session scope uses literal filenames and handles renamed or deleted paths', () => repository(async repo => {
  const literal = ':(glob)*.txt';
  await writeFile(join(repo, literal), 'literal original\n');
  await git(repo, 'add', '--', ':(literal)' + literal);
  await git(repo, 'commit', '-qm', 'literal fixture');
  await writeFile(join(repo, literal), 'literal edited\n');
  await writeFile(join(repo, 'tracked.txt'), 'unrelated edited\n');
  const selected = await readGitChanges(repo, false, undefined, [join(repo, literal)]);
  assert.deepEqual(selected.files, [{ path: literal, untracked: false }]);
  assert.ok(selected.diff.includes('literal edited'));
  assert.ok(!selected.diff.includes('unrelated edited'));
  await git(repo, 'restore', 'tracked.txt');
  await git(repo, 'mv', 'tracked.txt', 'renamed.txt');
  const renamed = await readGitChanges(repo, true, undefined, [join(repo, 'tracked.txt')]);
  assert.deepEqual(renamed.files, [{ path: 'renamed.txt', untracked: false }]);
  assert.match(renamed.diff, /rename from tracked.txt/);
  assert.equal(renamed.worktrees[0].stagedFiles, 1);
  await git(repo, 'reset', '--hard', '-q', 'HEAD');
  await rm(join(repo, 'tracked.txt'));
  const deleted = await readGitChanges(repo, false, undefined, [join(repo, 'tracked.txt')]);
  assert.deepEqual(deleted.files, [{ path: 'tracked.txt', untracked: false }]);
  assert.match(deleted.diff, /deleted file mode/);
}));

test('session scope does not map a main-checkout edit onto a different worktree', () => repository(async (repo, directory) => {
  const worker = join(directory, 'worker');
  await git(repo, 'worktree', 'add', '-q', '-b', 'worker', worker, 'HEAD');
  await writeFile(join(repo, 'tracked.txt'), 'main change\n');
  await writeFile(join(worker, 'tracked.txt'), 'worker change\n');
  const result = await readGitChanges(repo, false, worker, [join(repo, 'tracked.txt')]);
  assert.equal(result.diff, '');
  assert.deepEqual(result.files, []);
  assert.equal(result.worktrees.find(tree => tree.path === repo)?.changedFiles, 1);
  assert.equal(result.worktrees.find(tree => tree.path === worker)?.changedFiles, 0);
  const workerResult = await readGitChanges(repo, false, worker, [join(worker, 'tracked.txt')]);
  assert.match(workerResult.diff, /worker change/);
}));

test('review ignores ambient Git repository, index and pathspec routing', () => repository(async (repo, directory) => {
  const worker = join(directory, 'worker');
  await git(repo, 'worktree', 'add', '-q', '-b', 'isolation', worker, 'HEAD');
  await writeFile(join(repo, 'tracked.txt'), 'wrong primary checkout\n');
  await writeFile(join(worker, 'tracked.txt'), 'selected linked checkout\n');
  const overrides = {
    GIT_DIR: join(repo, '.git'), GIT_WORK_TREE: repo, GIT_INDEX_FILE: join(repo, '.git', 'index'),
    GIT_LITERAL_PATHSPECS: '1', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'diff.noprefix', GIT_CONFIG_VALUE_0: 'true'
  };
  const saved = Object.entries(overrides).map(([key, value]) => {
    const prior = process.env[key];
    process.env[key] = value;
    return [key, prior] as const;
  });
  try {
    const review = await readGitChanges(worker, false, worker, [join(worker, 'tracked.txt')]);
    assert.equal(review.worktree, worker);
    assert.deepEqual(review.files, [{ path: 'tracked.txt', untracked: false }]);
    assert.match(review.diff, /diff --git a\/tracked.txt b\/tracked.txt/);
    assert.match(review.diff, /selected linked checkout/);
    assert.doesNotMatch(review.diff, /wrong primary checkout/);
  } finally {
    for (const [key, value] of saved) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
}));

test('split staged/unstaged reviews retain their own changes to one file and untracked additions', () => repository(async repo => {
  await writeFile(join(repo, 'tracked.txt'), 'staged content\n');
  await git(repo, 'add', 'tracked.txt');
  await writeFile(join(repo, 'tracked.txt'), '+++ unstaged content\n');
  await writeFile(join(repo, 'new.txt'), 'untracked content\n');
  const staged = await readGitChanges(repo, true);
  const unstaged = await readGitChanges(repo, false);
  assert.match(staged.diff, /\+staged content/);
  assert.doesNotMatch(staged.diff, /unstaged content|untracked content/);
  assert.match(unstaged.diff, /-staged content/);
  const tracked = splitChangedFiles(unstaged.diff, unstaged.files).find(file => file.path === 'tracked.txt')!;
  assert.equal(tracked.lineClasses[tracked.lines.indexOf('++++ unstaged content')], 'add');
  assert.match(unstaged.diff, /untracked content/);
}));

test('rename status and patch agree despite local rename configuration', () => repository(async repo => {
  await git(repo, 'config', 'status.renames', 'false');
  await git(repo, 'config', 'diff.renames', 'false');
  await git(repo, 'mv', 'tracked.txt', 'renamed.txt');
  const result = await readGitChanges(repo, true, undefined, [join(repo, 'tracked.txt')]);
  assert.deepEqual(result.files, [{ path: 'renamed.txt', untracked: false }]);
  assert.equal(splitChangedFiles(result.diff, result.files)[0].oldPath, 'tracked.txt');
  assert.match(result.diff, /rename from tracked.txt/);
}));

test('space-bearing checkout and literal binary/mode-only filenames remain selectable', { skip: process.platform === 'win32' }, () => repository(async (repo, directory) => {
  const worker = join(directory, 'worker ');
  await git(repo, 'worktree', 'add', '-q', '-b', 'space', worker, 'HEAD');
  const bin = 'ambiguous b/file.bin', mode = 'ambiguous b/mode.sh ', text = ' trailing.txt ';
  await mkdir(join(worker, 'ambiguous b'));
  await writeFile(join(worker, bin), Buffer.from([0, 1, 2]));
  await writeFile(join(worker, mode), 'echo fixture\n', { mode: 0o644 });
  await writeFile(join(worker, text), 'original\n');
  await git(worker, 'add', '.');
  await git(worker, 'commit', '-qm', 'ambiguous paths');
  await writeFile(join(worker, bin), Buffer.from([0, 1, 4]));
  await chmod(join(worker, mode), 0o755);
  await writeFile(join(worker, text), 'replacement\n');
  const result = await readGitChanges(worker, false);
  assert.equal(result.worktree, worker);
  const files = splitChangedFiles(result.diff, result.files);
  assert.equal(files.find(file => file.path === bin)?.binary, true);
  assert.equal(files.find(file => file.path === mode)?.previewUnavailable, false);
  assert.equal(files.find(file => file.path === text)?.additions, 1);
}));

test('Changes refreshes on open and distinguishes active session lineage from explicit worktree review', () => {
  const page = readFileSync(new URL('../ui/src/routes/sessions/[id]/+page.svelte', import.meta.url), 'utf8');
  const store = readFileSync(new URL('../ui/src/lib/companion.svelte.ts', import.meta.url), 'utf8');
  const bridge = readFileSync(new URL('../src/bridge.ts', import.meta.url), 'utf8');
  assert.match(page, /if \(tab !== 'changes'[^\n]*companion\.connection !== 'online'\) return;\s*untrack\(\(\) => \{ if \(session\) loadDiff\(\); \}\)/);
  assert.match(page, />Review entire worktree<\/button>/);
  assert.match(store, /Pi did not return a Git diff/);
  assert.match(page, /<label for="changes-worktree">Worktree<\/label>/);
  assert.match(page, /<details class="review-options">/);
  assert.match(page, />Session edits<\/button>/);
  assert.match(page, />Entire worktree<\/button>/);
  assert.match(bridge, /scope === "worktree" \? undefined : sessionChangedPaths\(manager\?\.getBranch\?\.\(\)/);
  assert.match(page, /diff\?\.scope === 'session'/);
  assert.match(page, /class:reviewing=\{tab === 'changes'\}/);
  assert.match(store, /scope: inner\.scope === 'session'/);
  assert.match(page, /file\.isNew[^]*?class="chip new-file">New/);
  assert.match(store, /inner\.requestId !== expected/);
  assert.match(page, /aria-label="Changed file navigation"/);
  assert.match(page, /aria-label="Next changed file"/);
  assert.match(page, /selectedDiffFile \? \[selectedDiffFile\] : \[\]/);
  assert.match(page, /splitChangedFiles\(diff\?\.text \?\? '', diff\?\.files\)/);
});
