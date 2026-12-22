import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/compat';
import { createPiHarness, waitFor } from './helpers/pi-harness.ts';
import { VERSION } from '@earendil-works/pi-coding-agent';
import { keepsLiteralPaths, sessionChangedPaths } from '../src/session-changes.ts';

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

test('attributed paths are the files Pi actually wrote and edited', async () => {
  const literal = keepsLiteralPaths(VERSION);
  writeFileSync(join(pi.directory, 'it\u2019s.txt'), 'before\n');
  const calls = [
    fauxToolCall('write', { path: '@at.txt', content: 'x' }, { id: 'write-at' }),
    fauxToolCall('write', { path: 'wide\u3000space.txt', content: 'x' }, { id: 'write-space' }),
    ...(literal ? [fauxToolCall('edit', { path: "it's.txt", edits: [{ oldText: 'before', newText: 'after' }] }, { id: 'edit-curly' })] : [])
  ];
  pi.faux.setResponses([fauxAssistantMessage(calls, { stopReason: 'toolUse' }), fauxAssistantMessage('written')]);
  await pi.session.prompt('write the files');
  const paths = sessionChangedPaths(pi.session.sessionManager.getBranch(), pi.directory);
  assert.equal(paths.length, calls.length);
  assert.deepEqual(paths.filter(path => !existsSync(path)), []);
});
