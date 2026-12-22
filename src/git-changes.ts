import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import type { GitChanges, GitWorktree } from './protocol.js';
import { BLOCKED_NOTICE, CONFIRM_NOTICE, omittedPatch, redactSecretHunks } from './git-preview.ts';
import { looksLikeSecret, pathSensitivity, type Sensitivity } from './sensitive.ts';

const exec = promisify(execFile);
const MAX_OUTPUT = 4 * 1024 * 1024;
const MAX_NEW_FILE = 256 * 1024;
const MAX_NEW_PREVIEWS = 200;
const MAX_WORKTREES = 64;
const GENERATED = /(?:^|\/)(?:node_modules|\.git|\.svelte-kit|\.next|target|dist|build)(?:\/|$)/;
// Pi may be launched with GIT_DIR, GIT_WORK_TREE or a temporary index
// inherited from a script. Changes reviews the selected checkout's own Git
// state, not that ambient repository, index, config or pathspec override.
function gitEnvironment() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  return { ...env, LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1' };
}

const git = async (cwd: string, args: string[]) => (await exec('git', ['-c', 'core.fsmonitor=false', '-c', 'core.quotePath=true', ...args], { cwd, env: gitEnvironment(), maxBuffer: MAX_OUTPUT, timeout: 15_000 })).stdout;
const gitLine = (text: string) => text.replace(/\n$/, '');

export function gitChangesError(error: unknown): string {
  const failure = error && typeof error === 'object' ? error as { code?: unknown; stderr?: unknown } : {};
  const stderr = String(failure.stderr ?? '');
  if (/not a git repository/i.test(stderr)) return 'This project is not tracked by git.';
  if (failure.code === 'ENOENT') return 'Git or the selected worktree is unavailable on this computer.';
  return 'Changes unavailable: ' + (stderr.trim().split('\n')[0] || (error instanceof Error ? error.message : String(error)));
}

function statusEntries(output: string): { path: string; oldPath?: string; staged: boolean; unstaged: boolean; untracked: boolean }[] {
  const fields = output.split('\0');
  const entries: ReturnType<typeof statusEntries> = [];
  for (let index = 0; index < fields.length; index++) {
    const field = fields[index];
    if (field.length < 4) continue;
    const code = field.slice(0, 2);
    const oldPath = /[RC]/.test(code) ? fields[++index] : undefined;
    entries.push({ path: field.slice(3), ...(oldPath ? { oldPath } : {}), staged: code !== '??' && code[0] !== ' ', unstaged: code !== '??' && code[1] !== ' ', untracked: code === '??' });
  }
  return entries;
}

function within(root: string, path: string) {
  const part = relative(root, path);
  return part !== '..' && !part.startsWith('..' + sep) && !isAbsolute(part);
}

async function newFilePatch(root: string, path: string, revealed: boolean): Promise<{ patch: string; secret?: boolean }> {
  const quotePath = (value: string) => '"' + value.replace(/["\\\x00-\x1f\x7f]/g, char => char === '"' || char === '\\' ? '\\' + char : '\\' + char.charCodeAt(0).toString(8).padStart(3, '0')) + '"';
  const a = quotePath('a/' + path), b = quotePath('b/' + path);
  const patchHeader = (mode: string) => `diff --git ${a} ${b}\nnew file mode ${mode}\n`;
  const contentsHeader = `--- /dev/null\n+++ ${b}\n`;
  let header = patchHeader('100644') + contentsHeader;
  if (GENERATED.test(path)) return { patch: header + 'Preview omitted for generated files.\n' };
  const absolute = resolve(root, path);
  if (!within(root, absolute)) throw new Error('Untracked file is outside the selected worktree.');
  // Never follow a symlink to a file or directory outside the selected checkout.
  const stat = await lstat(absolute);
  if (stat.isSymbolicLink() || !stat.isFile()) return { patch: header + 'Preview omitted for a symlink or non-regular file.\n' };
  const mode = stat.mode & 0o111 ? '100755' : '100644';
  header = patchHeader(mode) + contentsHeader;
  const canonical = await realpath(absolute);
  if (!within(root, canonical)) return { patch: header + 'Preview omitted for a file outside the selected worktree.\n' };
  if (stat.size > MAX_NEW_FILE) return { patch: header + 'Preview omitted: new file exceeds 256 KiB.\n' };
  const handle = await open(canonical, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = await handle.stat();
    if (opened.dev !== stat.dev || opened.ino !== stat.ino || !opened.isFile()) return { patch: header + 'Preview omitted: file changed while loading.\n' };
    // A bounded read also protects against files growing after the initial stat.
    const bytes = Buffer.alloc(MAX_NEW_FILE + 1);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (bytesRead > MAX_NEW_FILE) return { patch: header + 'Preview omitted: new file exceeds 256 KiB.\n' };
    const content = bytes.subarray(0, bytesRead);
    const binary = patchHeader(mode) + `Binary files /dev/null and ${b} differ\n`;
    if (content.includes(0)) return { patch: binary };
    if (!content.length) return { patch: header };
    let text: string;
    try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(content); }
    catch { return { patch: binary }; }
    if (!revealed && looksLikeSecret(text)) return { patch: header + CONFIRM_NOTICE + '\n', secret: true };
    const lines = text.split('\n');
    if (text.endsWith('\n')) lines.pop();
    return { patch: header + `@@ -0,0 +1,${lines.length} @@\n` + lines.map(line => '+' + line).join('\n') + '\n' + (text.endsWith('\n') ? '' : '\\ No newline at end of file\n') };
  } finally {
    await handle.close();
  }
}

function noticeFor(level: Sensitivity) {
  if (level === 'blocked') return BLOCKED_NOTICE;
  return CONFIRM_NOTICE;
}

/** Only Git-registered worktrees of the session repository may be selected. */
export async function readGitChanges(cwd: string, staged: boolean, requestedWorktree?: string, touchedPaths?: readonly string[], revealedPath?: string): Promise<GitChanges> {
  if (requestedWorktree && !isAbsolute(requestedWorktree)) throw new Error('Select a registered worktree by its full path.');
  const scope = touchedPaths === undefined ? undefined : new Set(await Promise.all(touchedPaths.map(async path => {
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
  })));
  const sessionRoot = await realpath(gitLine(await git(cwd, ['rev-parse', '--show-toplevel'])));
  const commonDir = await realpath(resolve(sessionRoot, gitLine(await git(sessionRoot, ['rev-parse', '--git-common-dir']))));
  const listing = await git(sessionRoot, ['worktree', 'list', '--porcelain', '-z']);
  const records: { path: string; branch: string }[] = [];
  for (const block of listing.split('\0\0')) {
    const fields = block.split('\0');
    const path = fields.find(field => field.startsWith('worktree '))?.slice(9);
    if (path) records.push({ path, branch: fields.find(field => field.startsWith('branch '))?.slice(7).replace(/^refs\/heads\//, '') ?? 'Detached HEAD' });
  }
  if (records.length > MAX_WORKTREES) throw new Error('This repository has more than 64 worktrees; narrow the workspace before loading Changes.');
  const selected = requestedWorktree ? await realpath(requestedWorktree) : sessionRoot;
  let selectedEntries: ReturnType<typeof statusEntries> | undefined;
  let selectedTree: GitWorktree | undefined;
  const worktrees: GitWorktree[] = [];
  for (const record of records) {
    let path = record.path;
    try {
      path = await realpath(path);
      const treeCommonDir = await realpath(resolve(path, gitLine(await git(path, ['rev-parse', '--git-common-dir']))));
      if (treeCommonDir !== commonDir) throw new Error('The worktree no longer belongs to this session repository.');
      const entries = statusEntries(await git(path, ['status', '--porcelain=v1', '-z', '--renames', '--untracked-files=all', '--ignore-submodules=none']))
        .filter(entry => !scope || scope.has(resolve(path, entry.path)) || Boolean(entry.oldPath && scope.has(resolve(path, entry.oldPath))));
      const tree: GitWorktree = { path, branch: record.branch, changedFiles: entries.length, stagedFiles: entries.filter(item => item.staged).length, unstagedFiles: entries.filter(item => item.unstaged || item.untracked).length };
      worktrees.push(tree);
      if (path === selected) { selectedTree = tree; selectedEntries = entries; }
    } catch (error) {
      worktrees.push({ path, branch: record.branch, changedFiles: null, stagedFiles: null, unstagedFiles: null, error: gitChangesError(error) });
      if (path === selected) throw error;
    }
  }
  if (!selectedTree || !selectedEntries) throw new Error('The selected directory is not a registered worktree of this session repository.');
  const warnings: string[] = scope ? ['Only recorded session edits and applied Pi Jar subagent files are shown. Shell-only edits or delegates without an applied-file report may be missing; shared files can include other changes.'] : [];
  let diff = '';
  const spellings = (entry: { path: string; oldPath?: string }) => entry.oldPath ? [entry.path, entry.oldPath] : [entry.path];
  const shownEntries = selectedEntries.filter(item => staged ? item.staged : item.unstaged || item.untracked);
  const omitted = new Map<string, Sensitivity>();
  for (const entry of shownEntries) {
    const levels = spellings(entry).map(pathSensitivity);
    if (levels.includes('blocked')) omitted.set(entry.path, 'blocked');
    else if (levels.includes('confirm') && entry.path !== revealedPath) omitted.set(entry.path, 'confirm');
  }
  const withheld = selectedEntries.filter(entry => omitted.has(entry.path)).flatMap(spellings);
  const paths = [...new Set(selectedEntries.filter(entry => !omitted.has(entry.path)).flatMap(spellings))];
  const pathspecs = () => {
    if (scope) return ['--', ...paths.map(path => ':(literal)' + path)];
    if (!withheld.length) return [];
    return ['--', ':(top)', ...withheld.map(path => ':(exclude,top,literal)' + path)];
  };
  try {
    if (!scope || paths.length) diff = await git(selected, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-relative', '--src-prefix=a/', '--dst-prefix=b/', '--find-renames', '--ignore-submodules=none', '--submodule=short', '--output-indicator-new=+', '--output-indicator-old=-', '--output-indicator-context= ', ...(staged ? ['--cached'] : []), ...pathspecs()]);
  } catch (error) {
    if (!(error instanceof Error) || (error as NodeJS.ErrnoException).code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw error;
    warnings.push('Patch output exceeds 4 MiB. The changed-file list is still complete; previews are unavailable for tracked files.');
  }
  const scanned = redactSecretHunks(diff, shownEntries.map(entry => entry.path), revealedPath);
  diff = scanned.diff;
  for (const path of scanned.redacted) omitted.set(path, 'confirm');
  for (const entry of shownEntries) {
    const level = omitted.get(entry.path);
    if (level === 'blocked' && !entry.untracked) diff += omittedPatch(entry.path, BLOCKED_NOTICE);
    if (level === 'confirm' && !entry.untracked && !scanned.redacted.includes(entry.path)) diff += omittedPatch(entry.path, CONFIRM_NOTICE);
  }
  let outputBytes = Buffer.byteLength(diff);
  if (!staged) {
    const untracked = selectedEntries.filter(item => item.untracked);
    for (const entry of untracked.slice(0, MAX_NEW_PREVIEWS)) {
      let patch: string;
      const level = omitted.get(entry.path);
      try {
        if (level) patch = omittedPatch(entry.path, noticeFor(level));
        else {
          const preview = await newFilePatch(selected, entry.path, entry.path === revealedPath);
          patch = preview.patch;
          if (preview.secret) omitted.set(entry.path, 'confirm');
        }
      } catch (error) { warnings.push(`${entry.path}: ${gitChangesError(error)}`); continue; }
      const patchBytes = Buffer.byteLength(patch);
      if (outputBytes + patchBytes > MAX_OUTPUT) { warnings.push('New-file previews limited to 4 MiB.'); break; }
      diff += patch;
      outputBytes += patchBytes;
    }
    if (untracked.length > MAX_NEW_PREVIEWS) warnings.push(`Showing previews for the first ${MAX_NEW_PREVIEWS} of ${untracked.length} new files.`);
  }
  const files = shownEntries.map(({ path, untracked }) => {
    const level = omitted.get(path);
    if (level) return { path, untracked, omitted: level };
    return { path, untracked };
  });
  return { diff, files, worktree: selected, branch: selectedTree.branch, worktrees, warnings, ...(scope ? { scope: 'session' as const } : {}) };
}
