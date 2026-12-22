/** Remote prompt, steer and follow-up against the installed Pi's real queue and hooks. */
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/compat';
import { Type } from 'typebox';
import { createPiHarness, waitFor } from './helpers/pi-harness.ts';

let releaseTool: () => void = () => {};
let toolStarted = false;
let commandRuns = 0;

function fixtureExtension(pi: any) {
  pi.registerTool({
    name: 'slow_tool', label: 'Slow tool', description: 'Waits for the test', parameters: Type.Object({}),
    async execute(_id: string, _params: unknown, signal?: AbortSignal) {
      toolStarted = true;
      await new Promise<void>(resolve => {
        releaseTool = resolve;
        signal?.addEventListener('abort', () => resolve(), { once: true });
      });
      return { content: [{ type: 'text', text: 'slow done' }], details: {} };
    }
  });
  const leaf = (name: string, run: () => string) => pi.registerTool({
    name, label: name, description: name, parameters: Type.Object({}),
    async execute() { return { content: [{ type: 'text', text: run() }], details: {} }; }
  });
  leaf('succeeds', () => 'fine');
  leaf('always_fails', () => { throw new Error('boom'); });
  pi.registerTool({
    name: 'orchestrate', label: 'Orchestrate', description: 'Calls two tools', parameters: Type.Object({}),
    async execute(_id: string, _params: unknown, _signal: AbortSignal, _update: unknown, ctx: any) {
      await Promise.all([ctx.executeTool('succeeds', {}), ctx.executeTool('always_fails', {})]);
      return { content: [{ type: 'text', text: 'script done' }], details: {} };
    }
  });
  pi.registerCommand('fixture-command', { description: 'Fixture', handler: async () => { commandRuns += 1; } });
  pi.on('input', (event: { text: string }) => {
    if (event.text === 'swallow me') return { action: 'handled' };
    if (event.text.startsWith('prefix:')) return { action: 'transform', text: 'changed ' + event.text };
    if (event.text === 'rewrite me') return { action: 'transform', text: 'rewritten by another extension' };
  });
}

let harness: Awaited<ReturnType<typeof createPiHarness>> | undefined;
let resources = '';
before(async () => {
  resources = await mkdtemp(join(tmpdir(), 'pi-companion-resources-'));
  await writeFile(join(resources, 'SKILL.md'), '---\nname: demo\ndescription: Demo skill\n---\nDo the demo.\n');
  await writeFile(join(resources, 'review.md'), '---\ndescription: Review\n---\nReview carefully: $ARGUMENTS\n');
});
beforeEach(async () => {
  await harness?.dispose();
  toolStarted = false;
  commandRuns = 0;
  harness = await createPiHarness({ extensions: [fixtureExtension], skills: [join(resources, 'SKILL.md')], prompts: [join(resources, 'review.md')] });
  await harness.share();
});
after(async () => {
  await harness?.dispose();
  await rm(resources, { recursive: true, force: true });
});

const pi = () => harness!;
function send(requestId: string, text: string, type: 'prompt' | 'steer' = 'prompt') {
  pi().daemon.send({ type: 'command', requestId, command: { type, text } });
}
function submissions(): Array<{ id: string; status: string; message?: string }> {
  return pi().framesOfType('session.update').findLast(frame => frame.session.submissions)?.session.submissions ?? [];
}
const statusOf = (id: string) => submissions().find(item => item.id === id)?.status;
const waitForStatus = (id: string, status: string) => waitFor(() => statusOf(id) === status, `${id} to be ${status}`);
/** Order in which submissions first became observed, as the daemon would add them to the feed. */
function userMessages() {
  const observed = pi().framesOfType('session.update').flatMap(frame => frame.session.submissions ?? [])
    .filter((item: { status: string }) => item.status === 'observed');
  return [...new Set(observed.map((item: { id: string }) => item.id))];
}

async function startBusyRun() {
  pi().faux.setResponses([
    fauxAssistantMessage(fauxToolCall('slow_tool', {}, { id: 'slow-1' }), { stopReason: 'toolUse' }),
    ...Array.from({ length: 6 }, () => fauxAssistantMessage('ok'))
  ]);
  void pi().session.prompt('keep busy').catch(() => {});
  await waitFor(() => toolStarted, 'the slow tool');
}

test('an idle prompt is observed only once Pi starts it, and a replay is not sent again', async () => {
  pi().faux.setResponses([fauxAssistantMessage('first'), fauxAssistantMessage('second')]);
  send('idle-prompt-1', 'hello');
  await waitForStatus('idle-prompt-1', 'observed');
  await waitFor(() => pi().events('agent.settled').length === 1, 'settled');
  send('idle-prompt-1', 'hello');
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(pi().faux.state.callCount, 1);
});

test('steer and follow-up wait in the native queue and are matched in arrival order with identical local text', async () => {
  await startBusyRun();
  send('queued-steer-1', 'same words', 'steer');
  await waitForStatus('queued-steer-1', 'queued');
  await pi().session.prompt('same words', { streamingBehavior: 'steer' });
  send('queued-follow-1', 'afterwards');
  await waitForStatus('queued-follow-1', 'queued');
  assert.deepEqual(userMessages(), []);
  releaseTool();
  await waitForStatus('queued-steer-1', 'observed');
  await waitForStatus('queued-follow-1', 'observed');
  assert.deepEqual(userMessages(), ['queued-steer-1', 'queued-follow-1']);
});

test('a local prompt with identical text never confirms a remote message another extension handled', async () => {
  pi().faux.setResponses([fauxAssistantMessage('local answer')]);
  send('handled-1', 'swallow me');
  await waitForStatus('handled-1', 'dispatched');
  await pi().session.prompt('unrelated local text');
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(statusOf('handled-1'), 'dispatched');
  assert.deepEqual(userMessages(), []);
});

test('a prompt rewritten by another extension is still observed', async () => {
  pi().faux.setResponses([fauxAssistantMessage('ok')]);
  send('rewrite-1', 'rewrite me');
  await waitForStatus('rewrite-1', 'observed');
});

test('a registered slash command is reported as invoked without a model turn', async () => {
  send('command-1', '/fixture-command');
  await waitForStatus('command-1', 'observed');
  assert.equal(commandRuns, 1);
  assert.equal(pi().faux.state.callCount, 0);
});

test('aborting with queued messages reports them cancelled and leaves recovery to the user', async () => {
  await startBusyRun();
  send('aborted-steer-1', 'please stop', 'steer');
  await waitForStatus('aborted-steer-1', 'queued');
  // The interactive Escape handler restores the queue to its editor before aborting.
  pi().session.clearQueue();
  await pi().session.abort();
  await waitForStatus('aborted-steer-1', 'cancelled');
  assert.deepEqual(userMessages(), []);
});

test('a message dequeued back to the editor without an abort becomes unconfirmed', async () => {
  await startBusyRun();
  send('dequeued-1', 'bring me back', 'steer');
  await waitForStatus('dequeued-1', 'queued');
  pi().session.clearQueue();
  await waitForStatus('dequeued-1', 'unconfirmed');
  releaseTool();
});

test('calls a script makes are reported under it with their own outcome and duration', async () => {
  pi().faux.setResponses([
    fauxAssistantMessage(fauxToolCall('orchestrate', {}, { id: 'script-1' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage('done')
  ]);
  await pi().session.prompt('run the script');
  await waitFor(() => pi().events('tool.end').some(event => event.toolCallId === 'script-1'), 'the script to end');
  const children = pi().events('tool.end').filter(event => event.parentToolCallId === 'script-1');
  assert.deepEqual(children.map(event => [event.toolName, event.isError]).sort(), [['always_fails', true], ['succeeds', false]]);
  for (const child of children) assert.equal(typeof child.durationMs, 'number');
  assert.equal(pi().events('tool.start').filter(event => event.parentToolCallId === 'script-1').length, 2);
  assert.equal(pi().events('tool.end').find(event => event.toolCallId === 'script-1').parentToolCallId, undefined);
});

test('an unsupported thinking effort is refused and the effective one is reported', async () => {
  pi().daemon.send({ type: 'command', requestId: 'effort-bad-1', command: { type: 'effort_select', level: 'high' } });
  const result = await waitFor(() => pi().events('command.result').find(event => event.requestId === 'effort-bad-1'), 'the refusal');
  assert.equal(result.status, 'rejected', 'the faux model does not reason');
  pi().daemon.send({ type: 'command', requestId: 'effort-off-1', command: { type: 'effort_select', level: 'off' } });
  const accepted = await waitFor(() => pi().events('command.result').find(event => event.requestId === 'effort-off-1'), 'the change');
  assert.equal(accepted.status, 'accepted');
  assert.match(accepted.message, /now off/);
});

for (const [label, text] of [['skill', '/skill:demo now'], ['prompt template', '/review this'], ['later transform', 'prefix: me']]) {
  test(`the only queued message is still observed after Pi rewrites a ${label}`, async () => {
    await startBusyRun();
    send('rewritten-steer', text, 'steer');
    await waitForStatus('rewritten-steer', 'queued');
    releaseTool();
    await waitForStatus('rewritten-steer', 'observed');
  });
}

test('a handled remote message never takes the receipt of a rewritten one', async () => {
  await startBusyRun();
  send('handled-remote', 'swallow me', 'steer');
  await waitForStatus('handled-remote', 'queued');
  send('rewritten-remote', 'prefix: second', 'steer');
  await waitForStatus('rewritten-remote', 'queued');
  releaseTool();
  await waitForStatus('handled-remote', 'unconfirmed');
  await waitForStatus('rewritten-remote', 'unconfirmed');
  assert.deepEqual(userMessages(), []);
});

test('a rewritten local message never confirms a plain remote one another extension handled', async () => {
  await startBusyRun();
  send('handled-queued', 'swallow me', 'steer');
  await waitForStatus('handled-queued', 'queued');
  await pi().session.prompt('prefix: local', { streamingBehavior: 'steer' });
  releaseTool();
  await waitFor(() => pi().events('agent.settled').length === 1, 'settled');
  assert.deepEqual(userMessages(), []);
});

test('a long message is sent in full once when observed and marked as shortened otherwise', async () => {
  const text = 'x'.repeat(5000);
  pi().faux.setResponses([fauxAssistantMessage('ok')]);
  send('long-message-1', text);
  await waitForStatus('long-message-1', 'observed');
  const sent = pi().framesOfType('session.update').flatMap(frame => frame.session.submissions ?? []);
  assert.equal(sent.filter((item: { text: string }) => item.text === text).length, 1);
  assert.ok(sent.find((item: { status: string }) => item.status === 'dispatched').text.endsWith('[truncated]'));
});

test('a command the bridge handles itself is observed before its result, under any daemon request ID', async () => {
  send('name.1:a', '/name Renamed');
  await waitForStatus('name.1:a', 'observed');
  await waitFor(() => pi().events('command.result').some(event => event.requestId === 'name.1:a'), 'the result');
  const observed = pi().daemon.frames.findIndex(frame => frame.session?.submissions?.some((item: { id: string }) => item.id === 'name.1:a'));
  const answered = pi().daemon.frames.findIndex(frame => frame.event === 'command.result');
  assert.ok(observed < answered);
});
