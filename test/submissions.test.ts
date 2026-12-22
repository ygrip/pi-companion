import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CONFIRMATION_TIMEOUT_MS, runAsSubmission, SubmissionTracker } from '../src/submissions.ts';

function tracker() {
  const clock = { now: 0 };
  return { clock, submissions: new SubmissionTracker(() => {}, () => clock.now) };
}

test('an unacknowledged message becomes unconfirmed and a late observation corrects it', () => {
  const { clock, submissions } = tracker();
  submissions.begin('request-1', 'hello', 'followUp');
  runAsSubmission('request-1', () => submissions.observeInput({ source: 'extension', text: 'hello' }));
  clock.now = CONFIRMATION_TIMEOUT_MS;
  submissions.sweep(false);
  assert.equal(submissions.get('request-1')?.status, 'unconfirmed');
  runAsSubmission('request-1', () => submissions.observeRun('hello'));
  assert.equal(submissions.get('request-1')?.status, 'observed');
});

test('final outcomes are not rewritten and abandoning a session never claims success', () => {
  const { submissions } = tracker();
  submissions.begin('request-1', 'one', 'followUp');
  submissions.begin('request-2', 'two', 'steer');
  submissions.reject('request-1', 'no');
  submissions.abandon('closed');
  assert.deepEqual(submissions.list().map(item => item.status), ['rejected', 'unconfirmed']);
});

test('waiting messages are bounded and finished ones are forgotten first', () => {
  const { submissions } = tracker();
  for (let index = 0; index < 16; index += 1) submissions.begin('waiting-' + index, 'text', 'followUp');
  assert.equal(submissions.isFull(), true);
  submissions.abandon('closed');
  for (let index = 0; index < 60; index += 1) submissions.begin('next-' + index, 'text', 'followUp');
  assert.equal(submissions.list().some(item => item.id.startsWith('waiting-')), false);
});
