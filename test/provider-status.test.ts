import test from 'node:test';
import assert from 'node:assert/strict';
import { parseProviderQuota, providerError, ProviderQuotaPoller } from '../src/provider-status.ts';
import { TelemetryRelay } from '../src/telemetry.ts';
import { reduceBridgeMessage } from '../ui/src/lib/activity.ts';

test('Codex windows are classified by duration, not slot; Anthropic percentages remain percentages', () => {
  const quota = parseProviderQuota('openai-codex', { rate_limit: { primary_window: { used_percent: 92, limit_window_seconds: 604800 }, secondary_window: { used_percent: 12, limit_window_seconds: 18000 } } });
  assert.equal(quota.weekly?.usedPercent, 92); assert.equal(quota.fiveHour?.usedPercent, 12);
  const anthropic = parseProviderQuota('anthropic', { seven_day: { utilization: 7 }, five_hour: { utilization: 15, resets_at: '2026-10-10T12:00:00Z' } });
  assert.equal(anthropic.weekly?.usedPercent, 7); assert.equal(anthropic.fiveHour?.usedPercent, 15);
});

test('Codex retains real five-hour percentages and relative reset times without fabricating missing windows', () => {
  const now = Date.parse('2026-10-07T10:00:00Z');
  const fiveHour = parseProviderQuota('openai-codex', { rate_limit: {
    primary_window: { used_percent: 0, limit_window_seconds: 18000, reset_after_seconds: 7200 },
    secondary_window: { used_percent: 16, limit_window_seconds: 604800 }
  } }, now);
  assert.equal(fiveHour.fiveHour?.usedPercent, 0);
  assert.equal(fiveHour.fiveHour?.resetsAt, '2026-10-07T12:00:00.000Z');
  assert.equal(fiveHour.weekly?.usedPercent, 16);
  const weeklyOnly = parseProviderQuota('openai-codex', { rate_limit: {
    primary_window: { used_percent: 16, limit_window_seconds: 604800 }, secondary_window: null
  } }, now);
  assert.equal(weeklyOnly.fiveHour, undefined);
  assert.equal(weeklyOnly.weekly?.usedPercent, 16);
  assert.deepEqual(parseProviderQuota('openai-codex', { rate_limit: {
    primary_window: { used_percent: 30, limit_window_seconds: 86400 }
  } }), {}, 'daily limits must not be mislabeled as five-hour limits');
});

test('quota poller resolves each OAuth provider independently and never publishes credentials', async () => {
  const original = globalThis.fetch;
  const reports: unknown[] = [];
  const requests: string[] = [];
  const poller = new ProviderQuotaPoller(value => reports.push(value));
  const token = 'header.' + Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'account' } })).toString('base64url') + '.signature';
  const ctx: any = { modelRegistry: {
    getAvailable: () => [{ provider: 'openai-codex' }, { provider: 'anthropic' }], isUsingOAuth: () => true,
    getApiKeyAndHeaders: async (model: any) => ({ ok: true, apiKey: model.provider === 'openai-codex' ? token : 'private-anthropic-token' })
  } };
  globalThis.fetch = async url => {
    requests.push(String(url));
    return new Response(JSON.stringify(String(url).includes('wham') ? { rate_limit: { primary_window: { used_percent: 25, limit_window_seconds: 604800 } } } : { five_hour: { utilization: 42 } }));
  };
  try {
    await poller.refresh(ctx); await poller.refresh(ctx);
    assert.equal(requests.length, 2); assert.equal(reports.length, 2);
    assert.ok(!JSON.stringify(reports).includes(token));
    assert.ok(!JSON.stringify(reports).includes('private-anthropic-token'));
  } finally { poller.stop(); globalThis.fetch = original; }
});

test('provider errors become readable replayable feed entries without leaking raw payloads', () => {
  for (const [errorMessage, title] of [['429 too many requests', 'Provider rate limit'], ['insufficient_quota token=private', 'Provider quota exhausted'], ['401 unauthorized', 'Provider authentication failed']]) {
    const failure = providerError({ role: 'assistant', provider: 'anthropic', stopReason: 'error', errorMessage });
    assert.equal(failure?.title, title);
    assert.ok(!failure?.message.includes('private'));
    const entries = reduceBridgeMessage([], { type: 'event', event: 'provider.error', payload: failure });
    assert.equal(entries[0].kind, 'error'); assert.ok(entries[0].title.includes('anthropic'));
  }
  assert.equal(providerError({ role: 'assistant', stopReason: 'stop' }), undefined);
});

test('pi-jar JSON quota statuses retain separate providers', () => {
  const relay = new TelemetryRelay();
  relay.status('pi-jar.quota.openai-codex', JSON.stringify({ expiresAt: Date.now() + 290000, week: { used: 92 } }));
  relay.status('pi-jar.quota.anthropic', JSON.stringify({ expiresAt: Date.now() + 290000, fiveHour: { used: 8 } }));
  const providers = relay.snapshot(undefined).providers!;
  assert.equal(providers.find(p => p.provider === 'openai-codex')?.weekly?.usedPercent, 92);
  assert.equal(providers.find(p => p.provider === 'anthropic')?.fiveHour?.usedPercent, 8);
});


test('manual refresh coalesces in flight, bypasses the automatic cache only when eligible, and respects failure backoff', async () => {
  const original = globalThis.fetch;
  const reports: unknown[] = [];
  let now = Date.parse('2026-10-07T10:00:00Z');
  const configuredOAuth = { provider: 'anthropic', id: 'selected-model' };
  const other = { provider: 'anthropic', id: 'other-model' };
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let fail = false;
  let count = 0;
  const ctx: any = { model: configuredOAuth, modelRegistry: {
    getAvailable: () => [other, configuredOAuth],
    isUsingOAuth: () => true,
    getApiKeyAndHeaders: async (model: unknown) => {
      assert.equal(model, configuredOAuth);
      return { ok: true, apiKey: 'private-test-token', headers: { 'x-account-secret': 'must-not-forward' } };
    },
  } };
  globalThis.fetch = async (url, init) => {
    count += 1;
    assert.equal(url, 'https://api.anthropic.com/api/oauth/usage');
    assert.equal(init?.redirect, 'error');
    assert.equal(new Headers(init?.headers).has('x-account-secret'), false);
    await gate;
    return new Response(JSON.stringify(fail ? { private: 'provider diagnostics' } : { five_hour: { utilization: 42 } }), { status: fail ? 429 : 200 });
  };
  const poller = new ProviderQuotaPoller(value => reports.push(value), () => now);
  try {
    const background = poller.refresh(ctx);
    const manual = poller.refresh(ctx, { manual: true });
    release();
    assert.deepEqual(await background, { status: 'updated' });
    assert.deepEqual(await manual, { status: 'updated' });
    assert.equal(count, 1);
    assert.deepEqual(await poller.refresh(ctx, { manual: true }), { status: 'cooldown', retryAt: '2026-10-07T10:00:30.000Z' });
    now += 31_000;
    assert.equal((await poller.refresh(ctx)).status, 'cooldown');
    assert.deepEqual(await poller.refresh(ctx, { manual: true }), { status: 'updated' });
    assert.equal(count, 2);
    fail = true;
    now += 31_000;
    assert.deepEqual(await poller.refresh(ctx, { manual: true }), { status: 'failed' });
    now += 31_000;
    assert.deepEqual(await poller.refresh(ctx, { manual: true }), { status: 'cooldown', retryAt: '2026-10-07T10:11:02.000Z' });
    assert.equal(count, 3);
    assert.equal(reports.length, 2, 'failed refresh never overwrites saved quota');
    assert.ok(!JSON.stringify(reports).includes('private'));
  } finally { poller.stop(); globalThis.fetch = original; }
});

test('quota refresh does not substitute another model for the selected model’s non-OAuth auth', async () => {
  const selected = { provider: 'anthropic', id: 'api-key-model' };
  const other = { provider: 'anthropic', id: 'oauth-model' };
  const ctx: any = { model: selected, modelRegistry: {
    getAvailable: () => [other, selected],
    isUsingOAuth: (model: unknown) => model === other,
    getApiKeyAndHeaders: async () => assert.fail('must not read alternate credentials'),
  } };
  const poller = new ProviderQuotaPoller(() => assert.fail('must not publish alternate quota'));
  try {
    assert.deepEqual(await poller.refresh(ctx, { manual: true }), { status: 'unavailable' });
  } finally { poller.stop(); }
});

test('stopping the Pi session aborts its quota request and discards a late result', async () => {
  const original = globalThis.fetch;
  let started!: (signal: AbortSignal) => void;
  const sent = new Promise<AbortSignal>(resolve => { started = resolve; });
  let respond!: (response: Response) => void;
  const response = new Promise<Response>(resolve => { respond = resolve; });
  const model = { provider: 'anthropic', id: 'selected' };
  const ctx: any = { model, modelRegistry: {
    getAvailable: () => [model], isUsingOAuth: () => true,
    getApiKeyAndHeaders: async () => ({ ok: true, apiKey: 'test-only' }),
  } };
  const poller = new ProviderQuotaPoller(() => assert.fail('must not publish quota to a closed Pi session'));
  globalThis.fetch = async (_url, init) => {
    assert.ok(init?.signal);
    started(init.signal);
    return response;
  };
  try {
    const refresh = poller.refresh(ctx, { manual: true });
    const signal = await sent;
    poller.stop();
    assert.equal(signal.aborted, true);
    respond(Response.json({ five_hour: { utilization: 42 } }));
    assert.deepEqual(await refresh, { status: 'unavailable' });
    assert.deepEqual(await poller.refresh(ctx, { manual: true }), { status: 'unavailable' });
  } finally { poller.stop(); globalThis.fetch = original; }
});
