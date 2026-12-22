/** Patch text helpers for the Changes view, including what is left out of a preview. */
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { looksLikeSecret, type Sensitivity } from './sensitive.ts';

export const BLOCKED_NOTICE = 'Preview omitted: this file may hold credentials.';
export const CONFIRM_NOTICE = 'Preview omitted: this file or change looks like it contains a secret.';
const MAX_NEW_FILE = 256 * 1024;
const GENERATED = /(?:^|\/)(?:node_modules|\.git|\.svelte-kit|\.next|target|dist|build)(?:\/|$)/;

export function noticeFor(level: Sensitivity) {
  if (level === 'blocked') return BLOCKED_NOTICE;
  return CONFIRM_NOTICE;
}

const NAMED_ESCAPES: Record<number, string> = { 7: '\\a', 8: '\\b', 9: '\\t', 10: '\\n', 11: '\\v', 12: '\\f', 13: '\\r', 34: '\\"', 92: '\\\\' };

/** Spell a path the way Git does with core.quotePath enabled. */
export function gitQuote(path: string) {
  let quoted = '';
  let needsQuotes = false;
  for (const byte of Buffer.from(path)) {
    const escape = NAMED_ESCAPES[byte];
    if (escape) { quoted += escape; needsQuotes = true; }
    else if (byte < 0x20 || byte >= 0x7f) { quoted += '\\' + byte.toString(8).padStart(3, '0'); needsQuotes = true; }
    else quoted += String.fromCharCode(byte);
  }
  if (needsQuotes) return `"${quoted}"`;
  return quoted;
}

/** A patch entry that names the file without carrying any of its content. */
export function omittedPatch(path: string, notice: string) {
  const a = gitQuote('a/' + path);
  const b = gitQuote('b/' + path);
  return `diff --git ${a} ${b}\n--- ${a}\n+++ ${b}\n${notice}\n`;
}

function hunkContainsSecret(section: string) {
  const firstHunk = section.indexOf('\n@@');
  if (firstHunk < 0) return false;
  return looksLikeSecret(section.slice(firstHunk));
}

function namesPath(section: string, path: string) {
  const header = section.slice(0, section.indexOf('\n'));
  return header.endsWith(' ' + gitQuote('b/' + path));
}

/**
 * Keep only the patch sections of listed files. A file that changed after the listing, such as a
 * credential file, was never checked against the preview policy.
 */
export function keepListedSections(diff: string, files: ReadonlyArray<{ path: string; oldPath?: string }>) {
  const headers = new Set(files.flatMap(sectionHeaders));
  const sections = diff.split(/^(?=diff --)/m);
  return sections.filter(section => !section.startsWith('diff --') || headers.has(section.split('\n', 1)[0])).join('');
}

function sectionHeaders({ path, oldPath }: { path: string; oldPath?: string }) {
  const header = (from: string, to: string) => `diff --git ${gitQuote('a/' + from)} ${gitQuote('b/' + to)}`;
  const headers = [header(path, path), `diff --cc ${gitQuote(path)}`];
  if (oldPath) headers.push(header(oldPath, path), header(oldPath, oldPath));
  return headers;
}

/**
 * Drop the hunks of files whose changes look like secrets. Returns the paths that were
 * redacted so the file list can offer to load them.
 */
export function redactSecretHunks(diff: string, paths: readonly string[], revealedPath?: string) {
  const redacted: string[] = [];
  const sections = diff.split(/^(?=diff --)/m).map(section => {
    if (!hunkContainsSecret(section)) return section;
    const path = paths.find(candidate => namesPath(section, candidate));
    if (path !== undefined && path === revealedPath) return section;
    if (path !== undefined) redacted.push(path);
    return section.slice(0, section.indexOf('\n@@') + 1) + CONFIRM_NOTICE + '\n';
  });
  return { diff: sections.join(''), redacted };
}

function within(root: string, path: string) {
  const part = relative(root, path);
  return part !== '..' && !part.startsWith('..' + sep) && !isAbsolute(part);
}

export async function newFilePatch(root: string, path: string, revealed: boolean): Promise<{ patch: string; secret?: boolean }> {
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

