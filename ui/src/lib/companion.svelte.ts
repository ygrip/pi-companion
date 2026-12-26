import { reduceBridgeMessage, replayActivity, type ActivityEntry } from './activity.ts';
import { addPending, applyAccepted, applyDelivery, hasOutboxCapacity, needsReconcile, reconcile, removePending, restorePending, type DeliverAs, type Delivery, type PendingMessage } from './outbox.ts';
import { sortSessions } from './format.ts';
import { retainUsageSnapshots, type UsageSnapshot } from './usage.ts';
import { toasts } from './toast.svelte.ts';
import { LiveConnection, type Connection } from './connection.ts';
export type { Connection } from './connection.ts';
import { ApiError, WorkspaceConnectionError, unreachableMessage, workspaceRequest } from './workspace-connection.ts';
export { ApiError } from './workspace-connection.ts';
import type { AskAnswers, AskRequest, Diff, PairedDevice, Pairing, Session, SettingsResponse, Settings, TempFile } from './types.ts';

/**
 * Single live connection to the daemon, shared by every page.
 *
 * - `connecting` / `online` / `offline`: normal socket lifecycle, with backoff reconnects.
 * - `disconnected`: the computer ended this device's connection (close 4001). The device is
 *   still paired; it reconnects only when the user asks.
 * - `revoked`: the computer removed this device (close 4003 or HTTP 401). The stored
 *   credential is deleted and the device must pair again.
 */
const TOKEN_KEY = 'piCompanionDeviceToken';

export type DiffRequestOptions = { reveal?: string; committed?: boolean };
type SessionDelta =
  | { type: 'usage.snapshot'; session: UsageSnapshot }
  | { type: 'session.register'; session: Session }
  | { type: 'session.removed'; sessionId: string }
  | { type: 'session.update'; sessionId: string; patch?: Partial<Session> };
export type CommandOutcome = { status: 'accepted' | 'rejected' | 'unknown'; message?: string };
export type QuotaRefreshResult = { requestId: string; status: 'updated' | 'cooldown' | 'unavailable' | 'failed'; retryAt?: string };
type UploadPolicy = { maxUploadMb: number; allowedUploadTypes: string[] };

const OUTBOX_KEY = 'piCompanionOutbox';

function newRequestId() {
  // randomUUID is restricted to secure contexts; Companion also serves a
  // user-controlled LAN workspace over plain HTTP.
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
}

function optionalText(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  return undefined;
}

class Companion {
  booted = $state(false);
  bootError = $state('');
  connectionError = $state('');
  uploadPolicy = $state<UploadPolicy>({ maxUploadMb: 25, allowedUploadTypes: [] });
  remote = $state(false);
  version = $state('');
  token = $state<string | null>(null);
  connection = $state<Connection>('connecting');

  sessions = $state<Session[]>([]);
  usageSnapshots = $state<UsageSnapshot[]>([]);
  devices = $state<PairedDevice[]>([]);
  // Per-session live data. Raw state + reassignment keeps streaming cheap.
  activity = $state.raw<Record<string, ActivityEntry[]>>({});
  files = $state.raw<Record<string, TempFile[]>>({});
  diffs = $state.raw<Record<string, Diff>>({});
  private quotaResults = $state.raw<Record<string, QuotaRefreshResult[]>>({});
  private diffRequests = new Map<string, string>();
  private shownBranches = new Map<string, string>();
  private diffTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private sessionRefresh?: Promise<void>;
  private sessionBuffer?: SessionDelta[];
  /** Messages sent from this tab that Pi has not confirmed; kept across a reload. */
  outbox = $state.raw<PendingMessage[]>(restorePending(globalThis.sessionStorage?.getItem(OUTBOX_KEY) ?? null));
  private pendingCommands = new Map<string, { sessionId: string; timer: ReturnType<typeof setTimeout>; resolve: (outcome: CommandOutcome) => void }>();

  private socket(url: string) {
    return this.remote ? new WebSocket(url, ['pi-companion', 'token.' + this.token]) : new WebSocket(url);
  }

  /** Control channel of a live localhost view (see LiveView.svelte). */
  liveSocket(path: string) {
    return this.socket((location.protocol === 'https:' ? 'wss:' : 'ws:') + '//' + location.host + path);
  }

  private live = new LiveConnection({
    enabled: () => this.booted && this.paired && navigator.onLine !== false,
    create: () => {
      const url = (location.protocol === 'https:' ? 'wss:' : 'ws:') + '//' + location.host + '/ws/browser';
      return this.socket(url);
    },
    state: (state) => {
      if (state === 'online') return; // Confirm the workspace snapshot before enabling commands.
      this.connectionEpoch++;
      this.sessionBuffer = undefined;
      this.sessionRefresh = undefined;
      this.finishPendingCommands();
      for (const sessionId of this.diffTimers.keys()) this.failPendingDiff(sessionId, 'Connection lost. Refresh changes to try again.');
      this.connection = state;
      if (state === 'disconnected' || state === 'revoked') {
        clearTimeout(this.retryTimer);
        this.connectionError = '';
      }
    },
    online: () => {
      const epoch = this.connectionEpoch;
      void this.refresh().then(() => {
        if (epoch !== this.connectionEpoch) return;
        this.connection = 'online';
        this.connectionError = '';
        this.retryMs = 1000;
        clearTimeout(this.retryTimer);
      }).catch(() => {});
    },
    message: (data) => { try { this.handle(JSON.parse(data)); } catch { /* ignore malformed frames */ } },
    lost: () => {
      this.connectionError ||= navigator.onLine ? 'Live updates disconnected. Retrying automatically.' : unreachableMessage(false);
      if (this.remote) void this.request('/api/sessions').catch(() => {});
    },
    revoked: () => this.forget()
  });
  /** Highest activity `seq` applied per session; live frames at or below it are replays. */
  private activitySeq = new Map<string, number>();
  /** Live frames that arrived while a session's activity log was being fetched. */
  private activityBuffer = new Map<string, any[]>();
  private connectionEpoch = 0;
  private retryMs = 1000;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private devicesTimer: ReturnType<typeof setTimeout> | undefined;
  private booting = false;

  get isAdmin() {
    return !this.remote;
  }

  get paired() {
    return !this.remote || Boolean(this.token);
  }

  session(id: string) {
    return this.sessions.find((session) => session.id === id) ?? null;
  }

  /** Pending questions per live session. They travel in the session snapshot, so late joiners see them. */
  get asks(): Record<string, AskRequest[]> {
    const result: Record<string, AskRequest[]> = {};
    for (const session of this.sessions) {
      if (session.status !== 'stopped' && session.asks?.length) result[session.id] = session.asks;
    }
    return result;
  }

  pendingAsks(id: string) {
    return this.asks[id]?.length ?? 0;
  }

  async boot() {
    if (this.booting || (this.booted && !this.bootError)) return;
    this.booting = true;
    this.connection = 'connecting';
    clearTimeout(this.retryTimer);
    try {
      const context = await workspaceRequest<{ remote: boolean; version: string; uploadPolicy?: UploadPolicy }>('/api/context');
      if (!context || typeof context.remote !== 'boolean' || typeof context.version !== 'string') {
        throw new WorkspaceConnectionError('This address is not responding as a Pi Companion workspace. Check the current tunnel URL.');
      }
      this.setUploadPolicy(context.uploadPolicy);
      this.remote = context.remote;
      this.version = context.version;
      this.token = this.remote ? localStorage.getItem(TOKEN_KEY) : null;
      this.bootError = '';
      this.connectionError = '';
      this.booted = true;
    } catch (error) {
      this.bootError = error instanceof Error ? error.message : unreachableMessage();
      this.unavailable(this.bootError);
      this.booted = true;
      return;
    } finally {
      this.booting = false;
    }
    if (!this.paired) return;
    try {
      await this.refresh();
      if (this.paired) this.connect();
    } catch { /* request() exposes connection errors and schedules recovery */ }
  }

  private scheduleRetry() {
    clearTimeout(this.retryTimer);
    if (!navigator.onLine || this.connection === 'disconnected' || this.connection === 'revoked') return;
    this.retryTimer = setTimeout(() => {
      if (this.bootError) void this.boot();
      else if (this.paired) this.connect();
    }, this.retryMs);
    this.retryMs = Math.min(this.retryMs * 2, 15_000);
  }

  private unavailable(message: string) {
    if (this.connection === 'disconnected' || this.connection === 'revoked') return;
    this.connectionError = message;
    this.connection = 'offline';
    this.connectionEpoch++;
    this.sessionBuffer = undefined;
    this.sessionRefresh = undefined;
    this.finishPendingCommands();
    this.live.stop();
    this.scheduleRetry();
  }

  networkOffline() {
    if (this.connection === 'disconnected' || this.connection === 'revoked') return;
    this.unavailable(unreachableMessage(false));
  }

  async request<T>(path: string, init: RequestInit = {}, timeoutMs?: number, responseType: 'json' | 'blob' = 'json'): Promise<T> {
    const headers = new Headers(init.headers);
    const token = this.token;
    if (this.remote && token) headers.set('authorization', 'Bearer ' + token);
    try {
      return await workspaceRequest<T>(path, { ...init, headers }, timeoutMs, responseType);
    } catch (error) {
      if (error instanceof ApiError && error.status === 401 && this.remote && this.token === token && path !== '/api/pairing/claim') this.forget();
      else if (error instanceof WorkspaceConnectionError) this.unavailable(error.message);
      else if (error instanceof ApiError && error.status === 403 && path === '/api/sessions') {
        this.unavailable('The workspace denied this connection (HTTP 403). Open the current device URL and check the daemon’s allowed origins and device permissions.');
      }
      throw error;
    }
  }

  async refresh() {
    await Promise.all([this.refreshSessions(), this.refreshDevices()]);
    void this.reconcileOutbox();
    await Promise.all([
      ...Object.keys(this.files).filter((id) => this.session(id)).map((id) => this.refreshFiles(id)),
      // Catch up on anything said while this device was offline, asleep or closed.
      ...[...this.activitySeq.keys()].filter((id) => this.session(id)).map((id) => this.loadActivity(id).catch(() => {}))
    ]);
  }

  /**
   * Load a session's recent activity from the daemon. Called when a session is opened and
   * after every (re)connect, so the feed survives reloads, closed tabs and dropped sockets.
   */
  async loadActivity(sessionId: string) {
    if (this.activityBuffer.has(sessionId)) return;
    const buffered: any[] = [];
    this.activityBuffer.set(sessionId, buffered);
    if (!this.activitySeq.has(sessionId)) this.activitySeq.set(sessionId, 0);
    try {
      const log = await this.request<{ seq: number; messages: unknown[] }>('/api/sessions/' + encodeURIComponent(sessionId) + '/activity');
      if (!log || !Array.isArray(log.messages) || this.activityBuffer.get(sessionId) !== buffered) return;
      let entries = replayActivity(log.messages);
      let seq = Number(log.seq) || 0;
      for (const message of buffered) {
        if (typeof message.seq === 'number' && message.seq <= seq) continue;
        entries = reduceBridgeMessage(entries, message);
        if (typeof message.seq === 'number') seq = message.seq;
      }
      this.activitySeq.set(sessionId, seq);
      this.activity = { ...this.activity, [sessionId]: entries };
      buffered.length = 0;
    } finally {
      if (this.activityBuffer.get(sessionId) === buffered) {
        this.activityBuffer.delete(sessionId);
        // A failed history request must not discard live data received meanwhile.
        for (const message of buffered) this.handleBridge(sessionId, message);
      }
    }
  }

  refreshSessions(): Promise<void> {
    if (this.sessionRefresh) return this.sessionRefresh;
    const buffered: SessionDelta[] = [];
    const epoch = this.connectionEpoch;
    this.sessionBuffer = buffered;
    const refresh = (async () => {
      try {
        const result = await this.request<{ sessions: Session[]; usageSnapshots?: UsageSnapshot[] }>('/api/sessions');
        if (this.sessionBuffer !== buffered || epoch !== this.connectionEpoch) return;
        if (!result || !Array.isArray(result.sessions)) {
          const error = new WorkspaceConnectionError('The workspace returned an invalid session list. Check the tunnel URL and retry.');
          this.unavailable(error.message);
          throw error;
        }
        this.sessions = sortSessions(result.sessions);
        this.usageSnapshots = retainUsageSnapshots(
          Array.isArray(result.usageSnapshots) ? result.usageSnapshots : this.usageSnapshots,
          this.sessions, this.remote
        );
        for (const message of buffered) this.applySessionDelta(message, true);
      } finally {
        if (this.sessionBuffer === buffered) {
          this.sessionBuffer = undefined;
          this.sessionRefresh = undefined;
        }
      }
    })();
    this.sessionRefresh = refresh;
    return refresh;
  }

  async refreshDevices() {
    if (!this.isAdmin) return;
    const result = await this.request<{ devices: PairedDevice[] }>('/api/devices');
    if (!result || !Array.isArray(result.devices)) {
      const error = new WorkspaceConnectionError('The workspace returned an invalid device list. Check the tunnel URL and retry.');
      this.unavailable(error.message);
      throw error;
    }
    this.devices = result.devices;
  }

  private dropSession(sessionId: string) {
    this.clearDiffTimer(sessionId);
    this.diffRequests.delete(sessionId);
    this.sessions = this.sessions.filter((session) => session.id !== sessionId);
    const { [sessionId]: _activity, ...activity } = this.activity;
    const { [sessionId]: _files, ...files } = this.files;
    const { [sessionId]: _diffs, ...diffs } = this.diffs;
    this.activity = activity;
    this.activitySeq.delete(sessionId);
    this.activityBuffer.delete(sessionId);
    const { [sessionId]: _quota, ...quotaResults } = this.quotaResults;
    this.quotaResults = quotaResults;
    this.files = files;
    this.diffs = diffs;
  }

  /** Archive only the daemon's ended-session record; never Pi's local history. */
  async archiveSession(sessionId: string) {
    const session = this.session(sessionId);
    if (!session || session.status !== 'stopped') throw new Error('Only ended sessions can be archived.');
    await this.request('/api/sessions/' + encodeURIComponent(sessionId), { method: 'DELETE' });
    this.dropSession(sessionId);
  }

  private setUploadPolicy(policy?: UploadPolicy) {
    if (!policy || !Number.isFinite(policy.maxUploadMb) || policy.maxUploadMb < 1 || policy.maxUploadMb > 100 || !Array.isArray(policy.allowedUploadTypes) || !policy.allowedUploadTypes.every((type) => typeof type === 'string')) return;
    this.uploadPolicy = { maxUploadMb: policy.maxUploadMb, allowedUploadTypes: [...policy.allowedUploadTypes] };
  }

  async refreshUploadPolicy() {
    const context = await this.request<{ uploadPolicy?: UploadPolicy }>('/api/context');
    this.setUploadPolicy(context.uploadPolicy);
    return this.uploadPolicy;
  }

  async refreshFiles(sessionId: string) {
    const result = await this.request<{ files: TempFile[] }>(
      '/api/sessions/' + encodeURIComponent(sessionId) + '/files'
    );
    if (!result || !Array.isArray(result.files)) {
      const error = new WorkspaceConnectionError('The workspace returned an invalid file list. Check the tunnel URL and retry.');
      this.unavailable(error.message);
      throw error;
    }
    this.files = { ...this.files, [sessionId]: result.files };
  }

  connect() {
    clearTimeout(this.retryTimer);
    if (!navigator.onLine) return this.networkOffline();
    this.live.start();
  }

  reconnect() {
    clearTimeout(this.retryTimer);
    this.retryMs = 1000;
    if (this.bootError || !this.booted) void this.boot();
    else this.live.reconnect();
  }

  watchConnectivity() {
    const resume = () => {
      if (document.visibilityState !== 'visible' || this.connection === 'disconnected' || this.connection === 'revoked') return;
      if (this.bootError || !this.booted || this.connection === 'offline') this.reconnect();
      else this.live.resume();
    };
    window.addEventListener('online', resume);
    window.addEventListener('pageshow', resume);
    document.addEventListener('visibilitychange', resume);
    return () => {
      window.removeEventListener('online', resume);
      window.removeEventListener('pageshow', resume);
      document.removeEventListener('visibilitychange', resume);
      this.live.stop();
      clearTimeout(this.retryTimer);
      clearTimeout(this.devicesTimer);
    };
  }

  /** Drop this device's credential (revoked or explicitly unpaired). */
  forget() {
    if (!this.remote) return;
    localStorage.removeItem(TOKEN_KEY);
    this.token = null;
    this.connection = 'revoked';
    this.connectionError = '';
    clearTimeout(this.retryTimer);
    this.live.revoke();
    this.sessions = [];
    this.usageSnapshots = [];
    this.sessionBuffer = undefined;
    this.sessionRefresh = undefined;
    this.activityBuffer.clear();
    this.activitySeq.clear();
    this.activity = {};
    this.files = {};
    this.diffs = {};
    this.quotaResults = {};
  }

  /** Observer for session snapshot changes (device notifications hook in here). */
  onSessionChange?: (previous: Session, next: Session) => void;

  private applySessionDelta(message: SessionDelta, replay = false) {
    switch (message.type) {
      case 'usage.snapshot':
        this.usageSnapshots = retainUsageSnapshots(this.usageSnapshots, [message.session as UsageSnapshot], this.remote);
        break;
      case 'session.register': {
        const next = message.session as Session;
        const others = this.sessions.filter((session) => session.id !== next.id);
        this.sessions = sortSessions(this.remote && !next.remoteEnabled ? others : [...others, next]);
        this.usageSnapshots = retainUsageSnapshots(this.usageSnapshots, [next], this.remote);
        break;
      }
      case 'session.removed':
        if (replay) this.sessions = this.sessions.filter(session => session.id !== message.sessionId);
        else this.dropSession(message.sessionId);
        break;
      case 'session.update': {
        const patch = message.patch ?? {};
        const known = this.sessions.some((session) => session.id === message.sessionId);
        if (!replay && this.remote && patch.remoteEnabled === true && !known) {
          void this.refreshSessions().catch(() => {});
          break;
        }
        const previous = this.sessions.find((session) => session.id === message.sessionId);
        if (previous) {
          const next = { ...previous, ...patch };
          if (!replay) this.onSessionChange?.(previous, next);
          this.usageSnapshots = retainUsageSnapshots(this.usageSnapshots, [next], this.remote);
        } else if (patch.remoteEnabled === false && this.remote) {
          this.usageSnapshots = this.usageSnapshots.filter(snapshot => snapshot.id !== message.sessionId);
        }
        this.sessions = sortSessions(
          this.sessions
            .map((session) => (session.id === message.sessionId ? { ...session, ...patch } : session))
            .filter((session) => !this.remote || session.remoteEnabled)
        );
        break;
      }
    }
  }

  private handle(message: any) {
    switch (message.type) {
      case 'usage.snapshot':
      case 'session.register':
      case 'session.removed':
      case 'session.update':
        this.sessionBuffer?.push(message);
        this.applySessionDelta(message);
        this.applySubmissions(message.sessionId ?? message.session?.id, message.patch?.submissions ?? message.session?.submissions);
        break;
      case 'command.receipt':
        this.applyReceipt(message);
        if (message.status === 'rejected') this.applyCommandResult(message.sessionId, message);
        break;
      case 'resync':
        // This socket fell behind and the daemon dropped frames; re-read the snapshots so a
        // missed question or status change shows up now instead of at the next reconnect.
        void this.refresh().catch(() => {});
        break;
      case 'files.update':
        this.files = { ...this.files, [message.sessionId]: message.files };
        break;
      case 'devices.update':
        // Several sockets can open/close at once; coalesce refreshes.
        clearTimeout(this.devicesTimer);
        this.devicesTimer = setTimeout(() => void this.refreshDevices().catch(() => {}), 150);
        break;
      case 'bridge.event':
        this.handleBridge(message.sessionId, message.message);
        break;
    }
  }

  private handleBridge(sessionId: string, inner: any) {
    if (!sessionId || !inner) return;
    if (inner.type === 'event' && inner.event === 'quota.refresh.result') {
      const payload = inner.payload;
      if (typeof payload?.requestId === 'string' && ['updated', 'cooldown', 'unavailable', 'failed'].includes(payload.status)) {
        const result: QuotaRefreshResult = { requestId: payload.requestId, status: payload.status, retryAt: typeof payload.retryAt === 'string' ? payload.retryAt : undefined };
        this.quotaResults = { ...this.quotaResults, [sessionId]: [...(this.quotaResults[sessionId] ?? []).filter(item => item.requestId !== result.requestId), result].slice(-12) };
      }
      return;
    }
    if (inner.type === 'event' && inner.event === 'command.result') {
      this.applyCommandResult(sessionId, inner.payload);
      return;
    }
    if (inner.type === 'git.diff') {
      const expected = this.diffRequests.get(sessionId);
      // Only the answer to the request still waiting is shown; anything else is stale.
      if (!expected || inner.requestId !== expected) return;
      this.diffRequests.delete(sessionId);
      this.clearDiffTimer(sessionId);
      const error = typeof inner.error === 'string' ? inner.error : undefined;
      const previous = this.diffs[sessionId];
      const worktree = typeof inner.worktree === 'string' ? inner.worktree : previous?.worktree;
      const branch = typeof inner.branch === 'string' ? inner.branch : undefined;
      this.diffs = { ...this.diffs, [sessionId]: { staged: Boolean(inner.staged), text: inner.diff ?? '', at: Date.now(), error,
        worktree, branch, previousBranch: this.previousBranch(sessionId, worktree, branch),
        head: typeof inner.head === 'string' ? inner.head : undefined,
        revision: optionalText(inner.revision),
        baseline: inner.baseline && typeof inner.baseline === 'object' ? inner.baseline : undefined,
        stale: inner.stale === true, committed: inner.committed === true,
        worktrees: Array.isArray(inner.worktrees) ? inner.worktrees : previous?.worktrees,
        files: Array.isArray(inner.files) ? inner.files : undefined,
        scope: inner.scope === 'session' ? 'session' : undefined,
        warnings: Array.isArray(inner.warnings) ? inner.warnings : [], loading: false } };
      return;
    }
    if (typeof inner.seq === 'number') {
      const pending = this.activityBuffer.get(sessionId);
      if (pending) { pending.push(inner); return; }
      if (inner.seq <= (this.activitySeq.get(sessionId) ?? 0)) return;
      this.activitySeq.set(sessionId, inner.seq);
    }
    const current = this.activity[sessionId] ?? [];
    const next = reduceBridgeMessage(current, inner);
    if (next !== current) this.activity = { ...this.activity, [sessionId]: next };
  }

  quotaRefreshResult(sessionId: string, requestId: string): QuotaRefreshResult | undefined {
    return this.quotaResults[sessionId]?.find(result => result.requestId === requestId);
  }

  private previousBranch(sessionId: string, worktree?: string, branch?: string) {
    if (!worktree || !branch) return undefined;
    const key = sessionId + '\n' + worktree;
    const before = this.shownBranches.get(key);
    this.shownBranches.set(key, branch);
    if (before && before !== branch) return before;
    return undefined;
  }

  requestDiff(sessionId: string, staged: boolean, worktree?: string, scope: "session" | "worktree" = "worktree", options: DiffRequestOptions = {}): boolean {
    const requestId = newRequestId();
    const supersedes = this.diffRequests.get(sessionId);
    if (!this.send(sessionId, { type: 'git_diff', staged, worktree, requestId, scope, supersedes, ...options })) return false;
    this.diffRequests.set(sessionId, requestId);
    const previous = this.diffs[sessionId];
    this.diffs = { ...this.diffs, [sessionId]: { staged, text: '', at: Date.now(), committed: options.committed, worktree: worktree ?? previous?.worktree,
      branch: previous?.worktree === worktree ? previous?.branch : undefined, worktrees: previous?.worktrees, loading: true } };
    this.clearDiffTimer(sessionId);
    this.diffTimers.set(sessionId, setTimeout(() => {
      this.failPendingDiff(sessionId, 'Pi did not return a Git diff. Refresh changes to try again.');
    }, 15_000));
    return true;
  }

  private clearDiffTimer(sessionId: string) {
    clearTimeout(this.diffTimers.get(sessionId));
    this.diffTimers.delete(sessionId);
  }

  private failPendingDiff(sessionId: string, error: string) {
    this.diffRequests.delete(sessionId);
    this.clearDiffTimer(sessionId);
    const pending = this.diffs[sessionId];
    if (pending?.loading) this.diffs = { ...this.diffs, [sessionId]: { ...pending, loading: false, error } };
  }

  send(sessionId: string, command: Record<string, unknown>) {
    const session = this.session(sessionId);
    if ((session?.readOnly || session?.automationId) && command.type !== 'ask_answer' && command.type !== 'ask_cancel') return false;
    if (this.connection !== 'online') return false;
    return this.live.send(JSON.stringify({ sessionId, command }));
  }

  /** Wait for Pi's final result, not just the browser socket or bridge queue. Never auto-resend. */
  async submitCommand(sessionId: string, command: Record<string, unknown>): Promise<CommandOutcome> {
    const session = this.session(sessionId);
    if (!session || (session.status === 'stopped' || session.status === 'reconnecting') || session.readOnly || session.automationId) {
      return { status: 'rejected', message: 'This session is not available for commands.' };
    }
    if (this.connection !== 'online') return { status: 'rejected', message: 'Not connected. Nothing was sent.' };
    const requestId = newRequestId();
    return new Promise(resolve => {
      const timer = setTimeout(() => this.finishCommand(requestId, { status: 'unknown' }), 15_000);
      this.pendingCommands.set(requestId, { sessionId, timer, resolve });
      if (!this.live.send(JSON.stringify({ sessionId, command, requestId }))) {
        this.finishCommand(requestId, { status: 'rejected', message: 'Not connected. Nothing was sent.' });
      }
    });
  }

  /** Send a prompt or steer and free the composer; its progress is tracked in the outbox. */
  sendMessage(sessionId: string, text: string, deliverAs: DeliverAs): boolean {
    const session = this.session(sessionId);
    if (this.connection !== 'online' || !session || session.status === 'stopped' || session.status === 'reconnecting' || session.readOnly || session.automationId) return false;
    if (!hasOutboxCapacity(this.outbox)) return false;
    const requestId = newRequestId();
    const entry: PendingMessage = { id: requestId, sessionId, text, deliverAs, status: 'sending', at: Date.now() };
    const reserved = addPending(this.outbox, entry);
    if (!reserved.some(candidate => candidate.id === requestId)) return false;
    let type = 'prompt';
    if (deliverAs === 'steer') type = 'steer';
    this.setOutbox(reserved);
    if (!this.live.send(JSON.stringify({ sessionId, requestId, command: { type, text } }))) {
      this.setOutbox(removePending(this.outbox, requestId));
      return false;
    }
    setTimeout(() => this.expireSending(requestId), 15_000);
    return true;
  }

  dismissMessage(id: string) {
    this.setOutbox(removePending(this.outbox, id));
  }

  private setOutbox(next: PendingMessage[]) {
    if (next === this.outbox) return;
    this.outbox = next;
    try { globalThis.sessionStorage?.setItem(OUTBOX_KEY, JSON.stringify(next)); }
    catch { /* Storage can be full or blocked; the list still works until the tab closes. */ }
  }

  private expireSending(requestId: string) {
    if (this.outbox.find(item => item.id === requestId)?.status !== 'sending') return;
    this.setOutbox(applyDelivery(this.outbox, { requestId, status: 'unconfirmed', message: 'The computer did not answer. Check Activity before sending it again.' }));
  }

  private isPendingIn(sessionId: string, requestId: string) {
    return this.outbox.some(item => item.id === requestId && item.sessionId === sessionId);
  }

  private applyReceipt(receipt: any) {
    if (typeof receipt?.requestId !== 'string' || !this.isPendingIn(receipt.sessionId, receipt.requestId)) return;
    if (receipt.delivery) {
      this.setOutbox(applyDelivery(this.outbox, receipt.delivery));
      return;
    }
    const current = this.outbox.find(item => item.id === receipt.requestId);
    if (receipt.status === 'rejected') {
      this.setOutbox(applyDelivery(this.outbox, { requestId: receipt.requestId, status: 'rejected', message: receipt.message }));
    } else if (current?.status === 'sending') {
      this.setOutbox(applyDelivery(this.outbox, { requestId: receipt.requestId, status: 'dispatched' }));
    }
  }

  private applySubmissions(sessionId: unknown, submissions: unknown) {
    if (typeof sessionId !== 'string' || !Array.isArray(submissions)) return;
    let next = this.outbox;
    for (const submission of submissions) {
      if (!this.isPendingIn(sessionId, submission?.id)) continue;
      next = applyDelivery(next, { requestId: submission.id, status: submission.status, message: submission.message });
    }
    this.setOutbox(next);
  }

  private async reconcileOutbox() {
    const sessions = new Set(this.outbox.filter(item => needsReconcile(item.status)).map(item => item.sessionId));
    await Promise.all([...sessions].map(async sessionId => {
      try {
        const receipts = await this.request<Delivery[]>('/api/sessions/' + encodeURIComponent(sessionId) + '/submissions');
        if (Array.isArray(receipts)) this.setOutbox(reconcile(this.outbox, sessionId, receipts));
      } catch {
        // Unreachable for this session: keep unresolved entries and try again on the next connect.
      }
    }));
  }

  private applyCommandResult(sessionId: string, result: any) {
    if (!result || typeof result.requestId !== 'string' || (result.status !== 'accepted' && result.status !== 'rejected')) return;
    if (this.isPendingIn(sessionId, result.requestId)) {
      if (result.status === 'accepted') this.setOutbox(applyAccepted(this.outbox, result.requestId));
      else this.setOutbox(applyDelivery(this.outbox, { requestId: result.requestId, status: 'rejected', message: result.message }));
    }
    if (this.pendingCommands.get(result.requestId)?.sessionId !== sessionId) return;
    this.finishCommand(result.requestId, { status: result.status, message: typeof result.message === 'string' ? result.message.slice(0, 500) : undefined });
  }

  private finishCommand(requestId: string, outcome: CommandOutcome) {
    const pending = this.pendingCommands.get(requestId);
    if (!pending) return;
    this.pendingCommands.delete(requestId);
    clearTimeout(pending.timer);
    pending.resolve(outcome);
  }

  private finishPendingCommands() {
    for (const requestId of this.pendingCommands.keys()) this.finishCommand(requestId, { status: 'unknown' });
  }

  prompt(sessionId: string, text: string, steer: boolean) {
    // The daemon echoes the message into every companion's feed (including this one).
    return this.send(sessionId, { type: steer ? 'steer' : 'prompt', text });
  }

  /** Drop an ask locally right away; the bridge's session.update confirms it. */
  private withoutAsk(sessionId: string, requestId: string) {
    this.sessions = this.sessions.map((session) =>
      session.id === sessionId ? { ...session, asks: (session.asks ?? []).filter((ask) => ask.requestId !== requestId) } : session
    );
  }

  answer(sessionId: string, requestId: string, answers: AskAnswers) {
    if (!this.send(sessionId, { type: 'ask_answer', requestId, answers })) return false;
    this.withoutAsk(sessionId, requestId);
    return true;
  }

  dismissAsk(sessionId: string, requestId: string) {
    if (!this.send(sessionId, { type: 'ask_cancel', requestId })) return false;
    this.withoutAsk(sessionId, requestId);
    return true;
  }

  async upload(sessionId: string, file: File) {
    const session = this.session(sessionId);
    if (session?.readOnly || session?.automationId) throw new Error('Automation sessions do not accept uploads.');
    const data = new FormData();
    data.append('file', file);
    const uploaded = await this.request<TempFile>('/api/sessions/' + encodeURIComponent(sessionId) + '/files', { method: 'POST', body: data }, 60_000);
    if (!uploaded || typeof uploaded.id !== 'string' || typeof uploaded.name !== 'string' || typeof uploaded.path !== 'string' || typeof uploaded.size !== 'number') {
      throw new Error('The workspace could not confirm this upload. Check Shared files before uploading again.');
    }
    // A successful upload must not become a failed/duplicate upload if the follow-up list refresh fails.
    this.files = { ...this.files, [sessionId]: [...(this.files[sessionId] ?? []).filter((file) => file.id !== uploaded.id), uploaded] };
    void this.refreshFiles(sessionId).catch(() => {});
    return uploaded;
  }

  async downloadFile(sessionId: string, file: Pick<TempFile, 'id' | 'name'>) {
    const blob = await this.request<Blob>('/api/sessions/' + encodeURIComponent(sessionId) + '/files/' + encodeURIComponent(file.id), {}, 60_000, 'blob');
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = file.name;
    document.body.append(link);
    link.click();
    link.remove();
    // Give mobile browsers time to start consuming the object URL.
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }

  /**
   * Ask the daemon to copy a file the agent mentioned into the session's shared files. Call only
   * after the person confirmed; the daemon still enforces its own scope (working directory and
   * shared temp folder, mentioned by the agent, no credential files).
   */
  async bridgeFile(sessionId: string, reference: string) {
    const file = await this.request<TempFile>('/api/sessions/' + encodeURIComponent(sessionId) + '/bridge/file', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reference })
    }, 60_000);
    if (!file || typeof file.id !== 'string' || typeof file.name !== 'string' || typeof file.size !== 'number') {
      throw new Error('The workspace could not confirm this file. Check Shared files before trying again.');
    }
    this.files = { ...this.files, [sessionId]: [...(this.files[sessionId] ?? []).filter((existing) => existing.id !== file.id), file] };
    void this.refreshFiles(sessionId).catch(() => {});
    return file;
  }

  /** Mint an expiring link that relays to a localhost server the agent mentioned. */
  async bridgeEndpoint(sessionId: string, url: string) {
    const endpoint = await this.request<{ origin: string; path: string; expiresAt: number; leaseSeconds?: number; live?: boolean }>('/api/sessions/' + encodeURIComponent(sessionId) + '/bridge/endpoint', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url })
    }, 15_000);
    if (!endpoint || typeof endpoint.path !== 'string' || !endpoint.path.startsWith('/bridge/') || typeof endpoint.origin !== 'string') {
      throw new Error('The workspace returned an invalid bridge link.');
    }
    return endpoint;
  }

  /** Tell the daemon an open preview is still there, so its short lease does not run out. */
  async bridgeRenew(sessionId: string, path: string) {
    await this.request('/api/sessions/' + encodeURIComponent(sessionId) + '/bridge/endpoint/renew', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path })
    }, 10_000);
  }

  /** End a relay link when its preview closes. Only the device or console that opened it can. */
  async bridgeRevoke(sessionId: string, path: string) {
    await this.request('/api/sessions/' + encodeURIComponent(sessionId) + '/bridge/endpoint/revoke', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path })
    }, 10_000);
  }

  async removeFile(sessionId: string, fileId: string) {
    await this.request(
      '/api/sessions/' + encodeURIComponent(sessionId) + '/files/' + encodeURIComponent(fileId),
      { method: 'DELETE' }
    );
    await this.refreshFiles(sessionId);
  }

  startPairing() {
    return this.request<Pairing>('/api/pairing/start', { method: 'POST' });
  }

  async claim(source: { invite: string } | { code: string }, deviceName: string) {
    const result = await this.request<{ token: string }>('/api/pairing/claim', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...source, deviceName })
    });

    localStorage.setItem(TOKEN_KEY, result.token);
    this.token = result.token;
    await this.refresh().catch(() => {});
    this.reconnect();
  }

  async revokeDevice(id: string) {
    await this.request('/api/devices/' + encodeURIComponent(id), { method: 'DELETE' });
    await this.refreshDevices();
  }

  async disconnectDevice(id: string) {
    await this.request('/api/devices/' + encodeURIComponent(id) + '/disconnect', { method: 'POST' });
  }

  getSettings() {
    return this.request<SettingsResponse>('/api/settings');
  }

  saveSettings(settings: Settings) {
    return this.request<SettingsResponse>('/api/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(settings)
    });
  }
}

export const companion = new Companion();
