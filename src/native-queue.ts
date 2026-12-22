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

  /**
   * The tracked message Pi just delivered in a form that no longer matches its text.
   * Pi gives extensions no admission identity, and a later extension may have swallowed any tracked
   * message before it was queued. Only a single candidate can be named; otherwise nothing is taken.
   */
  takeRewritten(): QueuedMessage | undefined {
    const waiting = this.messages.filter(message => !message.overtaken);
    if (waiting.length !== 1) return undefined;
    return this.remove(waiting[0]);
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

