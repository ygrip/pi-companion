import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { ProviderUsage, UsageWindow } from './protocol.js';
const object = (v: unknown): Record<string, unknown> => v && typeof v === 'object' ? v as Record<string, unknown> : {};
const window = (used: unknown, reset: unknown): UsageWindow | undefined => {
  if (typeof used !== 'number' || !Number.isFinite(used) || used < 0 || used > 100) return;
  const date = typeof reset === 'number' ? new Date(reset * 1000) : typeof reset === 'string' ? new Date(reset) : undefined;
  return { usedPercent: used, ...(date && Number.isFinite(date.getTime()) ? { resetsAt: date.toISOString() } : {}) };
};
export function parseProviderQuota(provider: string, value: unknown, now = Date.now()): Pick<ProviderUsage, 'weekly' | 'fiveHour'> {
  const body = object(value);
  if (provider === 'anthropic') return {
    weekly: window(object(body.seven_day).utilization, object(body.seven_day).resets_at),
    fiveHour: window(object(body.five_hour).utilization, object(body.five_hour).resets_at)
  };
  const quota: Pick<ProviderUsage, 'weekly' | 'fiveHour'> = {};
  if (provider !== 'openai-codex') return quota;
  const rate = object(body.rate_limit);
  for (const [raw, fallback] of [[rate.primary_window, 'fiveHour'], [rate.secondary_window, 'weekly']] as const) {
    const item = object(raw);
    const seconds = item.limit_window_seconds;
    // Slots may swap, and a daily/model-specific limit is not a five-hour allowance.
    const key = seconds === 18000 ? 'fiveHour' : seconds === 604800 ? 'weekly' : seconds == null ? fallback : undefined;
    if (!key) continue;
    const after = item.reset_after_seconds;
    const reset = item.reset_at ?? (typeof after === 'number' && Number.isFinite(after) && after >= 0 ? now / 1000 + after : undefined);
    const parsed = window(item.used_percent, reset);
    if (parsed) quota[key] = parsed;
  }
  return quota;
}

export type QuotaRefreshResult = { status: 'updated' | 'cooldown' | 'unavailable' | 'failed'; retryAt?: string };
type UsageModel = ReturnType<ExtensionContext['modelRegistry']['getAvailable']>[number];
type QuotaProvider = 'openai-codex' | 'anthropic';
type Result = { status: QuotaRefreshResult['status']; next?: number };
const automaticInterval = 300_000;
const manualInterval = 30_000;

function unlessAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    void work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

/** Read the selected Pi OAuth accounts' quota metadata, never a model endpoint. */
export class ProviderQuotaPoller {
  private pending = new Map<QuotaProvider, Promise<Result>>();
  private next = new Map<QuotaProvider, { automatic: number; manual: number; backoff: number }>();
  private failures = new Map<QuotaProvider, number>();
  private stopped = false;
  private controllers = new Set<AbortController>();

  constructor(private publish: (value: unknown) => void, private now = Date.now) {}

  stop() { this.stopped = true; for (const controller of this.controllers) controller.abort(); }

  async refresh(ctx: ExtensionContext, options?: { manual?: boolean }): Promise<QuotaRefreshResult> {
    if (this.stopped || process.env.PI_COMPANION_QUOTAS === '0') return { status: 'unavailable' };
    let available: UsageModel[];
    try { available = ctx.modelRegistry?.getAvailable?.() ?? []; } catch { return { status: 'unavailable' }; }
    const results = await Promise.all((['openai-codex', 'anthropic'] as const).map(provider => {
      try {
        // If Pi has selected a model for this provider, respect its auth mode.
        // Do not silently switch to a different provider model's OAuth account.
        const model = ctx.model?.provider === provider ? ctx.model
          : available.find(item => item.provider === provider && ctx.modelRegistry.isUsingOAuth(item));
        if (!model || !ctx.modelRegistry.isUsingOAuth(model)) return { status: 'unavailable' } as const;
        return this.check(ctx, provider, model, options?.manual === true);
      } catch {
        return { status: 'unavailable' } as const;
      }
    }));
    if (this.stopped) return { status: 'unavailable' };
    if (results.some(result => result.status === 'updated')) return { status: 'updated' };
    if (results.some(result => result.status === 'failed')) return { status: 'failed' };
    const deadlines = results.flatMap(result => 'next' in result && typeof result.next === 'number' ? [result.next] : []);
    return deadlines.length ? { status: 'cooldown', retryAt: new Date(Math.min(...deadlines)).toISOString() } : { status: 'unavailable' };
  }

  private check(ctx: ExtensionContext, provider: QuotaProvider, model: UsageModel, manual: boolean): Promise<Result> {
    const pending = this.pending.get(provider);
    if (pending) return pending;
    const now = this.now();
    const window = this.next.get(provider);
    const next = Math.max(window?.[manual ? 'manual' : 'automatic'] ?? 0, window?.backoff ?? 0);
    if (now < next) return Promise.resolve({ status: 'cooldown', next });
    this.next.set(provider, { automatic: now + automaticInterval, manual: now + manualInterval, backoff: 0 });
    const request = this.fetchUsage(ctx, provider, model).finally(() => { this.pending.delete(provider); });
    this.pending.set(provider, request);
    return request;
  }

  private async fetchUsage(ctx: ExtensionContext, provider: QuotaProvider, model: UsageModel): Promise<Result> {
    const controller = new AbortController();
    this.controllers.add(controller);
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8_000)]);
    try {
      const auth = await unlessAborted(ctx.modelRegistry.getApiKeyAndHeaders(model), signal);
      if (!auth.ok || !auth.apiKey || signal.aborted) return { status: 'unavailable' };
      const headers: Record<string, string> = { Authorization: 'Bearer ' + auth.apiKey, Accept: 'application/json' };
      let url = 'https://api.anthropic.com/api/oauth/usage';
      if (provider === 'openai-codex') {
        const payload = JSON.parse(Buffer.from(auth.apiKey.split('.')[1] ?? '', 'base64url').toString('utf8'));
        const id = object(payload['https://api.openai.com/auth']).chatgpt_account_id;
        if (typeof id !== 'string' || !id) return { status: 'unavailable' };
        headers['ChatGPT-Account-Id'] = id;
        url = 'https://chatgpt.com/backend-api/wham/usage';
      } else headers['anthropic-beta'] = 'oauth-2025-04-20';
      const response = await fetch(url, { headers, signal, redirect: 'error' });
      if (!response.ok) throw new Error('quota lookup failed');
      const quota = parseProviderQuota(provider, await response.json(), this.now());
      if (signal.aborted || this.stopped) return { status: 'unavailable' };
      this.failures.delete(provider);
      if (!quota.weekly && !quota.fiveHour) return { status: 'unavailable' };
      this.publish({ source: 'Companion subscription limits', providers: [{ provider, ...quota, updatedAt: new Date(this.now()).toISOString() }] });
      return { status: 'updated' };
    } catch {
      if (this.stopped) return { status: 'unavailable' };
      // Never forward response bodies or authentication data. Back off even for manual refreshes.
      const failures = Math.min(6, (this.failures.get(provider) ?? 0) + 1);
      this.failures.set(provider, failures);
      const scheduled = this.next.get(provider);
      if (scheduled) scheduled.backoff = this.now() + Math.min(1_800_000, automaticInterval * 2 ** failures);
      return { status: 'failed' };
    } finally { this.controllers.delete(controller); }
  }
}

export function providerError(value: unknown): { provider: string; title: string; message: string } | undefined {
  const raw = object(value);
  if (raw.role !== 'assistant' || raw.stopReason !== 'error') return;
  const text = typeof raw.errorMessage === 'string' ? raw.errorMessage : '';
  const provider = typeof raw.provider === 'string' ? raw.provider : 'Provider';
  const quota = /quota|usage.limit|credit|billing|insufficient_quota|exhausted/i.test(text);
  const rate = /rate.limit|429|too many requests/i.test(text);
  const auth = /401|403|unauthori[sz]ed|authentication|invalid.api.key/i.test(text);
  return { provider, title: quota ? 'Provider quota exhausted' : rate ? 'Provider rate limit' : auth ? 'Provider authentication failed' : 'Provider request failed',
    message: quota ? 'The provider reports that your usage allowance or credits are exhausted. Check your plan or wait for the limit to reset, then retry or switch provider.' : rate ? 'The provider is limiting requests. Wait before retrying, or switch provider. Pi may retry automatically.' : auth ? 'Your provider login or credentials were rejected. Reauthenticate in Pi, then retry.' : 'The provider could not complete this request. Check the Pi terminal for details, then retry or switch provider.' };
}
