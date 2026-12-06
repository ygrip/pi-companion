import assert from 'node:assert/strict';
import test from 'node:test';
import type { ActivityEntry } from '../ui/src/lib/activity.ts';
import { fileReplacements, groupActivity } from '../ui/src/lib/session-activity.ts';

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
