import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/compat';
import { createPiHarness, waitFor } from './helpers/pi-harness.ts';

let pi: Awaited<ReturnType<typeof createPiHarness>>;
before(async () => { pi = await createPiHarness(); });
after(async () => { await pi?.dispose(); });

test('the installed Pi loads the extension and registers its tools and commands', () => {
  assert.deepEqual(pi.extensionsResult.errors, []);
  const tools = pi.session.getAllTools().map(tool => tool.name);
  for (const name of ['companion_automation', 'companion_ask_user', 'companion_temp_files', 'companion_delete_temp_file']) {
    assert.ok(tools.includes(name), name);
  }
  const commands = pi.session.extensionRunner.getRegisteredCommands().map(command => command.name);
  assert.ok(commands.includes('companion') && commands.includes('remote-control'), commands.join(','));
});

test('a shared session round-trips a remote prompt, tool activity and idle state', async () => {
  await pi.share();
  pi.faux.setResponses([
    fauxAssistantMessage(fauxToolCall('companion_temp_files', {}, { id: 'call-1' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage('done from faux')
  ]);
  pi.daemon.send({ type: 'command', command: { type: 'prompt', text: 'list my files' }, requestId: 'round-trip' });
  await waitFor(() => pi.events('agent.settled')[0], 'agent to settle');
  assert.equal(pi.events('tool.start')[0].toolName, 'companion_temp_files');
  assert.equal(pi.events('tool.end')[0].isError, false);
  assert.ok(pi.events('assistant.delta').map(event => event.delta).join('').includes('done from faux'));
});
