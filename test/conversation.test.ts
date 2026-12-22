import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ActivityEntry } from '../ui/src/lib/activity.ts';
import { groupActivity } from '../ui/src/lib/session-activity.ts';
import { atBottom, delivery, editedPaths, needsAttention, thoughtLabel, toolSummary } from '../ui/src/lib/chat/conversation.ts';
import { backgroundItems, isActive, leafTasks, outputPreview, workState } from '../ui/src/lib/chat/work.ts';

const entry: ActivityEntry = { id: 1, at: 1000, kind: 'tool', title: 'edit', status: 'ok', body: '{"path":"a.ts","oldText":"a","newText":"b"}\n→ saved' };

for (const [position, expected] of [[-5, false], [975, false], [997, false], [998.5, true], [1000, true], [1003, true]] as const) {
  test(`follow at scrollTop ${position}`, () => {
    assert.equal(atBottom({ scrollTop: position, scrollHeight: 1300, clientHeight: 300 }), expected);
  });
}

for (const [mode, active, steer, expected] of [
  ['auto', false, true, 'followUp'], ['auto', true, false, 'followUp'], ['auto', true, true, 'steer'], ['plan', true, true, 'plan']
] as const) {
  test(`${mode} active=${active} steer=${steer} uses ${expected}`, () => {
    assert.equal(delivery(mode, active, steer).as, expected);
  });
}

test('history counts distinct captured successful edit paths, not attempts or Git state', () => {
  assert.equal(editedPaths([entry, entry, { ...entry, input: { path: 'b' }, status: 'error' }, { ...entry, input: { path: 'c' }, title: 'read' }, { ...entry, title: 'write', input: { file_path: 'd' } }]), 2);
  const summary = toolSummary(entry);
  assert.deepEqual(summary.replacements, [{ before: 'a', after: 'b' }]);
  assert.equal(summary.result, 'saved');
  assert.equal(toolSummary({ ...entry, toolCallId: 'partial', body: '{"path":' }).snippet, 'unknown path');
  assert.equal(thoughtLabel(entry, { ...entry, at: 73000 }), 'Thought for 1m 12s');
});

for (const status of ['running', 'error'] as const) {
  test(`a ${status} nested call stays exposed after 120 routine tools`, () => {
    const routine = Array.from({ length: 120 }, (_, id) => ({ ...entry, id, title: 'read' }));
    const groups = groupActivity([...routine,
      { ...entry, id: 121, title: 'script', toolCallId: 'outer' },
      { ...entry, id: 122, title: 'script', toolCallId: 'inner', parentToolCallId: 'outer' },
      { ...entry, id: 123, title: 'bash', status, parentToolCallId: 'inner' }
    ]);
    assert.deepEqual(groups.map(group => [group.routine, group.rows.length]), [[true, 120], [false, 1]]);
    assert.ok(needsAttention(groups[1].rows[0]));
  });
}

test('work summaries preserve shell and agent identities and count only task leaves', () => {
  const item = { id: 'same', name: 'work' };
  const work = backgroundItems({ shells: [item], agents: [{ ...item, state: 'stopped' }] });
  assert.deepEqual(work.filter(isActive).map(workState), ['running']);
  assert.equal(outputPreview('stdout:\n\n first result\nnext'), 'first result');
  assert.deepEqual(leafTasks([{ id: 'a', title: 'parent', status: 'pending' }, { id: 'b', parentId: 'a', title: 'child', status: 'completed' }]).map(task => task.id), ['b']);
});
