import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addPending, applyAccepted, applyDelivery, reconcile, restorePending, restoreToDraft, NO_RECORD, type PendingMessage, type PendingStatus } from '../ui/src/lib/outbox.ts';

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
