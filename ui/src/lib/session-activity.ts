import type { ActivityEntry } from './activity.ts';

export function isFileChange(entry: ActivityEntry): boolean {
  return entry.kind === 'tool' && /^(edit|write)$/i.test(entry.title);
}

export type ActivityRow = { entry: ActivityEntry; index: number; children: ActivityRow[] };
export type ActivityGroup = { id: ActivityEntry['id']; routine: boolean; rows: ActivityRow[] };

function isRoutine(row: ActivityRow): boolean {
  const { entry, children } = row;
  if (entry.kind === 'lifecycle') return true;
  if (entry.kind !== 'tool' || entry.status !== 'ok' || isFileChange(entry)) return false;
  return children.every(isRoutine);
}

/** Put calls a script made under it. A child whose parent is gone stays at the top level. */
function nestRows(feed: readonly ActivityEntry[]) {
  const rows = feed.map((entry, index): ActivityRow => ({ entry, index, children: [] }));
  const byCall = new Map<string, ActivityRow>();
  for (const row of rows) {
    if (row.entry.kind === 'tool' && row.entry.toolCallId) byCall.set(row.entry.toolCallId, row);
  }
  return rows.filter(row => {
    const parent = byCall.get(row.entry.parentToolCallId ?? '');
    if (!parent || parent === row) return true;
    parent.children.push(row);
    return false;
  });
}

export function groupActivity(feed: readonly ActivityEntry[]) {
  const groups: ActivityGroup[] = [];
  for (const row of nestRows(feed)) {
    const routine = isRoutine(row);
    const previous = groups.at(-1);
    if (routine && previous?.routine) previous.rows.push(row);
    else groups.push({ id: row.entry.id, routine, rows: [row] });
  }
  return groups;
}

export function durationLabel(milliseconds: number | undefined) {
  if (milliseconds === undefined) return '';
  if (milliseconds < 1000) return `${Math.round(milliseconds)} ms`;
  return `${(milliseconds / 1000).toFixed(1)} s`;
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
