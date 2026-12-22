import assert from 'node:assert/strict';
import { test } from 'node:test';
import { consumptionByProvider, TelemetryRelay } from '../src/telemetry.ts';
import { inferTitle } from '../src/title.ts';
import { unattributedUsage } from '../ui/src/lib/usage.ts';

const usage = (tokens: number, cost?: number) => ({ totalTokens: tokens, ...(cost === undefined ? {} : { cost: { total: cost } }) });
const entries = [
  { type: 'message', message: { role: 'assistant', provider: 'a', usage: usage(100, 1) } },
  { type: 'message', message: { role: 'toolResult', usage: usage(5, 0.05) } },
  { type: 'usage', kind: 'title', provider: 'b', model: 'm', usage: usage(10, 0) },
  { type: 'compaction', usage: usage(20, 0.2) },
  { type: 'branch_summary', usage: usage(30) },
  { type: 'message', message: { role: 'assistant', provider: 'a', usage: { input: 1, cacheRead: 9 } } },
  { type: 'message', message: { role: 'user' } }
];

test('provider totals plus unattributed consumption equal the session total, counted once', () => {
  const { totals, unattributed } = consumptionByProvider(entries);
  assert.deepEqual(totals.get('a'), { tokens: 110, cost: 1, hasTokens: true, hasCost: true });
  assert.deepEqual(totals.get('b'), { tokens: 10, cost: 0, hasTokens: true, hasCost: true });
  assert.deepEqual([unattributed.tokens, unattributed.cost], [55, 0.25]);
  const relay = new TelemetryRelay();
  const context = { sessionManager: { getEntries: () => entries } } as never;
  const first = relay.snapshot(context);
  const second = relay.snapshot(context);
  assert.equal(first.cost?.amount, 1.25);
  assert.deepEqual(first.unattributed, { tokens: 55, cost: 0.25 });
  assert.deepEqual(second.providers, first.providers, 'a repeated snapshot adds nothing');
  assert.match(unattributedUsage(first.unattributed), /55 tokens/);
  assert.equal(unattributedUsage(undefined), '');
});

test('the title request reports the usage of the model that served it exactly once', async () => {
  const reported: unknown[] = [];
  const model = { provider: 'p', id: 'm' };
  const ctx = { model, modelRegistry: { complete: async () => ({ content: [{ type: 'text', text: 'A title' }], usage: usage(7, 0.01) }) } } as never;
  assert.equal(await inferTitle(ctx, 'prompt', 1000, record => reported.push(record)), 'A title');
  assert.deepEqual(reported, [{ kind: 'title', provider: 'p', model: 'm', usage: usage(7, 0.01) }]);
});
