import type { ActivityEntry } from './activity.ts';
import { isShellTool } from './shell-activity.ts';

export function isFileChange(entry: ActivityEntry): boolean {
  return entry.kind === 'tool' && /^(edit|write)$/i.test(entry.title);
}

export type ActivityRow = { entry: ActivityEntry; index: number; children: ActivityRow[] };
export type ActivityGroup = { id: ActivityEntry['id']; routine: boolean; rows: ActivityRow[] };

/** Turn boundaries that the status dot and the replies already show. */
const TURN_MARKERS = new Set(['Pi started working', 'Pi run ended', 'Pi finished and is waiting']);

/** Results of something a person did, so they are never folded away. */
const MILESTONES = new Set(['Pi stopped and is waiting', 'Session reloaded']);

function isRoutine(row: ActivityRow): boolean {
  const { entry, children } = row;
  if (entry.kind === 'lifecycle' && MILESTONES.has(entry.title)) return false;
  if (entry.kind === 'lifecycle' || entry.kind === 'thinking') return true;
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

/** `live`: Pi is working, so a thought at the end of the feed is still being written. */
export function groupActivity(feed: readonly ActivityEntry[], live = false) {
  const groups: ActivityGroup[] = [];
  for (const row of nestRows(feed)) {
    if (row.entry.kind === 'lifecycle' && TURN_MARKERS.has(row.entry.title)) continue;
    const writing = live && row.entry.kind === 'thinking' && row.index === feed.length - 1;
    const routine = !writing && isRoutine(row);
    const previous = groups.at(-1);
    if (routine && previous?.routine) previous.rows.push(row);
    else groups.push({ id: row.entry.id, routine, rows: [row] });
  }
  return groups;
}

/** Every picture tools returned in these rows, oldest first, including calls a script made. */
export function groupImages(rows: readonly ActivityRow[]): { id: string; name: string }[] {
  return rows.flatMap(row => [...(row.entry.images ?? []), ...groupImages(row.children)]);
}

function counted(count: number, one: string, many: string) {
  if (count === 1) return one;
  return many.replace('#', String(count));
}

/** What a collapsed group did, such as "Thought, read 3 files, ran a command". */
export function activityLabel(rows: readonly ActivityRow[]) {
  let thoughts = 0, reads = 0, searches = 0, commands = 0, others = 0;
  for (const { entry } of rows) {
    if (entry.kind === 'thinking') thoughts++;
    if (entry.kind !== 'tool') continue;
    if (isShellTool(entry.title)) commands++;
    else if (/^read$/i.test(entry.title)) reads++;
    else if (/^(grep|find|ls|glob)$/i.test(entry.title)) searches++;
    else others++;
  }
  const parts: string[] = [];
  if (thoughts) parts.push('thought');
  if (reads) parts.push(counted(reads, 'read a file', 'read # files'));
  if (searches) parts.push('searched');
  if (commands) parts.push(counted(commands, 'ran a command', 'ran # commands'));
  if (others) parts.push(counted(others, 'used a tool', 'used # tools'));
  if (!parts.length) return rows.at(-1)?.entry.title ?? '';
  const label = parts.join(', ');
  return label[0].toUpperCase() + label.slice(1);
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
