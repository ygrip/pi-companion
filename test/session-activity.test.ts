import assert from 'node:assert/strict';
import test from 'node:test';
import type { ActivityEntry } from '../ui/src/lib/activity.ts';
import { durationLabel, fileReplacements, groupActivity } from '../ui/src/lib/session-activity.ts';
import { replayActivity } from '../ui/src/lib/activity.ts';
import { ToolProgress } from '../src/tool-progress.ts';

function entry(id: number, kind: ActivityEntry['kind'], title: string, status?: ActivityEntry['status']): ActivityEntry {
  return { id, kind, title, status, body: '', at: id };
}

test('only routine activity is grouped; file changes, failures, running tools and replies stay visible', () => {
  const feed = [
    entry(1, 'tool', 'read', 'ok'), entry(2, 'lifecycle', 'Started'),
    entry(3, 'tool', 'write', 'ok'), entry(4, 'tool', 'bash', 'error'),
    entry(5, 'tool', 'read', 'running'), entry(6, 'tool', 'edit', 'ok'),
    entry(7, 'assistant', 'Pi'), entry(8, 'tool', 'grep', 'ok')
  ];
  assert.deepEqual(groupActivity(feed).map(group => [group.routine, group.rows.map(row => row.entry.id)]), [
    [true, [1, 2]], [false, [3]], [false, [4]], [false, [5]], [false, [6]], [false, [7]], [true, [8]]
  ]);
});

test('file previews support batch edits, deleted text, and new files', () => {
  for (const [input, expected] of [
    [{ edits: [{ oldText: 'a', newText: 'b' }, { oldText: 'delete', newText: '' }] }, [{ before: 'a', after: 'b' }, { before: 'delete', after: '' }]],
    [{ path: 'new.txt', content: 'hello' }, [{ before: undefined, after: 'hello' }]],
    [{ path: 'read.txt' }, []]
  ] as const) {
    assert.deepEqual(fileReplacements(input), expected);
  }
});

const event = (name: string, payload: Record<string, unknown>) => ({ type: 'event', event: name, payload });

test('script calls are grouped under their parent, in any arrival order, with progress replaced', () => {
  const feed = replayActivity([
    event('tool.start', { toolCallId: 'script', toolName: 'codemode' }),
    event('tool.end', { toolCallId: 'child-2', toolName: 'read', parentToolCallId: 'script', durationMs: 40, isError: true, result: 'missing' }),
    event('tool.start', { toolCallId: 'child-1', toolName: 'bash', parentToolCallId: 'script' }),
    event('tool.start', { toolCallId: 'child-2', toolName: 'read', parentToolCallId: 'script' }),
    event('tool.progress', { toolCallId: 'child-1', text: 'one' }),
    event('tool.progress', { toolCallId: 'child-1', text: 'two' }),
    event('tool.end', { toolCallId: 'script', toolName: 'codemode', result: 'done', durationMs: 1500 })
  ]);
  const groups = groupActivity(feed);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].routine, false, 'a failed child keeps the script visible');
  const [row] = groups[0].rows;
  assert.deepEqual(row.children.map(child => [child.entry.toolCallId, child.entry.status, child.entry.progress]), [
    ['child-2', 'error', undefined], ['child-1', 'running', 'two']
  ]);
  assert.equal(durationLabel(row.entry.durationMs), '1.5 s');
});

test('older events and orphaned children stay usable as a flat list', () => {
  const feed = replayActivity([
    event('tool.start', { toolCallId: 'a', toolName: 'read' }),
    event('tool.end', { toolCallId: 'b', toolName: 'read', parentToolCallId: 'evicted', result: 'ok' })
  ]);
  assert.deepEqual(groupActivity(feed).flatMap(group => group.rows.map(row => row.entry.toolCallId)), ['a', 'b']);
});

test('partial output is throttled, bounded and hides secrets', () => {
  let now = 0;
  const progress = new ToolProgress(() => now);
  const partial = (text: string) => ({ content: [{ type: 'text', text }] });
  assert.equal(progress.next('a', partial('first')), 'first');
  assert.equal(progress.next('a', partial('second')), undefined);
  now = 1000;
  assert.equal(progress.next('a', partial('x'.repeat(2000)))?.length, 601);
  now = 2000;
  assert.match(progress.next('a', partial('ghp_' + 'a'.repeat(36)))!, /hidden/);
});
