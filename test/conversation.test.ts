import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { ActivityEntry } from '../ui/src/lib/activity.ts';
import { groupActivity } from '../ui/src/lib/session-activity.ts';
import { atBottom, delivery, editedPaths, fileChangeDetail, needsAttention, thoughtLabel, toolSummary, userTag } from '../ui/src/lib/chat/conversation.ts';
import { backgroundItems, isActive, leafTasks, workStatus } from '../ui/src/lib/chat/work.ts';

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

for (const [title, tag] of [['You', ''], ['You · steer', 'Steer'], ['You · answer', 'Answer']] as const) {
  test(`a message titled "${title}" is tagged "${tag}"`, () => assert.equal(userTag(title), tag));
}

test('work summaries preserve shell and agent identities and count only task leaves', () => {
  const item = { id: 'same', name: 'work' };
  const work = backgroundItems({ shells: [item], agents: [{ ...item, state: 'stopped' }] });
  assert.deepEqual(work.filter(isActive).map(item => workStatus(item).label), ['Running']);
  assert.deepEqual(leafTasks([{ id: 'a', title: 'parent', status: 'pending' }, { id: 'b', parentId: 'a', title: 'child', status: 'completed' }]).map(task => task.id), ['b']);
});

test('file change details snapshot edit and write entries independently of the feed', () => {
  const editDetail = fileChangeDetail(entry);
  assert.equal(editDetail.title, 'Edited file');
  assert.equal(editDetail.snippet, 'a.ts');
  assert.equal(editDetail.result, 'saved');
  assert.equal(editDetail.isWrite, false);
  assert.equal(editDetail.patches.length, 1);

  const writeDetail = fileChangeDetail({ ...entry, title: 'write', body: '{"path":"b.ts","content":"hello"}\n→ created' });
  assert.equal(writeDetail.title, 'Wrote file');
  assert.equal(writeDetail.snippet, 'b.ts');
  assert.equal(writeDetail.isWrite, true);
  assert.equal(writeDetail.result, 'created');
});

test('session UI preserves pending messages, overlay indicators, detached file-change dialog, scroll/reconnect/offline behavior and compact model access', () => {
  const read = (path: string) => readFileSync(new URL(`../ui/src/lib/${path}`, import.meta.url), 'utf8');
  const composer = read('chat/Composer.svelte');
  const pending = read('PendingMessages.svelte');
  const conversation = read('chat/Conversation.svelte');
  const tool = read('chat/Tool.svelte');
  const dialog = read('chat/FileChangeDialog.svelte');
  const viewport = read('chat/viewport.svelte.ts');
  const workspace = read('chat/workspace.svelte.ts');
  const header = read('chat/SessionHeader.svelte');

  const endedBranch = composer.slice(composer.indexOf('{#if chat.ended}'), composer.indexOf('{:else if !chat.readOnly}'));
  assert.match(endedBranch, /<PendingMessages items=\{chat\.pending\} ondismiss=/);
  assert.doesNotMatch(endedBranch, /onedit=/);
  assert.match(pending, /\{#if onedit\}<button .*?>Edit again<\/button>\{\/if\}/);

  assert.match(conversation, /<aside id="inspector"[^]*?\{#if covered\}[^]*?Pi is reconnecting[^]*?\{@render askButton\(\)\}/);
  assert.match(conversation, /<FileChangeDialog detail=\{chat\.fileChange\}/);
  assert.doesNotMatch(tool, /<dialog/);
  assert.match(dialog, /dialog\.showModal\(\)/);

  assert.match(viewport, /follow = \(\) => \{\s*this\.following = true;\s*this\.pin\(\);\s*\};/);
  assert.match(workspace, /this\.onSend\?\.\(\);/);
  assert.match(workspace, /reconnected && untrack\(\(\) => Boolean\(this\.historyError\)\)/);
  assert.match(workspace, /if \(!this\.canSend\) return;\s*if \(companion\.connection !== 'online'\) \{\s*toasts\.show\('Not connected\. Your draft is still here\.', 'error'\);/);
  assert.match(workspace, /if \(!hasOutboxCapacity\(companion\.outbox\)\) \{\s*toasts\.show\(OUTBOX_FULL, 'error'\);\s*return;\s*\}/);

  assert.match(composer, /\{#if chat\.active\}[^]*?onclick=\{\(\) => chat\.stop\(\)\}/);
  assert.match(header, /openPanel\('changes'\)[^]*?openPanel\('files'\)[^]*?onclick=\{compact\}[^]*?onclick=\{reload\}/);
  assert.match(header, /class="actions"[^]*?onclick=\{openModel\}[^]*?Change model/);
});
