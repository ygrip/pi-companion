import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { compileModule } from 'svelte/compiler';
import ts from 'typescript';

const dataModule = (source: string) => 'data:text/javascript;base64,' + Buffer.from(source).toString('base64');
function runeModule(path: string, suffix = '') {
  const source = ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8') + suffix, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }
  }).outputText;
  return compileModule(source, { filename: path, generate: 'client' }).js.code
    .replaceAll("'svelte/internal/client'", JSON.stringify(import.meta.resolve('svelte/internal/client')));
}
const toast = dataModule(runeModule('../ui/src/lib/toast.svelte.ts'));
const source = runeModule('../ui/src/lib/companion.svelte.ts', '\nexport { Companion };')
  .replaceAll("'./connection.ts'", JSON.stringify(new URL('../ui/src/lib/connection.ts', import.meta.url).href))
  .replaceAll("'./activity.ts'", JSON.stringify(new URL('../ui/src/lib/activity.ts', import.meta.url).href))
  .replaceAll("'./format.ts'", JSON.stringify(new URL('../ui/src/lib/format.ts', import.meta.url).href))
  .replaceAll("'./usage.ts'", JSON.stringify(new URL('../ui/src/lib/usage.ts', import.meta.url).href))
  .replaceAll("'./workspace-connection.ts'", JSON.stringify(new URL('../ui/src/lib/workspace-connection.ts', import.meta.url).href))
  .replaceAll("'./outbox.ts'", JSON.stringify(new URL('../ui/src/lib/outbox.ts', import.meta.url).href))
  .replaceAll("'./toast.svelte.ts'", JSON.stringify(toast));

test('actual connection store preserves pairing/drafts safety and handles recovery, stale sockets and revocation', async () => {
  const keys = ['navigator', 'location', 'localStorage', 'WebSocket', 'fetch', 'setTimeout', 'clearTimeout'] as const;
  const descriptors = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const storage = new Map([['piCompanionDeviceToken', 'device-token']]);
  const timers = new Map<number, () => void>();
  let timerId = 0;
  let fail = true;
  let acceptUpload = false;
  let uploadPosts = 0;
  const acceptedFile = { id: 'upload-one', name: 'note.txt', path: '/tmp/session/upload-one', size: 4, mime: 'text/plain', createdAt: '2026-10-07T12:00:00Z' };
  const savedUsage = { id: 'archived', status: 'stopped', remoteEnabled: true, telemetry: { providers: [{ provider: 'openai-codex', updatedAt: '2026-10-07T12:00:00Z', weekly: { usedPercent: 16 } }] } };
  const sockets: FakeSocket[] = [];
  class FakeSocket {
    static OPEN = 1;
    readyState = 0;
    onopen?: () => void;
    onclose?: (event: { code: number }) => void;
    onmessage?: (event: { data: string }) => void;
    frames: string[] = [];
    constructor() { sockets.push(this); }
    close(code = 1000) { this.readyState = 3; this.onclose?.({ code }); }
    send(data: string) { this.frames.push(data); }
    open() { this.readyState = 1; this.onopen?.(); }
  }
  const globals = {
    navigator: { onLine: true }, location: { protocol: 'https:', host: 'workspace.example' },
    localStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value), removeItem: (key: string) => storage.delete(key) },
    WebSocket: FakeSocket,
    fetch: async (path: string, init?: RequestInit) => {
      if (path === '/api/pairing/claim') return new Response('Invalid invitation code', { status: 401 });
      if (acceptUpload && init?.method === 'POST' && path.endsWith('/files')) { uploadPosts++; return Response.json(acceptedFile); }
      if (fail) return new Response('<html>tunnel down</html>', { status: 530 });
      if (path === '/api/context') return Response.json({ remote: true, version: '0.2.2' });
      return Response.json({ sessions: [], devices: [], usageSnapshots: [savedUsage] });
    },
    setTimeout: (callback: () => void) => { timers.set(++timerId, callback); return timerId; },
    clearTimeout: (id: number) => timers.delete(id)
  };
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, value });
  const tick = () => new Promise(resolve => setImmediate(resolve));
  try {
    const { Companion } = await import(dataModule(source));
    const store = new Companion();
    await store.boot();
    assert.match(store.bootError, /HTTP 530/);
    assert.equal(store.connection, 'offline');
    assert.equal(storage.get('piCompanionDeviceToken'), 'device-token');
    assert.equal(sockets.length, 0);
    fail = false;
    store.reconnect();
    await tick();
    sockets[0].open();
    await tick();
    assert.equal(store.connection, 'online');
    assert.equal(store.connectionError, '');
    assert.equal(store.token, 'device-token');
    assert.equal(store.sessions.length, 0);
    assert.equal(store.usageSnapshots[0].telemetry.providers[0].weekly.usedPercent, 16, 'saved reports hydrate without any live sessions');

    fail = true;
    sockets[0].close(1011);
    await tick();
    assert.match(store.connectionError, /HTTP 530/);
    assert.equal(store.prompt('session', 'keep this draft', false), false);
    assert.equal(sockets[0].frames.length, 0);
    assert.equal(storage.get('piCompanionDeviceToken'), 'device-token');
    fail = false;
    store.reconnect();
    await tick();
    const replacement = sockets.at(-1)!;
    sockets[0].onopen?.(); // Late event from old socket must not mark the new one online.
    assert.equal(store.connection, 'connecting');
    replacement.open();
    await tick();
    assert.equal(store.connection, 'online');
    replacement.onmessage?.({ data: JSON.stringify({ type: 'session.register', session: { id: 'workspace', remoteEnabled: true, status: 'idle' } }) });
    assert.equal(store.requestDiff('workspace', false), true, 'first request has no previous diff');
    const first = JSON.parse(replacement.frames.at(-1)!).command.requestId;
    assert.equal(store.requestDiff('workspace', true, '/repo/worktree'), true);
    const second = JSON.parse(replacement.frames.at(-1)!).command.requestId;
    const diffReply = (requestId: string, diff: string) => replacement.onmessage?.({ data: JSON.stringify({ type: 'bridge.event', sessionId: 'workspace', message: { type: 'git.diff', requestId, staged: true, diff, worktree: '/repo/worktree' } }) });
    diffReply(first, 'old response');
    assert.equal(store.diffs.workspace.loading, true, 'superseded responses cannot replace the current selection');
    diffReply(second, 'current response');
    diffReply(second, 'repeated response');
    diffReply('never-asked', 'another tab');
    assert.equal(store.diffs.workspace.text, 'current response');
    assert.equal(store.diffs.workspace.loading, false);
    replacement.onmessage?.({ data: JSON.stringify({ type: 'session.update', sessionId: 'archived', patch: { remoteEnabled: false } }) });
    assert.equal(store.usageSnapshots.length, 0, 'revocation removes cached reports even if the session is no longer live');

    await assert.rejects(store.claim({ code: 'bad-code' }, 'Phone'), /Invalid invitation/);
    assert.equal(storage.get('piCompanionDeviceToken'), 'device-token', 'bad invite is not credential revocation');
    acceptUpload = true;
    fail = true; // POST succeeds, but the following files refresh loses the tunnel.
    const uploaded = await store.upload('session', new File(['note'], 'note.txt', { type: 'text/plain' }));
    await tick();
    assert.equal(uploaded.id, 'upload-one');
    assert.equal(store.files.session[0].id, 'upload-one');
    assert.equal(uploadPosts, 1, 'accepted uploads are not repeated after a failed refresh');
    fail = false;
    store.reconnect();
    sockets.at(-1)!.open();
    await tick();
    sockets.at(-1)!.close(4001);
    assert.equal(store.connection, 'disconnected');
    assert.equal(timers.size, 0, 'computer disconnect must not leave auto-retry timers');
    store.reconnect();
    sockets.at(-1)!.open();
    await tick();
    sockets.at(-1)!.close(4003);
    assert.equal(store.connection, 'revoked');
    assert.equal(store.usageSnapshots.length, 0);
    assert.equal(storage.has('piCompanionDeviceToken'), false);
    assert.equal(timers.size, 0);
  } finally {
    for (const key of keys) {
      const descriptor = descriptors.get(key);
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

test('session refresh replays newer websocket changes without repeated notifications', async () => {
  const { Companion } = await import(dataModule(source));
  const store = new Companion();
  const saved = { id: 's', status: 'idle', remoteEnabled: true, connectedAt: '2026-12-05T10:00:00Z' };
  store.sessions = [saved];
  let response!: (data: unknown) => void;
  store.request = () => new Promise(resolve => { response = resolve; });
  let notifications = 0;
  store.onSessionChange = () => { notifications++; };
  const first = store.refreshSessions();
  assert.equal(store.refreshSessions(), first, 'overlapping resyncs coalesce');
  store.handle({ type: 'session.update', sessionId: 's', patch: { status: 'active', asks: [{ requestId: 'new' }] } });
  store.handle({ type: 'session.removed', sessionId: 'old' });
  response({ sessions: [saved, { ...saved, id: 'old' }] });
  await first;
  assert.equal(store.session('s').status, 'active');
  assert.equal(store.pendingAsks('s'), 1);
  assert.equal(store.session('old'), null);
  assert.equal(notifications, 1);
});

test('history failure preserves buffered live Activity and late history cannot restore an archived feed', async () => {
  const { Companion } = await import(dataModule(source));
  const store = new Companion();
  let finish!: (result: unknown) => void;
  let fail!: (error: Error) => void;
  store.request = () => new Promise((resolve, reject) => { finish = resolve; fail = reject; });
  const frame = (seq: number, delta: string) => ({ type: 'event', event: 'assistant.delta', seq, payload: { kind: 'text', delta } });
  const pending = store.loadActivity('s');
  store.handleBridge('s', frame(1, 'First.'));
  fail(new Error('HTTP 500'));
  await assert.rejects(pending, /HTTP 500/);
  store.handleBridge('s', frame(2, ' Second.'));
  assert.equal(store.activity.s[0].body, 'First. Second.');
  const late = store.loadActivity('s');
  store.handle({ type: 'session.removed', sessionId: 's' });
  finish({ seq: 2, messages: [frame(2, 'Stale')] });
  await late;
  assert.equal(store.activity.s, undefined);
});

test('composer only accepts matching final Pi receipts, never a queued server acknowledgement', async () => {
  const { Companion } = await import(dataModule(source));
  const store = new Companion();
  store.sessions = [{ id: 's', status: 'idle', remoteEnabled: true }];
  store.connection = 'online';
  let sent: any;
  store.live.send = (data: string) => { sent = JSON.parse(data); return true; };
  let done = false;
  const pending = store.submitCommand('s', { type: 'prompt', text: 'Keep draft until confirmed' });
  void pending.then(() => { done = true; });
  assert.equal(sent.command.type, 'prompt');
  const requestId = sent.requestId;
  assert.equal(typeof requestId, 'string');
  store.handle({ type: 'command.receipt', sessionId: 's', requestId, status: 'queued' });
  store.handleBridge('different', { type: 'event', event: 'command.result', payload: { requestId, status: 'accepted' } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(done, false);
  store.handleBridge('s', { type: 'event', event: 'command.result', payload: { requestId, status: 'accepted' } });
  assert.equal((await pending).status, 'accepted');

  const rejected = store.submitCommand('s', { type: 'plan', text: 'Draft' });
  store.handle({ type: 'command.receipt', sessionId: 's', requestId: sent.requestId, status: 'rejected', message: 'Pi bridge offline' });
  assert.deepEqual(await rejected, { status: 'rejected', message: 'Pi bridge offline' });
  const uncertain = store.submitCommand('s', { type: 'steer', text: 'Draft' });
  store.finishPendingCommands();
  assert.equal((await uncertain).status, 'unknown');
  store.handleBridge('s', { type: 'event', event: 'quota.refresh.result', payload: { requestId: 'q', status: 'cooldown', retryAt: 'later' } });
  assert.deepEqual(store.quotaRefreshResult('s', 'q'), { requestId: 'q', status: 'cooldown', retryAt: 'later' });
  assert.equal(store.activity.s, undefined, 'control responses do not enter Activity');
});

test('a sent message leaves the composer at once and its progress is tracked until Pi takes it', async () => {
  const { Companion } = await import(dataModule(source));
  const store = new Companion();
  store.sessions = [{ id: 's', status: 'active', remoteEnabled: true }];
  store.connection = 'online';
  const sent: any[] = [];
  store.live.send = (data: string) => { sent.push(JSON.parse(data)); return true; };
  assert.equal(store.sendMessage('s', 'change course', 'steer'), true);
  assert.equal(store.sendMessage('s', 'change course', 'steer'), true);
  const [first, second] = sent.map(frame => frame.requestId);
  assert.notEqual(first, second);
  store.handle({ type: 'command.receipt', sessionId: 's', requestId: first, status: 'queued' });
  store.handle({ type: 'session.update', sessionId: 's', patch: { submissions: [{ id: first, status: 'queued' }] } });
  store.handleBridge('s', { type: 'event', event: 'command.result', payload: { requestId: first, status: 'accepted' } });
  assert.deepEqual(store.outbox.map((item: any) => item.status), ['queued', 'sending']);
  store.handle({ type: 'session.update', sessionId: 's', patch: { submissions: [{ id: first, status: 'observed' }, { id: second, status: 'cancelled', message: 'stopped' }] } });
  assert.deepEqual(store.outbox.map((item: any) => [item.id, item.status]), [[second, 'cancelled']]);
  store.connection = 'offline';
  assert.equal(store.sendMessage('s', 'later', 'followUp'), false);
});

test('git.diff errors are recorded inline without repeating error toasts', async () => {
  const { Companion } = await import(dataModule(source));
  const { toasts } = await import(toast);
  const store = new Companion();
  const before = toasts.items.length;
  store.diffRequests.set('s', 'request-1');
  store.handleBridge('s', { type: 'git.diff', requestId: 'request-1', staged: false, error: 'Not a Git repository.' });
  assert.equal(store.diffs.s.error, 'Not a Git repository.');
  assert.equal(store.diffs.s.loading, false);
  assert.equal(toasts.items.length, before);
});

test('full outbox refuses the 31st send before touching the socket and keeps the oldest rejected draft', async () => {
  const { Companion } = await import(dataModule(source));
  const store = new Companion();
  store.sessions = [{ id: 's', status: 'idle', remoteEnabled: true }];
  store.connection = 'online';
  const sent: any[] = [];
  store.live.send = (data: string) => { sent.push(JSON.parse(data)); return true; };
  for (let index = 0; index < 30; index++) {
    assert.equal(store.sendMessage('s', `draft ${index}`, 'followUp'), true);
    const id = sent.at(-1).requestId;
    store.handle({ type: 'command.receipt', sessionId: 's', requestId: id, status: 'rejected', message: 'busy' });
  }
  const oldestId = store.outbox[0].id;
  assert.equal(store.outbox.length, 30);
  assert.equal(store.sendMessage('s', 'draft 30', 'followUp'), false);
  assert.equal(sent.length, 30);
  assert.equal(store.outbox.length, 30);
  assert.equal(store.outbox[0].id, oldestId);

  store.dismissMessage(store.outbox[29].id);
  store.live.send = () => false;
  assert.equal(store.sendMessage('s', 'socket failed', 'followUp'), false);
  assert.equal(store.outbox.length, 29);
});

test('reconnect reconciles late observed receipts for timed-out unconfirmed messages without resending', async () => {
  const { Companion } = await import(dataModule(source));
  const store = new Companion();
  store.sessions = [{ id: 's', status: 'idle', remoteEnabled: true }];
  store.connection = 'online';
  const sent: any[] = [];
  store.live.send = (data: string) => { sent.push(JSON.parse(data)); return true; };

  assert.equal(store.sendMessage('s', 'deliver while offline', 'followUp'), true);
  const requestId = sent[0].requestId;
  assert.equal(sent.length, 1);

  // Disconnect before any receipt arrives, then timeout marks the entry unconfirmed.
  store.connection = 'offline';
  store.expireSending(requestId);
  assert.deepEqual(store.outbox.map((entry: any) => [entry.id, entry.status]), [[requestId, 'unconfirmed']]);

  // Delivery completes on the computer while this browser is offline.
  const queried: string[] = [];
  store.request = async (path: string) => {
    queried.push(path);
    return [{ requestId, status: 'observed' }];
  };

  // Reconnect reconciles unconfirmed entries against daemon receipts and never resends.
  store.connection = 'online';
  await store.reconcileOutbox();
  assert.deepEqual(queried, ['/api/sessions/s/submissions']);
  assert.deepEqual(store.outbox, []);
  assert.equal(sent.length, 1);
});
