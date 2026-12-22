import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { fauxAssistantMessage } from '@earendil-works/pi-ai/compat';
import { completedCompaction, failedCompaction } from '../src/compaction.ts';
import { reduceBridgeMessage } from '../ui/src/lib/activity.ts';
import { createPiHarness, waitFor } from './helpers/pi-harness.ts';

let pi: Awaited<ReturnType<typeof createPiHarness>>;
let cancelNext = false;
before(async () => {
  pi = await createPiHarness({
    settings: { compaction: { enabled: false, keepRecentTokens: 1 } },
    extensions: [(api: any) => api.on('session_before_compact', (event: any) => {
      if (cancelNext) return { cancel: true };
      return { compaction: { summary: 'Native summary', firstKeptEntryId: event.preparation.firstKeptEntryId, tokensBefore: event.preparation.tokensBefore } };
    })]
  });
  await pi.share();
  pi.faux.setResponses(Array.from({ length: 4 }, (_, index) => fauxAssistantMessage('answer ' + index)));
});
after(async () => { await pi?.dispose(); });

const states = () => pi.events('session.compaction').map(event => event.state);
const compactingFlags = () => pi.framesOfType('session.update').map(frame => frame.session.compacting).filter(value => value !== undefined);

test('a compaction started on the computer is shown running and then completed with its summary', async () => {
  await pi.session.prompt('first turn with some words');
  await pi.session.prompt('second turn with more words');
  await pi.session.compact();
  await waitFor(() => states().includes('completed'), 'compaction to complete');
  assert.deepEqual(states(), ['running', 'completed']);
  assert.equal(compactingFlags().at(-1), false);
  const completed = pi.events('session.compaction').at(-1);
  assert.equal(completed.summary, 'Native summary');
  assert.equal(completed.reason, 'manual');
});

test('a cancelled compaction never leaves the session marked as compacting', async () => {
  await pi.session.prompt('third turn with some words');
  cancelNext = true;
  await assert.rejects(pi.session.compact());
  cancelNext = false;
  assert.notEqual(compactingFlags().at(-1), true);
});

test('failure events are bounded, redacted and readable, with older fields optional', () => {
  assert.deepEqual(failedCompaction({ aborted: true }), { state: 'aborted', reason: undefined, willRetry: false, message: undefined });
  assert.equal(failedCompaction({ errorMessage: 'key ghp_' + 'a'.repeat(36) }).message, undefined);
  assert.equal(completedCompaction({ compactionEntry: { summary: 'x'.repeat(9000) } }).summary?.length, 4001);
  const [entry] = reduceBridgeMessage([], { type: 'event', event: 'session.compaction', payload: { state: 'failed', message: 'model unavailable', willRetry: true } });
  assert.equal(entry.kind, 'error');
  assert.equal(entry.body, 'model unavailable\nPi retries the interrupted turn.');
});
