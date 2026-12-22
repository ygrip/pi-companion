import assert from 'node:assert/strict';
import { test } from 'node:test';
import { historyQuery, historySelection, orderedRuns, previousRun, runHistory } from '../ui/src/lib/automation-history.ts';
import { editableStep, stepPatch, timeoutValue } from '../ui/src/lib/automation-step.ts';
import type { AutomationRun } from '../ui/src/lib/types.ts';

const runs = Array.from({ length: 55 }, (_, index): AutomationRun => ({
  id: String(index), startedAt: index, finishedAt: index + 1, status: 'failed', result: '', automationId: 'a'
}));

test('history restores the selected filtered run across new arrivals and clamps after retention', () => {
  const selection = historySelection(new URLSearchParams(historyQuery('failed', 1, '45')));
  assert.deepEqual(selection, { status: 'failed', page: 1, selected: '45' });
  const newest: AutomationRun = { ...runs[0], startedAt: 100, id: 'new' };
  const ordered = orderedRuns([...runs, newest, { ...newest, id: 'other', status: 'skipped' }]);
  const history = runHistory(ordered, selection);
  assert.equal(history.page, 2);
  assert.equal(history.total, 56);
  assert.equal(history.items[0].id, selection.selected);
  assert.equal(runHistory([], { ...selection, page: 6 }).page, 1);
  assert.equal(previousRun(ordered, '45')?.id, '44');
  assert.equal(previousRun(ordered, '0'), undefined);
  assert.equal(previousRun(ordered, 'missing'), undefined);
  assert.equal(runs[0].id, '0');
});

for (const query of ['?status=constructor&page=-1', '?page=Infinity', '?status=unknown&page=1.2']) {
  test(`invalid history parameters default safely: ${query}`, () => {
    assert.deepEqual(historySelection(new URLSearchParams(query)), { status: 'all', page: 1, selected: '' });
  });
}

test('typed fields preserve exact argument boundaries, advanced keys and optional omissions', () => {
  const original = { type: 'command', command: 'echo', args: ['', 'a b', 'x\ny'], extra: 'preserved' };
  const step = editableStep(JSON.stringify(original));
  assert.ok(step);
  const modified = editableStep(stepPatch(step, { cwd: '/tmp', timeoutSeconds: timeoutValue('60') }));
  assert.deepEqual(modified, { ...original, cwd: '/tmp', timeoutSeconds: 60 });
  assert.ok(modified);
  assert.deepEqual(JSON.parse(stepPatch(modified, { cwd: '', timeoutSeconds: timeoutValue('') })), original);
});

test('Pi prompt edits are plain text and retain the required working directory field', () => {
  const step = editableStep('{"type":"pi","prompt":"hello","cwd":"/repo"}');
  assert.ok(step);
  const prompt = '<script>\n& "quotes"';
  assert.deepEqual(editableStep(stepPatch(step, { prompt, cwd: '' })), { type: 'pi', prompt, cwd: '' });
});

for (const text of ['{', 'null', '[]', '{"type":"command","command":"x","args":[1]}', '{"type":"other"}']) {
  test(`incomplete or unsupported JSON stays in the advanced editor: ${text}`, () => {
    assert.equal(editableStep(text), undefined);
  });
}
