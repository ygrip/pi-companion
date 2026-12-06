import type { ActivityEntry } from './activity.ts';

export function isFileChange(entry: ActivityEntry): boolean {
  return entry.kind === 'tool' && /^(edit|write)$/i.test(entry.title);
}

function isRoutine(entry: ActivityEntry): boolean {
  if (entry.kind === 'lifecycle') return true;
  return entry.kind === 'tool' && entry.status === 'ok' && !isFileChange(entry);
}

export function groupActivity(feed: readonly ActivityEntry[]) {
  const groups: { id: ActivityEntry['id']; routine: boolean; rows: { entry: ActivityEntry; index: number }[] }[] = [];
  for (const [index, entry] of feed.entries()) {
    const routine = isRoutine(entry);
    const previous = groups.at(-1);
    if (routine && previous?.routine) previous.rows.push({ entry, index });
    else groups.push({ id: entry.id, routine, rows: [{ entry, index }] });
  }
  return groups;
}

export function fileReplacements(input: Record<string, unknown>) {
  const edits = Array.isArray(input.edits) ? input.edits : [input];
  return edits.flatMap(edit => {
    if (!edit || typeof edit !== 'object') return [];
    const before = edit.oldText ?? edit.old_text ?? edit.old_string ?? edit.old;
    const after = edit.newText ?? edit.new_text ?? edit.new_string ?? edit.new ?? edit.content;
    if (typeof before !== 'string' && typeof after !== 'string') return [];
    return [{ before: typeof before === 'string' ? before : undefined, after: typeof after === 'string' ? after : undefined }];
  });
}
