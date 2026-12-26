import assert from 'node:assert/strict';
import { test } from 'node:test';
import { toolImages } from '../src/tool-images.ts';
import { reduceBridgeMessage, type ActivityEntry } from '../ui/src/lib/activity.ts';
import { filePreviewKind, MAX_IMAGE_BYTES, MAX_PREVIEW_BYTES } from '../ui/src/lib/artifact-preview.ts';
import { attachmentPrompt, splitAttachments } from '../ui/src/lib/attachments.ts';
import { agentReport, backgroundItems, workPreview, workStatus } from '../ui/src/lib/chat/work.ts';
import { imageHtml } from '../ui/src/lib/markdown.ts';
import { groupActivity, groupImages } from '../ui/src/lib/session-activity.ts';
import { lastLines, plainTerminal, terminalSegments } from '../ui/src/lib/terminal-output.ts';

const ESC = '\u001b';
const shell = (item: object) => backgroundItems({ shells: [{ id: 's1', name: 'tests', ...item }], agents: [] })[0];
const agent = (item: object) => backgroundItems({ shells: [], agents: [{ id: 'a1', name: 'worker', ...item }] })[0];

test('terminal output keeps colours as styles and never shows escape codes', () => {
  assert.deepEqual(terminalSegments(`${ESC}[1;31mFAIL${ESC}[0m src/a.ts\n${ESC}[38;2;1;2;3mrgb${ESC}[39m ${ESC}[38;5;196mcube${ESC}[m`), [
    { text: 'FAIL', className: 'c1 bold' }, { text: ' src/a.ts\n', className: '' },
    { text: 'rgb', className: '', color: 'rgb(1 2 3)' }, { text: ' ', className: '' }, { text: 'cube', className: '', color: 'rgb(255 0 0)' }
  ]);
  assert.equal(plainTerminal(`${ESC}]0;title\u0007${ESC}[2K${ESC}[1Aok${ESC}]8;;https://x.dev${ESC}\\link${ESC}]8;;${ESC}\\`), 'oklink');
  assert.equal(terminalSegments('plain\n'.repeat(5000)).length, 1, 'uncoloured output is one text node');
});

test('a progress bar shows its last state and Windows line ends stay lines', () => {
  assert.equal(plainTerminal('10%\r50%\r100%\ndone\r\nnext'), '100%\ndone\nnext');
  assert.equal(plainTerminal('working\r'), 'working');
});

test('an unfinished or hostile sequence is dropped, not rendered as markup', () => {
  assert.equal(plainTerminal(`a${ESC}[38;5`), 'a[38;5');
  assert.deepEqual(terminalSegments(`${ESC}[38;2;999;0;0m<img src=x>`), [{ text: '<img src=x>', className: '' }]);
});

test('long output starts at its end', () => {
  assert.deepEqual(lastLines('1\n2\n3\n4\n', 2), { text: '3\n4', hidden: 2, total: 4 });
});

test('background status is one plain word, with the exit code when a shell failed', () => {
  assert.deepEqual(workStatus(shell({ state: 'running' })), { label: 'Running', tone: 'active' });
  assert.deepEqual(workStatus(shell({ state: 'exited', exitCode: 0 })), { label: 'Finished', tone: 'ok' });
  assert.deepEqual(workStatus(shell({ state: 'exited', exitCode: 137 })), { label: 'Failed · exit 137', tone: 'failed' });
  assert.deepEqual(workStatus(shell({ state: 'killed' })), { label: 'Stopped', tone: 'quiet' });
  assert.deepEqual(workStatus(agent({ state: 'idle' })), { label: 'Done', tone: 'ok' });
  assert.deepEqual(workStatus(agent({})), { label: 'Working', tone: 'active' });
});

test('previews show a shell\'s newest line and what an agent does or concluded', () => {
  assert.equal(workPreview(shell({ output: `stdout:\nstarting\n${ESC}[32mlistening on 3000${ESC}[0m\nstderr:\n` })), 'listening on 3000');
  assert.equal(workPreview(agent({ state: 'working', activity: 'Reading auth.ts', output: 'Old report' })), 'Reading auth.ts');
  assert.equal(workPreview(agent({ state: 'idle', output: '## **Review passed**\n\nDetails' })), 'Review passed');
  assert.equal(workPreview(agent({})), undefined);
});

test('an agent report is separated from the facts Pi Jar adds around it', () => {
  const full = '## [0] worker (worker · gpt-6) — idle\n- took 3m 4s · 2 turns · 9 tool calls (read×6)\n- mode: worktree\n- files edited: a.ts, b.ts (+1 more)\n- tasks: 1/2 done\n  [x] First\n  [ ] Second\n\n# Result\n\nDone.';
  const report = agentReport(full);
  assert.equal(report.body, '# Result\n\nDone.');
  assert.deepEqual(report.files, ['a.ts', 'b.ts']);
  assert.deepEqual(report.facts, [
    { label: 'Run', value: 'took 3m 4s · 2 turns · 9 tool calls (read×6)' }, { label: 'Mode', value: 'worktree' }, { label: 'Tasks', value: '1/2 done' }
  ]);
  assert.deepEqual(agentReport('Review passed.\nchanged: ui/diff.ts · applied: none'), { facts: [], files: ['ui/diff.ts'], body: 'Review passed.' });
  assert.equal(agentReport('## [0] x (task) — idle\n- never started\n\n(no report)').body, '');
  assert.deepEqual(agentReport('Changed: nothing important').files, [], 'the report itself is not a fact');
});

test('images a tool returned are named after their source and bounded', () => {
  const image = (data: string, mimeType = 'image/png') => ({ type: 'image', data, mimeType });
  assert.deepEqual(toolImages('read', { path: '/w/out/chart.webp' }, { content: [{ type: 'text', text: 'x' }, image('AAAA')] }), [{ name: 'chart.png', mime: 'image/png', data: 'AAAA' }]);
  assert.deepEqual(toolImages('browser.screenshot', {}, { content: [image('A'), image('B', 'image/jpeg')] }).map(item => item.name), ['screenshot-image.png', 'screenshot-image-2.jpg']);
  assert.equal(toolImages('x', {}, { content: Array.from({ length: 9 }, () => image('A')) }).length, 4);
  assert.deepEqual(toolImages('x', {}, { content: [image('A'.repeat(10_000_001)), image('A', 'image/svg+xml')] }), []);
  assert.deepEqual(toolImages('x', {}, undefined), []);
});

test('pictures of folded tool calls are collected in order, so they stay visible as one strip', () => {
  let feed: ActivityEntry[] = [];
  for (const [event, payload] of [
    ['tool.start', { toolCallId: '1', toolName: 'read', input: { path: 'a.png' } }],
    ['tool.images', { toolCallId: '1', images: [{ id: 'f1', name: 'a.png' }, { id: 2 }] }],
    ['tool.end', { toolCallId: '1', toolName: 'read', result: 'Read image' }],
    ['tool.images', { toolCallId: 'unknown', images: [{ id: 'f2', name: 'b.png' }] }]
  ] as const) feed = reduceBridgeMessage(feed, { type: 'event', event, payload });
  assert.equal(feed.length, 1);
  assert.deepEqual(feed[0].images, [{ id: 'f1', name: 'a.png' }]);
  for (const [event, payload] of [
    ['tool.start', { toolCallId: '2', toolName: 'script' }], ['tool.start', { toolCallId: '3', toolName: 'shot', parentToolCallId: '2' }],
    ['tool.images', { toolCallId: '3', images: [{ id: 'f3', name: 'c.png' }] }],
    ['tool.end', { toolCallId: '3', toolName: 'shot' }], ['tool.end', { toolCallId: '2', toolName: 'script' }]
  ] as const) feed = reduceBridgeMessage(feed, { type: 'event', event, payload });
  const [group] = groupActivity(feed);
  assert.equal(group.routine, true);
  assert.deepEqual(groupImages(group.rows).map(image => image.id), ['f1', 'f3']);
});

test('images in a reply never load from another server and local paths stay inert text', () => {
  assert.match(imageHtml('https://evil.example/pixel.png', 'Chart'), /^<a href="https:\/\/evil\.example\/pixel\.png">Chart<\/a>$/);
  assert.match(imageHtml('out/my%20chart.png', 'Sales'), /data-image-ref="out\/my chart\.png" data-image-alt="Sales">Sales</);
  assert.doesNotMatch(imageHtml('"><script>x</script>.png', '"onload=x'), /<script|"onload/);
  assert.match(imageHtml('data:image/png;base64,AAAA', 'Dot'), /^<img src="data:image\/png/);
  assert.doesNotMatch(imageHtml('data:image/svg+xml,<svg/>', 'x'), /<img/);
});

test('images may be larger than text previews', () => {
  const size = MAX_PREVIEW_BYTES + 1;
  assert.equal(filePreviewKind({ name: 'shot.png', mime: 'image/png', size }), 'image');
  assert.equal(filePreviewKind({ name: 'log.txt', mime: 'text/plain', size }), undefined);
  assert.equal(filePreviewKind({ name: 'shot.png', mime: 'image/png', size: MAX_IMAGE_BYTES + 1 }), undefined);
});

test('a sent message shows its attachments as files, and unrelated text stays untouched', () => {
  const files = [{ name: 'my "shot".png', path: '/tmp/s/1-shot.png' }];
  assert.deepEqual(splitAttachments(attachmentPrompt('Look at this', files)), { text: 'Look at this', files });
  assert.deepEqual(splitAttachments(attachmentPrompt('', files)), { text: '', files });
  const quoted = 'Attached files already uploaded to this session:\nnot a list';
  assert.deepEqual(splitAttachments(quoted), { text: quoted, files: [] });
});
