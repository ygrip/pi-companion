import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { VERSION } from '@earendil-works/pi-coding-agent';

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/** Pi 1.11 stopped rewriting a leading @ and Unicode spaces in tool paths. */
export function keepsLiteralPaths(version: string) {
  const [major, minor] = version.split('.').map(Number);
  return major > 1 || (major === 1 && minor >= 11);
}

/** Mirror Pi's own built-in write/edit spellings; external tools may use different paths. */
function nativeFilePath(path: string, literal: boolean) {
  let value = path;
  if (!literal) value = value.replace(UNICODE_SPACES, ' ').replace(/^@/, '');
  if (process.platform === 'win32' && !value.includes('\\')) {
    const drive = value.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i);
    if (drive) value = drive[1].toUpperCase() + ':\\' + (drive[2] ?? '').replaceAll('/', '\\');
  }
  if (value === '~') return homedir();
  if (value.startsWith('~/') || (process.platform === 'win32' && value.startsWith('~\\'))) return resolve(homedir(), value.slice(2));
  if (value.startsWith('file://')) return fileURLToPath(value);
  return value;
}

/** Spellings Pi's edit fallback treats as the same name. */
function sameName(path: string) {
  return path.replace(UNICODE_SPACES, ' ').replace(/\u2019/g, "'").normalize('NFC');
}

/**
 * Pi 1.11's edit can open a different spelling than it was given and names the one it
 * edited in the patch header. Accept it only as a spelling of the requested path.
 */
function editedSpelling(requested: unknown, details: unknown) {
  const patch = object(details).patch;
  if (typeof requested !== 'string' || typeof patch !== 'string') return requested;
  const edited = patch.match(/^\+\+\+ ([^\t\r\n]+)/m)?.[1];
  if (edited && sameName(edited) === sameName(requested)) return edited;
  return requested;
}

/** File-operation records establish touched files, not ownership of every hunk in a shared file. */
export function sessionChangedPaths(entries: readonly unknown[], cwd: string, literal = keepsLiteralPaths(VERSION ?? '')): string[] {
  const calls = new Map<string, { name: string; args: Record<string, unknown> }>();
  const paths = new Set<string>();
  const add = (path: unknown, native = false) => {
    if (typeof path !== 'string' || !path.trim() || path.includes('\0')) return;
    try {
      const file = native ? nativeFilePath(path, literal) : path;
      if (file && !file.includes('\0')) paths.add(resolve(cwd, file));
    } catch { /* Invalid file URLs are not file-operation evidence. */ }
  };
  for (const raw of entries) {
    const entry = object(raw);
    if (entry.type !== 'message' && entry.type !== 'custom_message') continue;
    const message = entry.type === 'custom_message' ? entry : object(entry.message);
    if (message.customType === 'pi-jar.subagent') {
      const events = object(message.details).events;
      if (Array.isArray(events)) for (const rawEvent of events) {
        const event = object(rawEvent);
        const applied = object(event.report).applied;
        if (event.action === 'stop' && Array.isArray(applied)) for (const path of applied) add(path);
      }
    }
    if (entry.type !== 'message') continue;
    if (message.role === 'assistant' && Array.isArray(message.content)) {
      for (const rawPart of message.content) {
        const part = object(rawPart);
        if (part.type === 'toolCall' && typeof part.id === 'string' && typeof part.name === 'string') {
          calls.set(part.id, { name: part.name, args: object(part.arguments) });
        }
      }
    }
    if (message.role !== 'toolResult' || typeof message.toolCallId !== 'string') continue;
    const call = calls.get(message.toolCallId);
    if (!call) continue;
    const { args } = call;
    if (/(?:^|[._])jar_subagent$/.test(call.name) && args.action === 'stop') {
      const applied = object(message.details).applied;
      if (Array.isArray(applied)) for (const path of applied) add(path);
      continue;
    }
    if (message.isError === true) continue;
    if (/(?:^|[._])multi_file_edit$/.test(call.name) && Array.isArray(args.edits)) {
      for (const rawEdit of args.edits) add(object(rawEdit).path ?? args.path);
    } else if (/(?:^|[._])(?:write|edit)$/.test(call.name)) {
      let path = args.path ?? args.file_path ?? args.filePath;
      if (literal && call.name === 'edit') path = editedSpelling(path, message.details);
      add(path, call.name === 'write' || call.name === 'edit');
    } else if (/(?:^|[._])apply_patch$/.test(call.name)) {
      const patch = args.patch ?? args.input;
      if (typeof patch === 'string') {
        for (const match of patch.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)\r?$/gm)) add(match[1].replace(/\r$/, ''));
      }
    }
  }
  return [...paths];
}
