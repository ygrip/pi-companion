import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  automationDraftKey, automationFormInput, automationWriteHeaders, changedSections, createAutomationDraftStore,
  createRequestFence, isAutomationEditDirty, keepAutomationEdit, nextStepId, startAutomationEdit, syncAutomationEdit
} from '../ui/src/lib/automation-drafts.ts';
import { parseAutomationDraft } from '../ui/src/lib/automations.ts';
import type { Automation } from '../ui/src/lib/types.ts';

// The daemon reports unset optional step fields as null.
const saved = {
  id: 'job', name: 'Review', enabled: true, schedule: '0 9 * * *', timezone: 'UTC', preconditions: [],
  actions: [{ type: 'command', command: 'echo', args: ['hi'], cwd: null, timeoutSeconds: null }],
  postActions: [], createdAt: 1, updatedAt: 10
} as unknown as Automation;

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); }
  };
}

function renamed(name: string) {
  const edit = startAutomationEdit(saved);
  edit.form.name = name;
  return edit;
}

test('an untouched saved definition is clean and can be saved again', () => {
  const edit = startAutomationEdit(saved);
  assert.equal(edit.baseRevision, 10);
  assert.equal(isAutomationEditDirty(edit), false);
  const steps = { preconditions: [], actions: edit.form.stages.actions.map(step => JSON.parse(step.text)), postActions: [] };
  assert.doesNotThrow(() => parseAutomationDraft(JSON.stringify(automationFormInput(edit.form, steps))));
  assert.equal(nextStepId(edit.form), 1);
});

test('dirty tracking ignores JSON formatting but keeps malformed step text', () => {
  const edit = startAutomationEdit(saved);
  edit.form.stages.actions[0].text = JSON.stringify(JSON.parse(edit.form.stages.actions[0].text));
  assert.equal(isAutomationEditDirty(edit), false);
  edit.form.stages.actions[0].text = '{ "type": ';
  assert.deepEqual(changedSections(edit.base, edit.form), ['Actions']);
});

test('drafts are kept per automation, survive a reload and are removed on discard or when clean', () => {
  const storage = memoryStorage();
  const store = createAutomationDraftStore(storage);
  store.save('job', renamed('Unsaved'));
  store.save(automationDraftKey(), startAutomationEdit());
  assert.equal(store.has(automationDraftKey()), false);
  assert.equal(createAutomationDraftStore(storage).read('job')?.form.name, 'Unsaved');

  store.save('job', startAutomationEdit(saved));
  assert.equal(store.hasAny(), false);
  store.save('job', renamed('Unsaved'));
  store.discard('job');
  assert.equal(createAutomationDraftStore(storage).read('job'), undefined);
});

test('a newer saved definition refreshes a clean edit and conflicts with a dirty one', () => {
  const latest = { ...saved, name: 'Changed elsewhere', updatedAt: 11 };
  const clean = syncAutomationEdit(startAutomationEdit(saved), latest);
  assert.equal(clean.conflict, false);
  assert.equal(clean.edit.form.name, 'Changed elsewhere');

  const dirty = syncAutomationEdit(renamed('Mine'), latest);
  assert.equal(dirty.conflict, true);
  assert.equal(dirty.edit.form.name, 'Mine');
  assert.equal(dirty.edit.baseRevision, 10);

  const kept = keepAutomationEdit(dirty.edit, latest);
  assert.equal(kept.baseRevision, 11);
  assert.equal(kept.form.name, 'Mine');
  assert.equal(syncAutomationEdit(kept, latest).conflict, false);
});

test('pausing the schedule keeps typed changes without a conflict', () => {
  const synced = syncAutomationEdit(renamed('Mine'), { ...saved, enabled: false, updatedAt: 11 });
  assert.equal(synced.conflict, false);
  assert.equal(synced.edit.baseRevision, 11);
  assert.equal(synced.edit.form.enabled, false);
  assert.equal(synced.edit.form.name, 'Mine');
});

test('a saved definition matching the draft clears the dirty state', () => {
  const synced = syncAutomationEdit(renamed('Saved'), { ...saved, name: 'Saved', updatedAt: 11 });
  assert.equal(synced.conflict, false);
  assert.equal(isAutomationEditDirty(synced.edit), false);
});

test('writes carry the base revision', () => {
  assert.equal(automationWriteHeaders(10)['if-match'], '"10"');
  assert.equal(automationWriteHeaders(null)['if-match'], undefined);
});

test('responses older than a newer response or a write are rejected', () => {
  const fence = createRequestFence();
  const slow = fence.begin();
  const fast = fence.begin();
  assert.equal(fence.accept(fast), true);
  assert.equal(fence.accept(slow), false);

  const beforeWrite = fence.begin();
  fence.supersede();
  assert.equal(fence.accept(beforeWrite), false);
  assert.equal(fence.accept(fence.begin()), true);
});
