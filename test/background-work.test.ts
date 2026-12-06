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
  assert.deepEqual(tracker.snapshot().shells.find(item => item.id === 's1'), { id: 's1', name: 'server', state: 'failed', startedAt });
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

test('subagents are merged across batches and settle, resume, pause and stop independently', () => {
  const tracker = new BackgroundWorkTracker(() => startedAt);
  tracker.ingest('jar_delegate', { batch: 'a', runs: [{ index: 0, name: 'scout', state: 'working' }] });
  tracker.ingest('jar_delegate', { batch: 'b', runs: [{ index: 0, name: 'reviewer', state: 'queued' }] });
  assert.equal(tracker.snapshot().agents.length, 2);
  tracker.ingest('pi-jar.subagent', { events: [{ key: 'delegate-a-0', turn: 1 }] });
  assert.deepEqual(tracker.snapshot().agents, [
    { id: 'delegate-a-0', name: 'scout', state: 'idle', startedAt },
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
