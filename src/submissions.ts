/**
 * Lifecycle of the messages a companion device submits to Pi.
 *
 * Pi's extension `sendUserMessage` returns nothing, so identity is carried by async context:
 * the `input` and `before_agent_start` hooks of a submission run inside the call that sent it.
 * Text is only compared for messages sitting in Pi's native queue, where local and remote
 * entries are tracked together in arrival order so identical text is not misattributed.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { NativeQueue } from './native-queue.ts';
import type { DeliverAs, Submission, SubmissionStatus } from './protocol.js';

const MAX_WAITING = 16;
const MAX_REMEMBERED = 40;
const MAX_TEXT = 4000;
const TRUNCATION_MARK = '… [truncated]';
/** A message Pi never acknowledged within this time is reported as unconfirmed. */
export const CONFIRMATION_TIMEOUT_MS = 30_000;

const submissionContext = new AsyncLocalStorage<string>();

/** Run a Pi call so hooks it triggers can be attributed to this submission. */
export function runAsSubmission<T>(id: string, send: () => T): T {
  return submissionContext.run(id, send);
}

type Entry = Submission & {
  /** `sent` until Pi's input pipeline sees it. */
  phase: 'sent' | 'input' | 'done';
  /** Sent text before length limits; needed for exact matching. */
  fullText: string;
  startedWithoutIdentity: boolean;
};

/** `fullText` is given once, when a shortened message is first observed. */
type ChangeListener = (submission: Submission, fullText?: string) => void;

function shorten(text: string) {
  if (text.length <= MAX_TEXT) return text;
  return text.slice(0, MAX_TEXT - TRUNCATION_MARK.length) + TRUNCATION_MARK;
}

export type InputObservation = { source?: string; text: string; queuedAs?: DeliverAs };

function isWaiting(status: SubmissionStatus) {
  return status === 'dispatched' || status === 'queued';
}

export class SubmissionTracker {
  private readonly entries = new Map<string, Entry>();
  private readonly queue = new NativeQueue();
  private emptyQueueSightings = 0;
  /** A run's first user message is its prompt, not something taken from the queue. */
  private awaitingRunPrompt = false;
  private readonly onChange: ChangeListener;
  private readonly now: () => number;

  constructor(onChange: ChangeListener, now: () => number = Date.now) {
    this.onChange = onChange;
    this.now = now;
  }

  get(id: string): Submission | undefined {
    const entry = this.entries.get(id);
    if (!entry) return undefined;
    return this.publicView(entry);
  }

  list(): Submission[] {
    return [...this.entries.values()].map(entry => this.publicView(entry));
  }

  isFull() {
    return [...this.entries.values()].filter(entry => isWaiting(entry.status)).length >= MAX_WAITING;
  }

  /** Register a submission before handing it to Pi. */
  begin(id: string, text: string, deliverAs: DeliverAs) {
    const entry = this.add(id, text, deliverAs);
    this.onChange(this.publicView(entry));
  }

  /** A command the bridge carried out itself; Pi has no hook that would report it. */
  handledByBridge(id: string, text: string, deliverAs: DeliverAs) {
    const entry = this.add(id, text, deliverAs);
    entry.phase = 'done';
    this.update(entry, 'observed');
  }

  private add(id: string, text: string, deliverAs: DeliverAs) {
    const timestamp = new Date(this.now()).toISOString();
    const entry: Entry = {
      id, deliverAs, text: shorten(text), fullText: text, status: 'dispatched', phase: 'sent',
      startedWithoutIdentity: false, createdAt: timestamp, updatedAt: timestamp
    };
    this.entries.set(id, entry);
    this.forgetOldest();
    return entry;
  }

  reject(id: string, message: string) {
    this.finish(this.entries.get(id), 'rejected', message);
  }

  /** A registered command runs without any further Pi hook, so dispatch is all that is known. */
  commandInvoked(id: string) {
    const entry = this.entries.get(id);
    if (!entry || !isWaiting(entry.status)) return;
    entry.phase = 'done';
    this.update(entry, 'observed', 'Command sent to Pi.');
  }

  observeInput(input: InputObservation) {
    const entry = this.matchInput(input);
    if (entry) entry.phase = 'input';
    if (!input.queuedAs) return;
    this.queue.add({ submissionId: entry?.id, text: input.text, deliverAs: input.queuedAs });
    this.emptyQueueSightings = 0;
    if (entry) this.update(entry, 'queued');
  }

  private matchInput(input: InputObservation) {
    if (input.source !== 'extension') return undefined;
    const id = submissionContext.getStore();
    const identified = id === undefined ? undefined : this.entries.get(id);
    if (identified?.phase === 'sent') return identified;
    // Pi can defer a prompt to a later tick, which drops the async context.
    const sameText = [...this.entries.values()].find(entry => entry.phase === 'sent' && entry.fullText.trim() === input.text.trim());
    if (sameText) sameText.startedWithoutIdentity = true;
    return sameText;
  }

  /** Pi started an agent run for a user prompt. */
  observeRun(prompt: string) {
    this.awaitingRunPrompt = true;
    const id = submissionContext.getStore();
    let entry = id === undefined ? undefined : this.entries.get(id);
    if (!entry || entry.phase !== 'input') {
      entry = [...this.entries.values()].find(candidate =>
        candidate.phase === 'input' && candidate.startedWithoutIdentity && candidate.fullText.trim() === prompt.trim());
    }
    if (!entry || entry.status === 'queued') return;
    this.finish(entry, 'observed');
  }

  /** Pi took a message out of its native queue. */
  observeUserMessage(text: string) {
    const isRunPrompt = this.awaitingRunPrompt;
    this.awaitingRunPrompt = false;
    let message = this.queue.takeExact(text);
    if (!message && !isRunPrompt) message = this.queue.takeRewritten();
    if (message?.submissionId) this.finish(this.entries.get(message.submissionId), 'observed');
  }

  observeSettled(aborted: boolean, hasPendingMessages: boolean) {
    this.awaitingRunPrompt = false;
    if (hasPendingMessages) return;
    if (aborted) {
      this.dropQueued('cancelled', 'Pi was stopped before using this message. It may be back in the terminal editor.');
      return;
    }
    this.dropQueued('unconfirmed', 'Pi finished without confirming this message. Check Activity before sending it again.');
  }

  /** Periodic check for messages that left Pi's queue or were never picked up. */
  sweep(hasPendingMessages: boolean) {
    const queueLooksDrained = this.queue.size > 0 && !hasPendingMessages;
    this.emptyQueueSightings = queueLooksDrained ? this.emptyQueueSightings + 1 : 0;
    // Two sightings: a consumed message leaves Pi's queue just before its message event.
    if (this.emptyQueueSightings >= 2) {
      this.dropQueued('unconfirmed', 'This message is no longer in Pi’s queue. It may be back in the terminal editor.');
    }
    for (const entry of this.entries.values()) {
      if (entry.status !== 'dispatched') continue;
      if (this.now() - Date.parse(entry.updatedAt) < CONFIRMATION_TIMEOUT_MS) continue;
      this.update(entry, 'unconfirmed', 'Pi did not confirm this message. Check Activity before sending it again.');
    }
  }

  /** The session stopped being shared or was replaced; nothing further can be observed. */
  abandon(message: string) {
    this.queue.drain();
    for (const entry of this.entries.values()) {
      if (isWaiting(entry.status)) this.finish(entry, 'unconfirmed', message);
    }
  }

  private dropQueued(status: SubmissionStatus, message: string) {
    for (const queued of this.queue.drain()) {
      if (queued.submissionId) this.finish(this.entries.get(queued.submissionId), status, message);
    }
    this.emptyQueueSightings = 0;
  }

  private finish(entry: Entry | undefined, status: SubmissionStatus, message?: string) {
    if (!entry || entry.status === status) return;
    // A late observation may correct an unconfirmed message; other results are final.
    const canCorrect = entry.status === 'unconfirmed' && status === 'observed';
    if (!isWaiting(entry.status) && !canCorrect) return;
    entry.phase = 'done';
    this.update(entry, status, message);
  }

  private update(entry: Entry, status: SubmissionStatus, message?: string) {
    entry.status = status;
    entry.message = message;
    entry.updatedAt = new Date(this.now()).toISOString();
    this.onChange(this.publicView(entry), this.cutText(entry));
  }

  private cutText(entry: Entry) {
    if (entry.status !== 'observed' || entry.text === entry.fullText) return undefined;
    return entry.fullText;
  }

  private publicView({ id, text, deliverAs, status, message, createdAt, updatedAt }: Entry): Submission {
    return { id, text, deliverAs, status, message, createdAt, updatedAt };
  }

  private forgetOldest() {
    for (const [id, entry] of this.entries) {
      if (this.entries.size <= MAX_REMEMBERED) return;
      if (!isWaiting(entry.status)) this.entries.delete(id);
    }
  }
}
