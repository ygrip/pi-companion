/** Bounded, throttled partial output of running tools. */
import { looksLikeSecret } from './sensitive.ts';

const INTERVAL_MS = 750;
const MAX_TEXT = 600;
const MAX_TRACKED = 64;

export class ToolProgress {
  private readonly sent = new Map<string, { at: number; text: string }>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  /** The tail of new output worth showing, or undefined when nothing should be sent yet. */
  next(toolCallId: string, partialResult: unknown): string | undefined {
    const previous = this.sent.get(toolCallId);
    if (previous && this.now() - previous.at < INTERVAL_MS) return undefined;
    const text = this.tail(partialResult);
    if (!text || text === previous?.text) return undefined;
    this.sent.set(toolCallId, { at: this.now(), text });
    const oldest = this.sent.keys().next().value;
    if (this.sent.size > MAX_TRACKED && oldest !== undefined) this.sent.delete(oldest);
    return text;
  }

  finish(toolCallId: string) {
    this.sent.delete(toolCallId);
  }

  private tail(partialResult: unknown) {
    const content = (partialResult as { content?: unknown } | undefined)?.content;
    if (!Array.isArray(content)) return '';
    const text = content.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n').trimEnd();
    if (looksLikeSecret(text)) return '[Output hidden: it looks like it contains a secret]';
    if (text.length <= MAX_TEXT) return text;
    return '…' + text.slice(-MAX_TEXT);
  }
}
