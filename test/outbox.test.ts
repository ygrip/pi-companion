import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addPending, applyAccepted, applyDelivery, hasOutboxCapacity, MAX_PENDING, reconcile, restorePending, restoreToDraft, NO_RECORD, type PendingMessage, type PendingStatus } from '../ui/src/lib/outbox.ts';

const item = (id: string, status: PendingStatus = 'sending'): PendingMessage => ({ id, sessionId: 's', text: 'same text', deliverAs: 'steer', status, at: 0 });

test('identical messages progress independently and leave only when Pi takes them', () => {
  let list = addPending(addPending([], item('a')), item('b'));
  list = applyDelivery(list, { requestId: 'a', status: 'queued' });
  list = applyAccepted(list, 'a');
  assert.deepEqual(list.map(entry => entry.status), ['queued', 'sending']);
  list = applyAccepted(list, 'b');
  assert.deepEqual(list.map(entry => entry.id), ['a']);
  assert.deepEqual(applyDelivery(list, { requestId: 'a', status: 'observed' }), []);
});

test('rejections and cancellations are final, an unknown outcome can be corrected', () => {
  const rejected = applyDelivery([item('a')], { requestId: 'a', status: 'rejected', message: 'no' });
  assert.equal(applyDelivery(rejected, { requestId: 'a', status: 'observed' }), rejected);
  const unknown = applyDelivery([item('b')], { requestId: 'b', status: 'unconfirmed' });
  assert.deepEqual(applyDelivery(unknown, { requestId: 'b', status: 'observed' }), []);
});

test('after a reconnect a message the computer does not know is not confirmed, never resent', () => {
  const list = reconcile([item('known', 'dispatched'), item('lost', 'queued'), { ...item('other'), sessionId: 'x' }], 's',
    [{ requestId: 'known', status: 'observed' }]);
  assert.deepEqual(list.map(entry => [entry.id, entry.status, entry.message]), [['lost', 'unconfirmed', NO_RECORD], ['other', 'sending', undefined]]);
});

test('saved state is validated and restoring a message keeps newer typing', () => {
  assert.deepEqual(restorePending('not json'), []);
  assert.deepEqual(restorePending(JSON.stringify([item('a'), { id: 1 }])).map(entry => entry.id), ['a']);
  assert.equal(restoreToDraft('', 'old'), 'old');
  assert.equal(restoreToDraft('newer thought\n', 'old'), 'newer thought\nold');
});

test('outbox never evicts unresolved or recoverable drafts at capacity', () => {
  let list: PendingMessage[] = [];
  for (let index = 0; index < MAX_PENDING; index++) {
    list = addPending(list, item(`rejected-${index}`, 'rejected'));
  }
  assert.equal(list.length, MAX_PENDING);
  assert.equal(hasOutboxCapacity(list), false);
  const blocked = addPending(list, item('rejected-30', 'rejected'));
  assert.equal(blocked.length, MAX_PENDING);
  assert.equal(blocked[0].id, 'rejected-0');
  assert.equal(blocked.at(-1)?.id, 'rejected-29');

  const withSettled = [...list.slice(0, MAX_PENDING - 1), { ...item('done', 'sending'), status: 'observed' as unknown as PendingStatus }];
  assert.equal(hasOutboxCapacity(withSettled), true);
  const admitted = addPending(withSettled, item('next', 'sending'));
  assert.equal(admitted.length, MAX_PENDING);
  assert.equal(admitted[0].id, 'rejected-0');
  assert.equal(admitted.at(-1)?.id, 'next');
});

test('reconcile applies authoritative late receipts to unconfirmed entries without overwriting missing timeout notes', () => {
  const timedOut: PendingMessage = { ...item('late-ok', 'unconfirmed'), message: 'The computer did not answer.' };
  const stillMissing: PendingMessage = { ...item('still-missing', 'unconfirmed'), message: 'Timed out earlier.' };
  const lateRejected: PendingMessage = { ...item('late-no', 'unconfirmed'), message: 'Timed out earlier.' };
  const alreadyFinal: PendingMessage = { ...item('final', 'rejected'), message: 'busy' };
  const list = reconcile(
    [timedOut, stillMissing, lateRejected, alreadyFinal],
    's',
    [
      { requestId: 'late-ok', status: 'observed' },
      { requestId: 'late-no', status: 'rejected', message: 'session stopped' },
      { requestId: 'final', status: 'observed' }
    ]
  );
  assert.deepEqual(
    list.map(entry => [entry.id, entry.status, entry.message]),
    [
      ['still-missing', 'unconfirmed', 'Timed out earlier.'],
      ['late-no', 'rejected', 'session stopped'],
      ['final', 'rejected', 'busy']
    ]
  );
});
