/**
 * Pi's queue of steer and follow-up messages as seen from the `input` hook, local and remote together.
 *
 * The hook runs before Pi expands skills and templates, and before later extensions rewrite or
 * swallow the text, so what Pi takes out of its queue does not always match what was seen going in.
 */
import type { DeliverAs } from './protocol.js';

export type QueuedMessage = {
  submissionId?: string;
  text: string;
  deliverAs: DeliverAs;
  /** Pi delivered a later message first, so this one never reached its queue. */
  overtaken?: boolean;
};

export class NativeQueue {
  private messages: QueuedMessage[] = [];

  get size() {
    return this.messages.length;
  }

  add(message: QueuedMessage) {
    this.messages.push(message);
  }

  /** Empty the queue and return what was in it. */
  drain() {
    const drained = this.messages;
    this.messages = [];
    return drained;
  }

  /** The tracked message Pi just delivered with exactly this text. */
  takeExact(text: string): QueuedMessage | undefined {
    const ordered = this.deliveryOrder();
    const index = ordered.findIndex(message => message.text.trim() === text.trim());
    if (index < 0) return undefined;
    for (const earlier of ordered.slice(0, index)) earlier.overtaken = true;
    return this.remove(ordered[index]);
  }

  /** The tracked message Pi just delivered in a form that no longer matches its text. */
  takeRewritten(): QueuedMessage | undefined {
    const waiting = this.deliveryOrder().filter(message => !message.overtaken);
    const next = waiting[0];
    if (!next || !canBeConfirmedByRewrite(next, waiting)) return undefined;
    return this.remove(next);
  }

  /** Pi delivers every steer before any follow-up, each in arrival order. */
  private deliveryOrder() {
    const steers = this.messages.filter(message => message.deliverAs === 'steer');
    const followUps = this.messages.filter(message => message.deliverAs !== 'steer');
    return [...steers, ...followUps];
  }

  private remove(message: QueuedMessage) {
    this.messages.splice(this.messages.indexOf(message), 1);
    return message;
  }
}

/**
 * Skills and templates always change their text. A plain remote message may only be assumed
 * rewritten when no local message is waiting that could be the one Pi delivered.
 */
function canBeConfirmedByRewrite(next: QueuedMessage, waiting: QueuedMessage[]) {
  if (!next.submissionId || next.text.startsWith('/')) return true;
  return waiting.every(message => message.submissionId);
}
