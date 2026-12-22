/** Patch text helpers for the Changes view, including what is left out of a preview. */
import { looksLikeSecret } from './sensitive.ts';

export const BLOCKED_NOTICE = 'Preview omitted: this file may hold credentials.';
export const CONFIRM_NOTICE = 'Preview omitted: this file or change looks like it contains a secret.';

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
