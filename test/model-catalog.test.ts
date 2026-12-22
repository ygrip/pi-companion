import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getSupportedThinkingLevels } from '@earendil-works/pi-ai/compat';
import { effortLevels, sessionModels } from '../src/model-catalog.ts';
import { groupModels } from '../ui/src/lib/model-picker.ts';

const models = [
  { id: 'astra', provider: 'codex', name: 'Astra', reasoning: true, thinkingLevelMap: { off: null, minimal: null, xhigh: 'xhigh' } },
  { id: 'same', provider: 'codex', name: 'Same', reasoning: false },
  { id: 'same', provider: 'local', name: 'Same', reasoning: true, rank: 1, label: 'hf cache' },
  { id: 'preset', provider: 'local', name: 'Preset', reasoning: false, label: 'preset' }
];

test('effort choices match Pi for every model shape', () => {
  for (const model of models) assert.deepEqual(effortLevels(model), getSupportedThinkingLevels(model as any), model.id);
  assert.ok(!effortLevels(models[0])!.includes('off'));
  assert.equal(effortLevels({ id: 'legacy' }), undefined);
});

test('the catalog keys models by provider and marks the scoped subset without hiding others', () => {
  const list = sessionModels(models, [{ model: models[2] }]);
  assert.deepEqual(list.map(model => [model.provider, model.id, model.scoped ?? false]), [
    ['codex', 'astra', false], ['codex', 'same', false], ['local', 'same', true], ['local', 'preset', false]
  ]);
  const local = groupModels(list, '', false).find(group => group.provider === 'local')!;
  assert.deepEqual(local.models.map(model => model.id), ['preset', 'same'], 'rank before name');
  assert.deepEqual(groupModels(list, 'hf cache', false).flatMap(group => group.models.map(model => model.provider)), ['local']);
  assert.deepEqual(groupModels(list, '', true).map(group => group.provider), ['local']);
});
