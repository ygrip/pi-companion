import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { chmod, mkdtemp, mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { readGitChanges } from '../src/git-changes.ts';
import { createGitRunner, GitDeadlineError } from '../src/git-run.ts';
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
  assert.match(result.warnings.join(' '), /through the shell may be missing/);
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
  const page = readFileSync(new URL('../ui/src/lib/chat/Conversation.svelte', import.meta.url), 'utf8');
  const store = readFileSync(new URL('../ui/src/lib/companion.svelte.ts', import.meta.url), 'utf8');
  const bridge = readFileSync(new URL('../src/bridge.ts', import.meta.url), 'utf8');
  const changes = readFileSync(new URL('../ui/src/lib/changes/Changes.svelte', import.meta.url), 'utf8');
  const header = readFileSync(new URL('../ui/src/lib/changes/ReviewHeader.svelte', import.meta.url), 'utf8');
  const review = readFileSync(new URL('../ui/src/lib/changes/review.svelte.ts', import.meta.url), 'utf8');
  assert.match(page, /tab === 'changes'\}[^]*?<Changes \{id\}/);
  assert.match(review, /if \(!this.online\) return;\s*untrack\(\(\) => this.refresh\(\)\)/);
  assert.match(changes, /review\.show\('all'\)\}>Show all changes<\/button>/);
  assert.match(store, /Pi did not return a Git diff/);
  assert.match(header, /<select id="changes-worktree"[^>]*aria-label="Worktree"/);
  for (const [id, label] of [['all', 'All'], ['session', 'By Pi'], ['committed', 'Committed']]) {
    assert.ok(header.includes(`{ id: '${id}', label: '${label}'`), label);
  }
  assert.match(header, /review.change\(review.scope, event.currentTarget.value, review.committed\)/);
  assert.match(bridge, /const touched = sessionChangedPaths\(manager\?\.getBranch\?\.\(\)/);
  assert.match(bridge, /if \(scope === "session"\) filter = touched;/);
  assert.match(review, /scope = \$state<Scope>\('worktree'\)/);
  assert.match(page, /class:reviewing=\{tab === 'changes'\}/);
  assert.match(store, /scope: inner\.scope === 'session'/);
  assert.match(store, /inner\.requestId !== expected/);
  assert.match(changes, /aria-label="Changed file navigation"/);
  assert.match(changes, /\{#key review.current.id\}<Patch/);
});

const names = (changes: Awaited<ReturnType<typeof readGitChanges>>) => changes.files.map(file => file.path).sort();

test('commits stay reviewable against an explicit baseline after the tree is clean', () => repository(async (repo, directory) => {
  const worker = join(directory, 'worker');
  await git(repo, 'branch', '-M', 'main');
  await git(repo, 'worktree', 'add', '-q', '-b', 'feature', worker, 'HEAD');
  await writeFile(join(worker, 'tracked.txt'), 'committed by the agent\n');
  await git(worker, 'commit', '-qam', 'agent change');
  const clean = await readGitChanges(repo, false, worker);
  assert.deepEqual(clean.files, []);
  assert.ok(clean.baseline && 'ref' in clean.baseline);
  assert.equal(clean.baseline.ref, 'main');
  assert.equal(clean.baseline.ahead, 1);
  assert.equal(clean.baseline.commits[0].subject, 'agent change');
  const committed = await readGitChanges(repo, false, worker, undefined, { committed: true });
  assert.deepEqual(names(committed), ['tracked.txt']);
  assert.match(committed.diff, /\+committed by the agent/);
  const onMain = await readGitChanges(repo, false);
  assert.ok(onMain.baseline && 'missing' in onMain.baseline, 'no upstream is stated, not shown as clean');
}));

test('the whole worktree shows shell edits and renames, and labels what the session recorded', () => repository(async repo => {
  await writeFile(join(repo, 'agent.txt'), 'by the session\n');
  await writeFile(join(repo, 'shell.txt'), 'by a shell command\n');
  await git(repo, 'mv', 'tracked.txt', 'renamed.txt');
  const changes = await readGitChanges(repo, false, undefined, undefined, { attributedPaths: ['agent.txt'] });
  const status = (await git(repo, 'status', '--porcelain', '--untracked-files=all')).stdout;
  assert.deepEqual(names(changes), ['agent.txt', 'shell.txt']);
  for (const path of names(changes)) assert.ok(status.includes(path), path);
  assert.deepEqual(Object.fromEntries(changes.files.map(file => [file.path, file.attribution])), { 'agent.txt': 'session', 'shell.txt': 'unknown' });
  assert.deepEqual(names(await readGitChanges(repo, true)), ['renamed.txt']);
}));

test('a slow or missing sibling never delays or replaces the selected worktree', () => repository(async (repo, directory) => {
  const slow = join(directory, 'slow');
  const gone = join(directory, 'gone');
  await git(repo, 'worktree', 'add', '-q', '-b', 'slow', slow, 'HEAD');
  await git(repo, 'worktree', 'add', '-q', '-b', 'gone', gone, 'HEAD');
  await rm(gone, { recursive: true, force: true });
  await writeFile(join(repo, 'tracked.txt'), 'selected\n');
  const createRunner: typeof createGitRunner = (deadline, signal) => {
    const run = createGitRunner(deadline, signal);
    return async (cwd, args) => {
      if (cwd !== slow) return run(cwd, args);
      await new Promise(resolve => setTimeout(resolve, Math.max(0, deadline - Date.now())));
      throw new GitDeadlineError();
    };
  };
  const changes = await readGitChanges(repo, false, undefined, undefined, { createRunner, siblingBudgetMs: 400 });
  assert.match(changes.diff, /\+selected/);
  assert.match(changes.worktrees.find(tree => tree.path === slow)?.error ?? '', /too long/);
  assert.ok(changes.worktrees.find(tree => tree.path === gone)?.error);
  await assert.rejects(readGitChanges(repo, false, gone));
  await assert.rejects(readGitChanges(repo, false, undefined, undefined, { budgetMs: 0 }), /did not finish in time/);
}));

test('a cancelled request stops and a file written mid-read is reported as stale', () => repository(async repo => {
  const cancelled = new AbortController();
  cancelled.abort();
  await assert.rejects(readGitChanges(repo, false, undefined, undefined, { signal: cancelled.signal }));
  await writeFile(join(repo, 'tracked.txt'), 'first\n');
  let writes = 0;
  const createRunner: typeof createGitRunner = (deadline, signal) => {
    const run = createGitRunner(deadline, signal);
    return async (cwd, args) => {
      const output = await run(cwd, args);
      if (args[0] === 'diff') await writeFile(join(repo, 'tracked.txt'), 'write ' + 'x'.repeat(++writes) + '\n');
      return output;
    };
  };
  const changes = await readGitChanges(repo, false, undefined, undefined, { createRunner });
  assert.equal(changes.stale, true);
  assert.ok(changes.warnings.some(warning => warning.includes('changed while this was loading')));
}));

test('a credential file changed after the listing never reaches the patch', () => repository(async repo => {
  await writeFile(join(repo, '.env'), 'TOKEN=old\n');
  await writeFile(join(repo, 'notes.txt'), 'old\n');
  await git(repo, 'add', '-f', '.env', 'notes.txt');
  await git(repo, 'commit', '-qm', 'track');
  await writeFile(join(repo, 'notes.txt'), 'new\n');
  const createRunner: typeof createGitRunner = (deadline, signal) => {
    const run = createGitRunner(deadline, signal);
    return async (cwd, args) => {
      if (args[0] === 'diff') await writeFile(join(repo, '.env'), 'TOKEN=leaked-value\n');
      return run(cwd, args);
    };
  };
  const changes = await readGitChanges(repo, false, undefined, undefined, { createRunner });
  assert.match(changes.diff, /notes\.txt/);
  assert.doesNotMatch(changes.diff, /leaked-value/);
}));

test('an index-only change gives the staged and unstaged parts a new revision, also in a linked worktree', () => repository(async (repo, directory) => {
  const linked = join(directory, 'linked');
  await git(repo, 'worktree', 'add', '-q', '-b', 'linked', linked);
  for (const checkout of [repo, linked]) {
    const tracked = join(checkout, 'tracked.txt');
    await writeFile(tracked, 'first staged\n');
    await git(checkout, 'add', 'tracked.txt');
    await writeFile(tracked, 'working copy\n');
    const unstaged = await readGitChanges(checkout, false);
    const staged = await readGitChanges(checkout, true);
    assert.equal(staged.revision, unstaged.revision);

    // Stage other content without touching the working file: the status stays "MM".
    const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: checkout, input: 'second staged\n' }).toString().trim();
    await git(checkout, 'update-index', '--cacheinfo', `100644,${blob},tracked.txt`);
    const restaged = await readGitChanges(checkout, true);
    assert.notEqual(restaged.revision, unstaged.revision);
    assert.match(restaged.diff, /second staged/);
  }
}));

test('an index change during a read is reported as stale', () => repository(async repo => {
  await writeFile(join(repo, 'tracked.txt'), 'staged\n');
  await git(repo, 'add', 'tracked.txt');
  await writeFile(join(repo, 'tracked.txt'), 'working copy\n');
  let version = 0;
  const createRunner: typeof createGitRunner = (deadline, signal) => {
    const run = createGitRunner(deadline, signal);
    return async (cwd, args) => {
      if (args[0] === 'diff' && args.includes('--src-prefix=a/')) {
        version += 1;
        const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd, input: `version ${version}\n` }).toString().trim();
        await git(cwd, 'update-index', '--cacheinfo', `100644,${blob},tracked.txt`);
      }
      return run(cwd, args);
    };
  };
  const changes = await readGitChanges(repo, true, undefined, undefined, { createRunner });
  assert.equal(changes.stale, true);
}));
