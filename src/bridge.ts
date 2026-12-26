import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { relayDialogs, ToolDialogRelay, type AskChannel, type AskInput } from "./ask.js";
import { ensureDaemon } from "./daemon.js";
import { TelemetryRelay } from "./telemetry.js";
import { PopupRelay } from "./popup.js";
import { BackgroundWorkTracker } from "./background-work.js";
import { gitChangesError, readGitChanges } from "./git-changes.js";
import { nativeCommands, RELOAD_COMMAND, splitSlash } from "./remote-commands.ts";
import { effortLevels, sessionModels } from "./model-catalog.ts";
import type { CompactionDetails, CompactionOutcome, CompactionUpdate } from "./compaction.ts";
import { runAsSubmission, SubmissionTracker, type InputObservation } from "./submissions.ts";
import { sessionChangedPaths } from "./session-changes.js";
import { normalizeTasks, sessionTasks } from "./session-tasks.js";
import { heuristicTitle, inferTitle, needsInference, promptKey, savedTitles, TITLE_ENTRY, type TitleUsage } from "./title.js";
import type { AskAnswers, AskRequest, BridgeMessage, BrowserCommand, DeliverAs, ServerMessage, SessionSnapshot, SessionTask, Submission, TempFile, ToolImage, ThinkingLevel } from "./protocol.js";

/** Browser ids are up to 128 characters; the daemon puts a 17 character owner tag before them. */
const REQUEST_ID = /^[A-Za-z0-9_.:-]{1,160}$/;

function isRequestId(id: string | undefined): id is string {
  return id !== undefined && REQUEST_ID.test(id);
}

export class CompanionBridge implements AskChannel {
  private pendingPrompt?: string;
  /** Titles keyed by promptKey(); seeded once from the session file so resume never re-queries. */
  private inferredTitles = new Map<string, string>();
  private titlesRestored = false;
  private inferringTitles = new Set<string>();
  /** Relays question tools that ask through ctx.ui.custom (fed from tool_execution_* events). */
  readonly toolDialogs = new ToolDialogRelay(this);
  readonly popups = new PopupRelay(popups => {
    this.snapshot.popups = popups;
    this.send({ type: "session.update", session: { popups } });
  });
  private ws?: WebSocket;
  private ctx?: ExtensionContext;
  private reconnect?: NodeJS.Timeout;
  private heartbeat?: NodeJS.Timeout;
  private metadataTimer?: NodeJS.Timeout;
  private telemetryRequestedAt = 0;
  private restoreStatus?: () => void;
  private telemetry = new TelemetryRelay();
  private backgroundWork = new BackgroundWorkTracker();
  private taskCache?: { sessionId?: string; leafId: string | null; items: SessionTask[] };
  private closed = false;
  private activated = false;
  private restoreDialogs?: () => void;
  private connecting = false;
  private everConnected = false;
  private downSince = 0;
  private retryDelay = 1000;
  private lastWarning = "";
  private tempFiles: TempFile[] = [];
  private asks = new Map<string, { request: AskRequest; settle: (answers: AskAnswers | null | undefined) => void }>();
  private readonly diffRequests = new Map<string, AbortController>();
  private readonly submissions = new SubmissionTracker((submission, fullText) => this.publishSubmission(submission, fullText));
  /** Commands the bridge runs itself, shown in Activity once they are accepted. */
  private readonly nativeRequests = new Map<string, { text: string; deliverAs: DeliverAs }>();
  private compacting = false;
  private shareEpoch = 0;
  /** Set on the bridge that replaces one closed by a reload, until the feed was told. */
  private reloaded = false;
  private pendingDeletes = new Map<string, { resolve: (result: { ok: boolean; error?: string }) => void; timer: NodeJS.Timeout }>();
  private snapshot: SessionSnapshot = {
    id: "",
    cwd: process.cwd(),
    pid: process.pid,
    shortTitle: process.cwd().split(/[\\/]/).filter(Boolean).pop() ?? "Pi",
    status: "idle",
    remoteEnabled: false,
    connectedAt: new Date().toISOString(),
    asks: [],
    submissions: []
  };

  constructor(private readonly pi: ExtensionAPI, readonly sessionId: string = randomUUID(),
    private readonly refreshQuota?: (ctx: ExtensionContext) => Promise<{ status: "updated" | "cooldown" | "unavailable" | "failed"; retryAt?: string }>) {
    this.snapshot.id = sessionId;
  }

  setContext(ctx: ExtensionContext) {
    this.ctx = ctx;
    if (this.activated && this.snapshot.remoteEnabled && ctx.hasUI && !this.restoreDialogs) this.restoreDialogs = relayDialogs(ctx.ui, this, this.toolDialogs, this.popups);
    this.refreshMetadata();
  }

  setName(name?: string) {
    this.snapshot.name = name ?? null;
    this.snapshot.shortTitle = this.contextTitle(name, this.snapshot.cwd);
    this.send({ type: "session.update", session: { name: name ?? null, shortTitle: this.snapshot.shortTitle } });
  }

  /** Input arrives before Pi appends the user message to session history. */
  setPrompt(text: string) {
    if (text.trim()) this.pendingPrompt ??= text;
    this.refreshMetadata();
  }

  private contextTitle(name: string | null | undefined, cwd: string) {
    if (name?.trim()) return name.trim();
    const entries = this.ctx?.sessionManager?.getBranch?.() ?? [];
    let prompt = this.pendingPrompt;
    for (const entry of entries) {
      if (entry.type !== "message" || entry.message.role !== "user") continue;
      const content = entry.message.content;
      const text = typeof content === "string" ? content : content
        .filter(part => part.type === "text").map(part => part.text).join(" ");
      if (text.trim()) { prompt = text; break; }
    }
    const key = prompt?.replace(/\s+/g, " ").trim();
    if (key) {
      if (!this.titlesRestored && this.ctx?.sessionManager) {
        this.titlesRestored = true;
        for (const [hash, title] of savedTitles(this.ctx.sessionManager.getEntries?.() ?? [])) this.inferredTitles.set(hash, title);
      }
      const inferred = this.inferredTitles.get(promptKey(key));
      if (inferred) return inferred;
      this.scheduleTitleInference(key);
      const title = heuristicTitle(key);
      if (title) return title;
    }
    return cwd.split(/[\\/]/).filter(Boolean).pop() || "Pi";
  }

  /** Count the title request in the session that asked for it, never in a replacement. */
  private recordTitleUsage(sessionId: string | undefined, usage: TitleUsage) {
    const api = this.pi as ExtensionAPI & { appendUsage?: (record: unknown) => void };
    if (this.closed || !api.appendUsage || this.ctx?.sessionManager?.getSessionId?.() !== sessionId) return;
    try { api.appendUsage(usage); } catch { /* A stale runtime cannot record usage. */ }
  }

  /** Summarise long first prompts with the session's model, only while the session is shared. */
  private scheduleTitleInference(prompt: string) {
    const ctx = this.ctx;
    if (!ctx || !this.isActivated() || !this.snapshot.remoteEnabled) return;
    const key = promptKey(prompt);
    if (this.inferredTitles.has(key) || this.inferringTitles.has(key) || !needsInference(prompt)) return;
    this.inferringTitles.add(key);
    const sessionId = ctx.sessionManager?.getSessionId?.();
    void inferTitle(ctx, prompt, undefined, usage => this.recordTitleUsage(sessionId, usage)).then(title => {
      this.inferringTitles.delete(key);
      if (this.closed) return;
      // Cache failures in memory only, so a broken provider is not retried every refresh
      // but a later process can still try; successes are saved to the session file.
      this.inferredTitles.set(key, title || heuristicTitle(prompt));
      if (title) {
        try { this.pi.appendEntry(TITLE_ENTRY, { key, title }); } catch { /* title still shown this run */ }
      }
      this.refreshMetadata();
    });
  }

  private projectedTasks(ctx: ExtensionContext): SessionTask[] {
    const manager = ctx.sessionManager;
    const leafId = manager?.getLeafId?.();
    const sessionId = manager?.getSessionId?.();
    if (leafId !== undefined && this.taskCache?.leafId === leafId && this.taskCache.sessionId === sessionId) return this.taskCache.items;
    const items = sessionTasks(manager?.getBranch?.() ?? []);
    this.taskCache = leafId === undefined ? undefined : { sessionId, leafId, items };
    return items;
  }

  /** Context getters remain live while idle; send only changed metadata, including explicit clears. */
  refreshMetadata() {
    const ctx = this.ctx;
    if (!ctx || this.closed) return;
    const cwd = ctx.cwd || ctx.sessionManager?.getCwd?.() || process.cwd();
    const name = this.pi.getSessionName() ?? null;
    if ((this.snapshot.mainModel ?? null) !== (ctx.model?.id ?? null)
      || (this.snapshot.mainModelProvider ?? null) !== (ctx.model?.provider ?? null)) this.telemetry.invalidateContext();
    const next = {
      name, cwd,
      shortTitle: this.contextTitle(name, cwd),
      mainModel: ctx.model?.id ?? null,
      mainModelProvider: ctx.model?.provider ?? null,
      availableModels: this.availableModels(ctx),
      effort: ctx.thinkingLevel ?? this.pi.getThinkingLevel?.() ?? null,
      telemetry: this.telemetry.snapshot(ctx),
      tasks: this.projectedTasks(ctx),
      // Expose only executable slash commands, not local source paths or credentials.
      commands: [
        ...nativeCommands.filter(command => command.name === "compact" ? typeof ctx.compact === "function"
          : command.name === "name" ? typeof this.pi.setSessionName === "function"
          : command.name === "reload" ? this.canReload()
          : command.name === "model" ? typeof this.pi.setModel === "function" && typeof ctx.modelRegistry?.getAvailable === "function" : true),
        ...(this.pi.getCommands?.() ?? []).filter(command => command.name !== RELOAD_COMMAND && !nativeCommands.some(native => command.name === native.name)).slice(0, 500).map(command => ({
          name: command.name, description: command.description?.slice(0, 500), source: command.source
        }))
      ]
    };
    const patch: Partial<SessionSnapshot> = {};
    for (const key of Object.keys(next) as Array<keyof typeof next>) {
      if (JSON.stringify(this.snapshot[key]) !== JSON.stringify(next[key])) Object.assign(patch, { [key]: next[key] });
    }
    Object.assign(this.snapshot, patch);
    if (Object.keys(patch).length) this.send({ type: "session.update", session: patch });
    if (this.activated && this.snapshot.remoteEnabled && Date.now() - this.telemetryRequestedAt >= 30_000) this.requestTelemetry();
  }

  ingestTasks(value: unknown) {
    const sessionId = value && typeof value === 'object' && 'sessionId' in value ? value.sessionId : undefined;
    if (sessionId !== undefined && sessionId !== this.ctx?.sessionManager?.getSessionId?.()) return;
    const items = normalizeTasks(value);
    if (!items) return;
    try {
      this.pi.appendEntry('companion.tasks', { items });
      this.refreshMetadata();
    } catch (error) {
      console.warn('Pi Companion could not save the task snapshot:', error);
    }
  }

  beginBackgroundOutputRequest(callId: string, tool: string, args: unknown) {
    this.backgroundWork.beginOutputRequest(callId, tool, args);
  }

  finishBackgroundOutputRequest(callId: string, result: unknown, isError: boolean) {
    this.backgroundWork.finishOutputRequest(callId, result, isError);
    this.publishBackgroundWork();
  }

  ingestBackgroundWork(tool: string, details: unknown) {
    this.backgroundWork.ingest(tool, details);
    this.publishBackgroundWork();
  }

  private publishBackgroundWork() {
    const backgroundWork = this.backgroundWork.snapshot();
    if (JSON.stringify(this.snapshot.backgroundWork) === JSON.stringify(backgroundWork)) return;
    this.snapshot.backgroundWork = backgroundWork;
    this.send({ type: "session.update", session: { backgroundWork } });
  }

  observeInput(input: InputObservation) {
    this.submissions.observeInput(input);
  }

  observeRun(prompt: string) {
    this.submissions.observeRun(prompt);
  }

  observeUserMessage(text: string) {
    this.submissions.observeUserMessage(text);
  }

  observeSettled(aborted: boolean) {
    this.submissions.observeSettled(aborted, this.ctx?.hasPendingMessages?.() ?? false);
  }

  /** Safe to call again for the same compaction: only the first call is announced. */
  compactionStarted(details: CompactionDetails) {
    const announced = this.compacting;
    this.compacting = true;
    this.snapshot.compacting = true;
    this.snapshot.compaction = { reason: details.reason, willRetry: details.willRetry };
    this.send({ type: "session.update", session: { compacting: true, compaction: this.snapshot.compaction } });
    if (!announced) this.emit("session.compaction", { state: "running", ...this.snapshot.compaction } satisfies CompactionUpdate);
  }

  compactionFinished(outcome: CompactionOutcome) {
    if (!this.compacting) return;
    this.compacting = false;
    this.snapshot.compacting = false;
    this.snapshot.compaction = null;
    this.send({ type: "session.update", session: { compacting: false, compaction: null } });
    this.emit("session.compaction", outcome);
    this.invalidateContext();
    this.refreshMetadata();
  }

  invalidateContext() {
    this.pendingPrompt = undefined;
    this.telemetry.invalidateContext();
  }

  ingestTelemetry(value: unknown, source: string) {
    if (!this.isActivated() || !this.snapshot.remoteEnabled) return;
    const id = value && typeof value === "object" ? (value as { sessionId?: unknown }).sessionId : undefined;
    if (id !== undefined && id !== this.sessionId && id !== this.ctx?.sessionManager?.getSessionId?.()) return;
    this.telemetry.ingest(value, source);
    this.refreshMetadata();
  }

  private requestTelemetry() {
    this.telemetryRequestedAt = Date.now();
    try {
      this.pi.events?.emit("companion:telemetry:request", { sessionId: this.ctx?.sessionManager?.getSessionId?.(), companionSessionId: this.sessionId });
    } catch { /* A failing third-party responder must never interrupt sharing. */ }
  }

  setRemoteEnabled(remoteEnabled: boolean) {
    if (this.snapshot.remoteEnabled !== remoteEnabled) this.shareEpoch++;
    this.snapshot.remoteEnabled = remoteEnabled;
    this.snapshot.status = remoteEnabled ? (this.ctx?.isIdle() === false ? "active" : "idle") : "stopped";
    this.send({ type: "session.update", session: { remoteEnabled, status: this.snapshot.status } });
    if (remoteEnabled) {
      if (this.isActivated()) { this.activate(); void this.connect(); }
      return;
    }
    // End only Companion sharing: Pi itself and its local history keep running.
    this.restoreDialogs?.();
    this.restoreDialogs = undefined;
    this.popups.clear();
    this.restoreStatus?.();
    this.restoreStatus = undefined;
    if (this.metadataTimer) clearInterval(this.metadataTimer);
    this.metadataTimer = undefined;
    for (const entry of [...this.asks.values()]) entry.settle(undefined);
    this.submissions.abandon("Session sharing ended before Pi confirmed this message.");
    for (const pending of this.pendingDeletes.values()) {
      clearTimeout(pending.timer);
      pending.resolve({ ok: false, error: "Session sharing ended." });
    }
    this.pendingDeletes.clear();
    if (this.reconnect) clearTimeout(this.reconnect);
    this.reconnect = undefined;
    if (this.heartbeat) clearTimeout(this.heartbeat);
    const ws = this.ws;
    this.ws = undefined;
    ws?.close();
  }

  isRemoteEnabled() {
    return this.snapshot.remoteEnabled;
  }

  getTempFiles() {
    return [...this.tempFiles];
  }

  /** Only an explicit sharing command may activate this session's bridge. */
  activate() {
    this.activated = true;
    if (this.snapshot.remoteEnabled && this.ctx?.hasUI && !this.restoreDialogs) this.restoreDialogs = relayDialogs(this.ctx.ui, this, this.toolDialogs, this.popups);
    if (!this.snapshot.remoteEnabled) return;
    const ui = this.ctx?.ui;
    if (ui && typeof ui.setStatus === "function" && !this.restoreStatus) {
      const original = ui.setStatus;
      const relay = this.telemetry;
      const wrapped: typeof original = function(key, value) {
        original.call(ui, key, value);
        relay.status(key, value);
      };
      ui.setStatus = wrapped;
      this.restoreStatus = () => { if (ui.setStatus === wrapped) ui.setStatus = original; };
    }
    if (!this.metadataTimer) {
      this.metadataTimer = setInterval(() => {
        this.submissions.sweep(this.ctx?.hasPendingMessages?.() ?? false);
        this.refreshMetadata();
      }, 1000);
      this.metadataTimer.unref();
    }
    this.refreshMetadata();
  }

  isActivated() {
    return this.activated && !this.closed;
  }

  /** Connect to the shared daemon only after this session opted in. */
  async connect() {
    if (!this.activated || !this.snapshot.remoteEnabled || this.closed || this.connecting) return;
    if (this.ws && this.ws.readyState <= WebSocket.OPEN) return; // connecting or already live
    this.connecting = true;
    try {
      // After a live connection drops (e.g. a dev daemon restarting), give it a grace
      // period to come back before launching a replacement.
      const allowSpawn = !this.everConnected || (this.downSince > 0 && Date.now() - this.downSince > 20_000);
      if (allowSpawn) await ensureDaemon((message, level = "info") => this.log(message, level));
      if (this.closed || !this.snapshot.remoteEnabled) return;
      this.open();
    } catch (error) {
      this.log("Could not reconnect to Pi Companion: " + String(error), "warning");
      this.scheduleReconnect();
    } finally {
      this.connecting = false;
    }
  }

  private open() {
    const base = process.env.PI_COMPANION_URL ?? "ws://127.0.0.1:43721";
    const ws = new WebSocket(base.replace(/\/$/, "") + "/ws/bridge/" + this.sessionId, { handshakeTimeout: 15_000 });
    this.ws = ws;
    const alive = () => {
      if (this.ws !== ws || this.closed) return;
      if (this.heartbeat) clearTimeout(this.heartbeat);
      this.heartbeat = setTimeout(() => ws.terminate(), 45_000);
      this.heartbeat.unref();
    };
    ws.on("ping", alive); // ws automatically pongs; the watchdog detects silent loss.
    ws.on("open", () => {
      if (this.ws !== ws || this.closed || !this.snapshot.remoteEnabled) return ws.terminate();
      alive();
      this.everConnected = true;
      this.downSince = 0;
      this.retryDelay = 1000;
      this.send({ type: "register", session: this.snapshot });
      if (this.reloaded) this.emit("session.reloaded", {});
      this.reloaded = false;
    });
    ws.on("message", raw => {
      if (this.ws !== ws || this.closed || !this.snapshot.remoteEnabled) return;
      alive();
      const failure = (error: unknown) => this.send({ type: "error", message: "Invalid server message: " + String(error) });
      try { void this.handle(JSON.parse(raw.toString()) as ServerMessage).catch(failure); }
      catch (error) { failure(error); }
    });
    ws.on("close", () => {
      if (this.ws !== ws) return;
      if (this.heartbeat) clearTimeout(this.heartbeat);
      if (!this.downSince) this.downSince = Date.now();
      this.scheduleReconnect();
    });
    ws.on("error", () => { /* close follows; reconnect is scheduled there */ });
  }

  private log(message: string, level: "info" | "warning" | "error") {
    if (level !== "info" && message === this.lastWarning) return;
    if (level !== "info") this.lastWarning = message;
    this.ctx?.ui.notify(message, level);
  }

  close() {
    this.shareEpoch++;
    this.submissions.abandon("The Pi session closed before confirming this message.");
    this.closed = true;
    this.restoreDialogs?.();
    this.restoreDialogs = undefined;
    this.popups.clear();
    this.restoreStatus?.();
    this.restoreStatus = undefined;
    if (this.metadataTimer) clearInterval(this.metadataTimer);
    this.metadataTimer = undefined;
    for (const entry of [...this.asks.values()]) entry.settle(null);
    if (this.reconnect) clearTimeout(this.reconnect);
    if (this.heartbeat) clearTimeout(this.heartbeat);
    this.ws?.close();
  }

  /** The session was reloaded; say so in the feed once the daemon is connected again. */
  announceReload() {
    this.reloaded = true;
  }

  emit(event: string, payload: unknown) {
    this.send({ type: "event", event, payload });
  }

  sendToolImages(toolCallId: string, images: ToolImage[]) {
    if (images.length) this.send({ type: "tool.images", toolCallId, images });
  }

  updateStatus(status: "active" | "idle" | "stopped") {
    this.snapshot.status = status;
    this.send({ type: "session.update", session: { status } });
  }

  /**
   * Publish a question to the companion UI. Pending questions live in the session snapshot,
   * so browsers that connect later still see them.
   */
  ask(input: AskInput, signal?: AbortSignal) {
    const request: AskRequest = { ...input, requestId: randomUUID(), createdAt: new Date().toISOString() };
    return new Promise<AskAnswers | null | undefined>(resolve => {
      if (signal?.aborted) return resolve(null);
      if (!this.isActivated() || !this.snapshot.remoteEnabled) return resolve(undefined);
      const onAbort = () => settle(null);
      const settle = (answers: AskAnswers | null | undefined) => {
        if (!this.asks.delete(request.requestId)) return;
        signal?.removeEventListener("abort", onAbort);
        this.publishAsks();
        resolve(answers);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.asks.set(request.requestId, { request, settle });
      this.publishAsks();
    });
  }

  private publishAsks() {
    const asks = [...this.asks.values()].map(entry => entry.request);
    this.snapshot.asks = asks;
    this.send({ type: "session.update", session: { asks } });
  }

  async deleteTempFile(fileId: string) {
    if (!this.isActivated()) return { ok: false, error: "Run /remote-control to share this session." };
    const requestId = randomUUID();
    this.send({ type: "file.delete", requestId, fileId });
    return await new Promise<{ ok: boolean; error?: string }>(resolve => {
      const timer = setTimeout(() => {
        this.pendingDeletes.delete(requestId);
        resolve({ ok: false, error: "Timed out waiting for the companion daemon." });
      }, 10_000);
      this.pendingDeletes.set(requestId, { resolve, timer });
    });
  }

  private send(message: BridgeMessage) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(message));
  }

  private scheduleReconnect() {
    if (this.reconnect) clearTimeout(this.reconnect);
    if (!this.activated || !this.snapshot.remoteEnabled || this.closed) return;
    this.reconnect = setTimeout(() => void this.connect(), this.retryDelay);
    this.retryDelay = Math.min(this.retryDelay * 2, 10_000);
  }

  private async handle(message: ServerMessage) {
    if (message.type === "ping") return;
    if (message.type === "temp.files") {
      this.tempFiles = message.files;
      return;
    }
    if (message.type === "file.delete.result") {
      const pending = this.pendingDeletes.get(message.requestId);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pendingDeletes.delete(message.requestId);
      pending.resolve({ ok: message.ok, error: message.error });
      return;
    }

    const command = message.command;
    switch (command.type) {
      case "prompt":
      case "steer":
        await this.submit(command.text, command.type === "steer" ? "steer" : "followUp", message.requestId);
        break;
      case "abort":
        this.abort(message.requestId);
        break;
      case "plan":
        await this.submit(`/plan${command.text?.trim() ? " " + command.text.trim() : ""}`, "followUp", message.requestId);
        break;
      case "compact":
        this.compact(command.instructions ?? "", message.requestId);
        break;
      case "reload":
        this.reload(message.requestId);
        break;
      case "model_select":
        await this.selectModel(command.modelId, message.requestId);
        break;
      case "effort_select":
        this.selectEffort(command.level, message.requestId);
        break;
      case "quota_refresh": {
        if (typeof command.requestId !== "string" || !/^[a-zA-Z0-9_-]{8,80}$/.test(command.requestId) || !this.ctx) break;
        const epoch = this.shareEpoch;
        let outcome: Awaited<ReturnType<NonNullable<CompanionBridge["refreshQuota"]>>> = { status: "unavailable" };
        try { outcome = await this.refreshQuota?.(this.ctx) ?? outcome; } catch { outcome = { status: "failed" }; }
        if (epoch === this.shareEpoch && this.snapshot.remoteEnabled && !this.closed) this.emit("quota.refresh.result", { requestId: command.requestId, ...outcome });
        break;
      }
      case "git_diff":
        await this.sendGitDiff(command);
        break;
      case "popup_input":
        this.popups.input(command.popupId, command.data);
        break;
      case "popup_close":
        this.popups.close(command.popupId);
        break;
      case "ask_answer":
        this.asks.get(command.requestId)?.settle(command.answers ?? {});
        break;
      case "ask_cancel":
        this.asks.get(command.requestId)?.settle(null);
        break;
    }
  }

  private receipt(requestId: string | undefined, status: "accepted" | "rejected", message?: string) {
    if (isRequestId(requestId)) {
      this.showNativeCommand(requestId, status);
      this.emit("command.result", { requestId, status, message });
    }
    else if (status === "rejected" && message) this.emit("command.notice", { text: message });
  }

  /** Must run before the result is sent, so the daemon sees the submission first. */
  private showNativeCommand(requestId: string, status: "accepted" | "rejected") {
    const request = this.nativeRequests.get(requestId);
    if (!request) return;
    this.nativeRequests.delete(requestId);
    if (status === "accepted") this.submissions.handledByBridge(requestId, request.text, request.deliverAs);
  }

  private publishSubmission(submission: Submission, fullText?: string) {
    this.sendSubmissions(submission.id, fullText);
    this.answerSubmission(submission);
  }

  /** The daemon turns newly observed entries into feed messages, so no event is emitted here. */
  private sendSubmissions(id?: string, fullText?: string) {
    this.snapshot.submissions = this.submissions.list();
    let submissions = this.snapshot.submissions;
    // The full text travels once; the kept snapshot holds the marked, shortened one.
    if (fullText !== undefined) submissions = submissions.map(item => {
      if (item.id !== id) return item;
      return { ...item, text: fullText };
    });
    this.send({ type: "session.update", session: { submissions } });
  }

  private answerSubmission(submission: Submission) {
    if (submission.status === "observed" || submission.status === "queued") this.receipt(submission.id, "accepted", submission.message);
    if (submission.status === "rejected") this.receipt(submission.id, "rejected", submission.message);
  }

  private async submit(text: string, deliverAs: DeliverAs, requestId?: string) {
    // A repeated request is answered from what is already known and never sent twice.
    const known = requestId ? this.submissions.get(requestId) : undefined;
    if (known) {
      this.sendSubmissions();
      this.answerSubmission(known);
      return;
    }
    if (typeof text !== "string" || !text.trim() || this.compacting) {
      this.receipt(requestId, "rejected", this.compacting ? "Wait for session compaction to finish." : "There is no text to send.");
      return;
    }
    const slash = splitSlash(text);
    if (slash) {
      if (isRequestId(requestId) && nativeCommands.some(command => command.name === slash.name)) {
        this.nativeRequests.set(requestId, { text, deliverAs });
      }
      if (slash.name === "compact") { this.compact(slash.args, requestId); return; }
      if (slash.name === "reload") { this.reload(requestId); return; }
      if (slash.name === "model") {
        if (slash.args) { await this.selectModel(slash.args, requestId); return; }
        this.emit("model.select", { models: this.ctx ? this.availableModels(this.ctx) : [] });
        this.receipt(requestId, "accepted", "Choose a model in Companion.");
        return;
      }
      if (slash.name === "name") {
        if (!slash.args || slash.args.length > 120 || /[\x00-\x1f\x7f]/.test(slash.args) || typeof this.pi.setSessionName !== "function") {
          this.receipt(requestId, "rejected", "Enter /name followed by a session name (up to 120 characters).");
          return;
        }
        this.pi.setSessionName(slash.args);
        this.setName(slash.args);
        this.receipt(requestId, "accepted");
        return;
      }
      if (slash.name === "session") {
        this.emit("command.notice", { text: `Session: ${this.snapshot.shortTitle} · Model: ${this.snapshot.mainModel ?? "not selected"} · ${this.snapshot.status}` });
        this.receipt(requestId, "accepted");
        return;
      }
      if (!(this.pi.getCommands?.() ?? []).some(command => command.name === slash.name)) {
        this.receipt(requestId, "rejected", slash.name === "plan" ? "No /plan command is registered on this Pi session."
          : "That slash command is not available in Companion. Use the slash-command picker to see supported commands.");
        return;
      }
    }
    await this.sendToPi(text, deliverAs, requestId, slash?.name);
  }

  private async sendToPi(text: string, deliverAs: DeliverAs, requestId?: string, slashName?: string) {
    const options = { deliverAs, expandPromptTemplates: true };
    if (!isRequestId(requestId)) {
      try { await this.pi.sendUserMessage(text, options); }
      catch { this.receipt(requestId, "rejected", "Pi could not accept this message."); }
      return;
    }
    if (this.submissions.isFull()) {
      this.receipt(requestId, "rejected", "Too many messages are waiting for Pi. Check Activity before sending more.");
      return;
    }
    const invokesCommand = (this.pi.getCommands?.() ?? []).some(command => command.name === slashName && command.source === "extension");
    this.submissions.begin(requestId, text, deliverAs);
    try {
      // Pi returns void here: only its hooks, run inside this context, confirm the message.
      await runAsSubmission(requestId, () => this.pi.sendUserMessage(text, options));
    } catch {
      this.submissions.reject(requestId, "Pi could not accept this message.");
      return;
    }
    // Extension commands run without further hooks: report invocation, not completion.
    if (invokesCommand) this.submissions.commandInvoked(requestId);
  }

  private availableModels(ctx: ExtensionContext) {
    try {
      const scoped = (ctx as ExtensionContext & { scopedModels?: readonly unknown[] }).scopedModels;
      return sessionModels(ctx.modelRegistry?.getAvailable?.() ?? [], scoped);
    } catch {
      return [];
    }
  }

  private async selectModel(modelId: string, requestId?: string) {
    const ctx = this.ctx;
    if (!ctx || typeof modelId !== 'string' || !modelId || modelId.length > 300 || typeof this.pi.setModel !== "function") {
      this.receipt(requestId, "rejected", "Select an available model for this Pi session.");
      return;
    }
    if (!ctx.isIdle() || ctx.hasPendingMessages?.() || this.compacting) {
      this.receipt(requestId, "rejected", "Wait until Pi is idle and has no queued messages to change models.");
      return;
    }
    try {
      const available = ctx.modelRegistry.getAvailable();
      const qualified = available.find(candidate => `${candidate.provider}/${candidate.id}` === modelId);
      const matchingIds = available.filter(candidate => candidate.id === modelId);
      let model = qualified;
      if (!model && matchingIds.length === 1) model = matchingIds[0];
      if (!model) {
        let message = "That model is not available in this Pi session.";
        if (matchingIds.length > 1) message = "That model ID is ambiguous. Select it from the picker or use provider/model.";
        this.receipt(requestId, "rejected", message);
        return;
      }
      const changed = await this.pi.setModel(model);
      if (!changed) {
        this.receipt(requestId, "rejected", "Pi could not select this model. Check provider authentication.");
        return;
      }
      this.refreshMetadata();
      this.receipt(requestId, "accepted", `Model changed to ${model.name}.`);
    } catch {
      this.receipt(requestId, "rejected", "Pi could not select this model. Check provider authentication.");
    }
  }

  private selectEffort(level: ThinkingLevel, requestId?: string) {
    const ctx = this.ctx;
    if (!ctx || typeof this.pi.setThinkingLevel !== "function") {
      this.receipt(requestId, "rejected", "This Pi version cannot change the thinking effort from here.");
      return;
    }
    if (!ctx.isIdle() || ctx.hasPendingMessages?.() || this.compacting) {
      this.receipt(requestId, "rejected", "Wait until Pi is idle and has no queued messages to change the effort.");
      return;
    }
    const supported = effortLevels(ctx.model);
    if (!supported?.includes(level)) {
      this.receipt(requestId, "rejected", "The current model does not support that thinking effort.");
      return;
    }
    try {
      this.pi.setThinkingLevel(level);
      this.refreshMetadata();
      this.receipt(requestId, "accepted", `Thinking effort is now ${this.pi.getThinkingLevel?.() ?? level}.`);
    } catch {
      this.receipt(requestId, "rejected", "Pi could not change the thinking effort.");
    }
  }

  private abort(requestId?: string) {
    if (!this.ctx || this.ctx.isIdle()) {
      this.receipt(requestId, "rejected", "Pi is not working on anything right now.");
      return;
    }
    this.ctx.abort();
    this.receipt(requestId, "accepted");
  }

  private canReload() {
    return (this.pi.getCommands?.() ?? []).some(command => command.name === RELOAD_COMMAND);
  }

  private reload(requestId?: string) {
    const ctx = this.ctx;
    if (!ctx || !this.canReload()) {
      this.receipt(requestId, "rejected", "This Pi version cannot be reloaded from here.");
      return;
    }
    if (!ctx.isIdle() || ctx.hasPendingMessages?.() || this.compacting) {
      this.receipt(requestId, "rejected", "Wait until Pi is idle and has no queued messages to reload.");
      return;
    }
    // Reloading closes this bridge, so the answer has to be sent first.
    this.receipt(requestId, "accepted");
    // Without deliverAs, Pi runs the text as a command instead of queueing it for the model.
    void this.pi.sendUserMessage("/" + RELOAD_COMMAND, { expandPromptTemplates: true });
  }

  private compact(instructions: string, requestId?: string) {
    const ctx = this.ctx;
    if (!ctx || typeof ctx.compact !== "function" || !ctx.isIdle() || ctx.hasPendingMessages?.() || this.compacting) {
      this.receipt(requestId, "rejected", "Compaction needs an idle Pi session with no queued messages.");
      return;
    }
    this.compactionStarted({ reason: "manual" });
    // Pi's compaction events arrive first and carry more detail; these cover their absence.
    const finish = (state: "completed" | "failed") => this.compactionFinished({ state, reason: "manual" });
    try {
      ctx.compact({
        customInstructions: typeof instructions === "string" ? instructions.trim().slice(0, 2000) || undefined : undefined,
        onComplete: () => finish("completed"),
        onError: () => finish("failed")
      });
      this.receipt(requestId, "accepted");
    } catch {
      finish("failed");
      this.receipt(requestId, "rejected", "Pi could not start compaction.");
    }
  }

  private async sendGitDiff(command: Extract<BrowserCommand, { type: "git_diff" }>) {
    const { worktree, requestId, scope, reveal, committed, supersedes } = command;
    const staged = Boolean(command.staged);
    // A device that moved on cancels its own earlier request, not another device's.
    if (supersedes) this.diffRequests.get(supersedes)?.abort();
    const cancellation = new AbortController();
    if (requestId) this.diffRequests.set(requestId, cancellation);
    try {
      const cwd = this.ctx?.cwd ?? process.cwd();
      const manager = this.ctx?.sessionManager;
      const touched = sessionChangedPaths(manager?.getBranch?.() ?? manager?.getEntries?.() ?? [], cwd);
      // The whole worktree is the authoritative view; the session filter is opt-in.
      let filter: string[] | undefined;
      if (scope === "session") filter = touched;
      const changes = await readGitChanges(cwd, staged, worktree, filter, { reveal, committed, attributedPaths: touched, signal: cancellation.signal });
      this.send({ type: "git.diff", staged, requestId, ...changes });
    } catch (error) {
      // Reported with the diff (shown as a toast), never as a session activity error.
      this.send({ type: "git.diff", staged, requestId, diff: "", error: gitChangesError(error) });
    } finally {
      if (requestId) this.diffRequests.delete(requestId);
    }
  }
}
