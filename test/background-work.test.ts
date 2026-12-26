import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BackgroundWorkTracker } from '../src/background-work.ts';
import { elapsedTime } from '../ui/src/lib/format.ts';

const startedAt = 1_700_000_000_000;

test('background shells use complete job snapshots and completion notifications', () => {
  const tracker = new BackgroundWorkTracker(() => startedAt);
  tracker.ingest('functions.jar_shell', { jobs: [
    { id: 's1', name: 'server', status: 'running' },
    { id: 's2', name: 'test', status: 'exited' }
  ] });
  assert.deepEqual(tracker.snapshot(), { shells: [
    { id: 's1', name: 'server', state: 'running', startedAt },
    { id: 's2', name: 'test', state: 'exited' }
  ], agents: [] });
  tracker.ingest('pi-jar.shell', { events: [{ id: 's1', name: 'server', kind: 'match', status: 'running' }] });
  assert.equal(tracker.snapshot().shells.find(item => item.id === 's1')?.state, 'running', 'ready is not exited');
  tracker.ingest('pi-jar.shell', { events: [{ id: 's1', name: 'server', kind: 'exit', status: 'failed' }] });
  assert.equal(tracker.snapshot().shells.find(item => item.id === 's1')?.state, 'failed');
  tracker.ingest('jar_shell', { jobs: [] });
  assert.deepEqual(tracker.snapshot().shells.find(item => item.id === 's1'), { id: 's1', name: 'server', state: 'failed', startedAt, endedAt: startedAt });
});

test('background output is limited to explicit text fields and bounded before transport', () => {
  const tracker = new BackgroundWorkTracker(() => startedAt);
  tracker.ingest('jar_shell', { jobs: [{ id: 's1', name: 'server', status: 'running', stdout: 'listening', stderr: 'warning' }] });
  assert.equal(tracker.snapshot().shells[0].output, 'stdout:\nlistening\nstderr:\nwarning');
  tracker.ingest('pi-jar.shell', { events: [{ id: 's1', status: 'running', output: 'latest output' }] });
  assert.equal(tracker.snapshot().shells[0].output, 'latest output');
  tracker.ingest('jar_delegate', { runs: [{ key: 'a1', state: 'working', output: 'agent summary' }] });
  assert.equal(tracker.snapshot().agents[0].output, 'agent summary');
  tracker.ingest('pi-jar.subagent', { events: [{ key: 'a1', report: { state: 'working', output: 'updated summary' } }] });
  assert.equal(tracker.snapshot().agents[0].output, 'updated summary');
  tracker.ingest('jar_shell', { jobs: [{ id: 's1', status: 'running', output: 'x'.repeat(20_000) }] });
  assert.equal(tracker.snapshot().shells[0].output?.length, 12_000);
  tracker.ingest('jar_shell', { jobs: [{ id: 's2', status: 'running', command: 'sensitive command' }] });
  assert.equal(tracker.snapshot().shells.find(item => item.id === 's2')?.output, undefined);
});

test('successful Pi Jar output and agent report results are attached only to their requested known task', () => {
  const tracker = new BackgroundWorkTracker(() => startedAt);
  tracker.ingest('jar_shell', { jobs: [{ id: 's1', name: 'server', status: 'running' }] });
  tracker.ingest('jar_delegate', { runs: [{ key: 'a1', name: 'reviewer', state: 'working' }] });
  tracker.beginOutputRequest('c1', 'jar_shell', { action: 'output', id: 's1' });
  tracker.finishOutputRequest('c1', { content: [{ type: 'text', text: 'server · running\\nstdout:\\nlistening on localhost' }] }, false);
  assert.equal(tracker.snapshot().shells[0].output, 'server · running\\nstdout:\\nlistening on localhost');
  tracker.beginOutputRequest('c2', 'jar_subagent', { action: 'report', agent: 'a1' });
  tracker.finishOutputRequest('c2', { content: [{ type: 'text', text: 'Agent report\\nImplemented a safer parser.' }] }, false);
  assert.equal(tracker.snapshot().agents[0].output, 'Agent report\\nImplemented a safer parser.');
  tracker.beginOutputRequest('c3', 'jar_shell', { action: 'output', id: 'unknown' });
  tracker.finishOutputRequest('c3', { content: [{ type: 'text', text: 'must not attach' }] }, false);
  tracker.beginOutputRequest('c4', 'jar_subagent', { action: 'report', agent: 'a1' });
  tracker.finishOutputRequest('c4', { content: [{ type: 'text', text: 'failed result' }] }, true);
  tracker.beginOutputRequest('c5', 'jar_shell', { action: 'output', id: 's1' });
  tracker.finishOutputRequest('c5', { content: [{ type: 'text', text: 'x'.repeat(20_000) }] }, false);
  assert.equal(tracker.snapshot().shells[0].output?.length, 12_000);
  assert.equal(tracker.snapshot().agents[0].output, 'Agent report\\nImplemented a safer parser.');
});

test('shell start captures returned output and output polling appends incremental chunks', () => {
  const tracker = new BackgroundWorkTracker(() => startedAt);
  tracker.beginOutputRequest('start', 'jar_shell', { action: 'start', command: 'printf ready' });
  tracker.finishOutputRequest('start', {
    content: [{ type: 'text', text: 's1 · server · running\nready\n' }],
    details: { jobs: [{ id: 's2', name: 'other job', status: 'running' }, { id: 's1', name: 'server', status: 'running' }] }
  }, false);
  assert.equal(tracker.snapshot().shells[0].output, 'ready\n', 'start output uses the matching job in a multi-job snapshot');

  tracker.beginOutputRequest('wait', 'jar_shell', { action: 'wait', ids: ['s1'] });
  tracker.finishOutputRequest('wait', { content: [{ type: 'text', text: 'Selected jobs completed.\ns1 · server · completed · exit 0' }] }, false);
  tracker.ingest('jar_shell', { jobs: [{ id: 's1', name: 'server', status: 'completed', exitCode: 0 }] });
  assert.equal(tracker.snapshot().shells[0].output, 'ready\n', 'wait status text does not replace captured output');

  tracker.beginOutputRequest('chunk-1', 'jar_shell', { action: 'output', id: 's1' });
  tracker.finishOutputRequest('chunk-1', { content: [{ type: 'text', text: 's1 · server · running\nfirst' }] }, false);
  tracker.beginOutputRequest('chunk-2', 'jar_shell', { action: 'output', id: 's1' });
  tracker.finishOutputRequest('chunk-2', { content: [{ type: 'text', text: 'second\n' }] }, false);
  assert.equal(tracker.snapshot().shells[0].output, 'ready\nfirst\nsecond\n');
  tracker.beginOutputRequest('empty', 'jar_shell', { action: 'output', id: 's1' });
  tracker.finishOutputRequest('empty', { content: [{ type: 'text', text: 's1 · server · running · no new output; all: true repeats the last lines' }] }, false);
  assert.equal(tracker.snapshot().shells[0].output, 'ready\nfirst\nsecond\n');

  tracker.beginOutputRequest('all', 'jar_shell', { action: 'output', id: 's1', all: true });
  tracker.finishOutputRequest('all', { content: [{ type: 'text', text: 'complete\n' }] }, false);
  assert.equal(tracker.snapshot().shells[0].output, 'complete\n', 'full output replaces accumulated incremental chunks');
});

test('subagent completion summaries map from the custom message by tracked agent key', () => {
  const tracker = new BackgroundWorkTracker(() => startedAt);
  tracker.ingest('jar_delegate', { runs: [{ key: 'agent-1', name: 'reviewer', state: 'working' }] });
  tracker.ingest('pi-jar.subagent', {
    events: [{ key: 'agent-1', turn: 1 }],
    messageContent: 'agent-1 · reviewer · idle\nsummary: Review passed.\nchanged: ui/src/lib/diff.ts\n\nfooter: 1 agent completed'
  });
  assert.deepEqual(tracker.snapshot().agents[0], {
    id: 'agent-1', name: 'reviewer', state: 'idle', startedAt, endedAt: startedAt,
    output: 'Review passed.\nchanged: ui/src/lib/diff.ts'
  });
});

test('subagents are merged across batches and settle, resume, pause and stop independently', () => {
  const tracker = new BackgroundWorkTracker(() => startedAt);
  tracker.ingest('jar_delegate', { batch: 'a', runs: [{ index: 0, name: 'scout', state: 'working' }] });
  tracker.ingest('jar_delegate', { batch: 'b', runs: [{ index: 0, name: 'reviewer', state: 'queued' }] });
  assert.equal(tracker.snapshot().agents.length, 2);
  tracker.ingest('pi-jar.subagent', { events: [{ key: 'delegate-a-0', turn: 1 }] });
  assert.deepEqual(tracker.snapshot().agents, [
    { id: 'delegate-a-0', name: 'scout', state: 'idle', startedAt, endedAt: startedAt },
    { id: 'delegate-b-0', name: 'reviewer', state: 'queued', startedAt }
  ]);
  tracker.ingest('jar_subagent', { key: 'delegate-a-0', action: 'resume', status: 'accepted' });
  assert.equal(tracker.snapshot().agents.length, 2);
  tracker.ingest('pi-jar.subagent', { events: [{ key: 'delegate-a-0', action: 'pause', status: 'completed' }] });
  tracker.ingest('pi-jar.subagent', { events: [{ key: 'delegate-b-0', action: 'stop', status: 'completed', report: { name: 'reviewer', state: 'stopped' } }] });
  assert.deepEqual(tracker.snapshot().agents.map(item => [item.id, item.state]), [
    ['delegate-a-0', 'paused'], ['delegate-b-0', 'stopped']
  ]);
});

test('unrelated or malformed details do not invent active work', () => {
  const tracker = new BackgroundWorkTracker(() => startedAt);
  for (const value of [null, 'running', { jobs: [{ id: 1, status: 'running' }] }]) tracker.ingest('jar_shell', value);
  tracker.ingest('bash', { jobs: [{ id: 'fake', status: 'running' }] });
  tracker.ingest('jar_delegate', { batch: 'a', runs: [{ index: 0, state: 'hibernated' }] });
  assert.deepEqual(tracker.snapshot(), { shells: [], agents: [{ id: 'delegate-a-0', name: 'delegate-a-0', state: 'hibernated' }] });
});

test('elapsed starts survive repeated shell snapshots and reset for resumed agent turns', () => {
  let now = startedAt;
  const tracker = new BackgroundWorkTracker(() => now);
  tracker.ingest('jar_shell', { jobs: [{ id: 's1', status: 'running' }] });
  tracker.ingest('jar_delegate', { runs: [{ key: 'a1', state: 'working' }] });
  now += 90_000;
  tracker.ingest('jar_shell', { jobs: [{ id: 's1', status: 'running' }] });
  assert.equal(tracker.snapshot().shells[0].startedAt, startedAt);
  assert.equal(tracker.snapshot().agents[0].startedAt, startedAt);
  tracker.ingest('pi-jar.subagent', { events: [{ key: 'a1', turn: 1 }] });
  tracker.ingest('jar_subagent', { key: 'a1', action: 'resume', status: 'accepted' });
  assert.equal(tracker.snapshot().agents[0].startedAt, now);
});

test('source start timestamps override observation time and malformed timestamps stay safe', () => {
  const tracker = new BackgroundWorkTracker(() => startedAt);
  tracker.ingest('jar_shell', { jobs: [{ id: 's1', status: 'running', startedAt: (startedAt - 60_000) / 1000 }] });
  assert.equal(tracker.snapshot().shells[0].startedAt, startedAt - 60_000);
  tracker.ingest('jar_shell', { jobs: [{ id: 's1', status: 'running', startedAt: 'invalid' }] });
  assert.equal(tracker.snapshot().shells[0].startedAt, startedAt - 60_000);
  tracker.ingest('jar_delegate', { runs: [{ key: 'a1', state: 'working', startedAt: new Date(startedAt - 120_000).toISOString() }] });
  assert.equal(tracker.snapshot().agents[0].startedAt, startedAt - 120_000);
});

test('elapsed labels cover seconds, minutes, hours, days and missing legacy timestamps', () => {
  for (const [seconds, label] of [[0, '0s'], [59, '59s'], [60, '1m 0s'], [90, '1m 30s'], [3600, '1h 0m'], [90061, '1d 1h']] as const) {
    assert.equal(elapsedTime(startedAt, startedAt + seconds * 1000), label);
  }
  assert.equal(elapsedTime(startedAt, startedAt - 1000), '0s');
  assert.equal(elapsedTime(undefined, startedAt), 'Time unavailable');
  assert.equal(elapsedTime(NaN, startedAt), 'Time unavailable');
});

test('finished work keeps its exit code, duration and edited files; resumed work drops the old outcome', () => {
  let now = startedAt;
  const tracker = new BackgroundWorkTracker(() => now);
  tracker.ingest('jar_shell', { jobs: [{ id: 's1', name: 'tests', status: 'running', exitCode: null }] });
  now += 5_000;
  tracker.ingest('jar_shell', { jobs: [{ id: 's1', name: 'tests', status: 'exited', exitCode: 2 }] });
  assert.deepEqual(tracker.snapshot().shells[0], { id: 's1', name: 'tests', state: 'exited', startedAt, endedAt: startedAt + 5_000, exitCode: 2 });
  tracker.ingest('jar_delegate', { runs: [{ key: 'a1', name: 'worker', state: 'working', role: 'worker', model: 'gpt-6', activity: 'Editing auth.ts', filesEdited: [] }] });
  assert.equal(tracker.snapshot().agents[0].activity, 'Editing auth.ts');
  tracker.ingest('jar_delegate', { runs: [{ key: 'a1', name: 'worker', state: 'failed', error: 'Model overloaded', filesEdited: ['src/auth.ts', 7] }] });
  const failed = tracker.snapshot().agents[0];
  assert.deepEqual([failed.role, failed.model, failed.activity, failed.error, failed.changed], ['worker', 'gpt-6', undefined, 'Model overloaded', ['src/auth.ts']]);
  tracker.ingest('jar_subagent', { key: 'a1', action: 'resume', status: 'accepted' });
  assert.equal(tracker.snapshot().agents[0].error, undefined);
  assert.equal(tracker.snapshot().agents[0].endedAt, undefined);
});

test('a long agent report keeps its start, where the facts are', () => {
  const tracker = new BackgroundWorkTracker(() => startedAt);
  tracker.ingest('jar_delegate', { runs: [{ key: 'a1', state: 'working' }] });
  tracker.beginOutputRequest('c1', 'jar_subagent', { action: 'report', agent: 'a1' });
  tracker.finishOutputRequest('c1', { content: [{ type: 'text', text: '## [0] a1' + 'x'.repeat(20_000) }] }, false);
  assert.equal(tracker.snapshot().agents[0].output?.length, 12_000);
  assert.ok(tracker.snapshot().agents[0].output?.startsWith('## [0] a1'));
});
