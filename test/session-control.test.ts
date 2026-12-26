import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { fauxAssistantMessage } from '@earendil-works/pi-ai/compat';
import { reduceBridgeMessage } from '../ui/src/lib/activity.ts';
import { createPiHarness, waitFor } from './helpers/pi-harness.ts';

let pi: Awaited<ReturnType<typeof createPiHarness>>;
before(async () => {
  pi = await createPiHarness();
  await pi.share();
});
after(async () => { await pi?.dispose(); });

const result = (requestId: string) => waitFor(() => pi.events('command.result').find(event => event.requestId === requestId), requestId);
const command = (requestId: string, value: Record<string, unknown>) => {
  pi.daemon.send({ type: 'command', command: value, requestId });
  return result(requestId);
};

test('stop is confirmed while Pi works and refused while it is idle', async () => {
  assert.equal((await command('stop-idle', { type: 'abort' })).status, 'rejected');
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  pi.faux.setResponses([async () => { await held; return fauxAssistantMessage('too late'); }]);
  const run = pi.session.prompt('work for a while');
  await waitFor(() => pi.session.isStreaming, 'Pi to start');
  assert.equal((await command('reload-busy', { type: 'reload' })).status, 'rejected');
  assert.equal((await command('stop-busy', { type: 'abort' })).status, 'accepted');
  release();
  await run;
  await waitFor(() => pi.events('agent.settled').at(-1)?.aborted, 'the run to stop');
});

for (const [requestId, value] of [['reload-menu', { type: 'reload' }], ['reload-slash', { type: 'prompt', text: '/reload' }]] as const) {
  test(`${requestId} reloads the native session and registers it again without ending it`, async () => {
    const registered = pi.framesOfType('register').length;
    const reloads = pi.events('session.reloaded').length;
    assert.equal((await command(requestId, value)).status, 'accepted');
    await waitFor(() => pi.events('session.reloaded').length > reloads, 'the reload to be announced');
    const registrations = pi.framesOfType('register');
    assert.equal(registrations.length, registered + 1);
    assert.equal(registrations.at(-1)!.session.id, registrations[0].session.id);
    assert.deepEqual(pi.events('session.shutdown'), []);
    assert.ok(!pi.framesOfType('session.update').some(frame => frame.session.status === 'stopped'));
  });
}

test('the reloaded session still answers, and only /reload is listed', async () => {
  pi.faux.setResponses([fauxAssistantMessage('still here')]);
  assert.equal((await command('after-reload', { type: 'prompt', text: 'hello' })).status, 'accepted');
  await waitFor(() => pi.events('assistant.delta').some(event => event.delta.includes('still')), 'a reply after the reload');
  const names = pi.framesOfType('register').at(-1)!.session.commands.map((item: { name: string }) => item.name);
  assert.ok(names.includes('reload'));
  assert.ok(!names.includes('companion-reload'));
  const [entry] = reduceBridgeMessage([], { type: 'event', event: 'session.reloaded', payload: {} });
  assert.equal(entry.title, 'Session reloaded');
});
