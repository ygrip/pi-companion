/** Client half of the daemon's live view protocol (server/src/live). */

export type LiveViewport = { width: number; height: number; scale: number; mobile: boolean };
export type LiveMode = 'phone' | 'desktop';

export type LiveEvent =
  | { type: 'page'; address: string; path: string | null; title?: string; back: boolean; forward: boolean }
  | { type: 'loading'; loading: boolean }
  | { type: 'focus'; editable: boolean; options: { label: string; disabled: boolean }[] | null; selected?: number }
  | { type: 'dialog'; kind: string; message: string; value?: string }
  | { type: 'dialogClosed' }
  | { type: 'notice'; message: string }
  | { type: 'ended'; message: string };

const DESKTOP_WIDTH = 1280;

/** The page size to ask for, given the room on this screen. */
export function liveViewport(mode: LiveMode, width: number, height: number, pixelRatio: number): LiveViewport {
  // Twice the pixels is sharp on every phone; three times only makes pictures slower to send.
  const scale = Math.min(2, Math.max(1, pixelRatio || 1));
  if (mode === 'phone' || width >= DESKTOP_WIDTH) {
    return { width: Math.round(width), height: Math.round(height), scale, mobile: mode === 'phone' };
  }
  return { width: DESKTOP_WIDTH, height: Math.round(DESKTOP_WIDTH * height / width), scale: 1, mobile: false };
}

/** The `/ws/live/<token>` address and page path for a `/bridge/<token>/path` link. */
export function liveTarget(linkPath: string) {
  const match = /^\/bridge\/([a-z0-9]+)(\/.*)?$/i.exec(linkPath);
  if (!match) return undefined;
  return { socketPath: '/ws/live/' + match[1], pagePath: match[2] || '/' };
}

export type KeyRequest = { type: 'key'; key: string; modifiers: number };

const NAMED_KEYS = new Set(['Backspace', 'Tab', 'Enter', 'Escape', 'PageUp', 'PageDown', 'End', 'Home', 'ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown', 'Delete']);

/** A hardware key for the page, or nothing for modifiers alone and keys the browser should keep. */
export function keyRequest(event: Pick<KeyboardEvent, 'key' | 'altKey' | 'ctrlKey' | 'metaKey' | 'shiftKey' | 'isComposing'>): KeyRequest | undefined {
  if (event.isComposing) return undefined;
  if (!NAMED_KEYS.has(event.key) && [...event.key].length !== 1) return undefined;
  const modifiers = Number(event.altKey) + 2 * Number(event.ctrlKey) + 4 * Number(event.metaKey) + 8 * Number(event.shiftKey);
  return { type: 'key', key: event.key, modifiers };
}

/** Held in the hidden field so Backspace on an "empty" field still tells us something was deleted. */
export const SENTINEL = '\u200b';

/**
 * What an on-screen keyboard changed. Suggestions and glide typing replace whole words, so compare
 * the field before and after instead of trusting single key events.
 */
export function typedChange(before: string, after: string): { erase: number; insert: string } {
  const old = [...before];
  const next = [...after];
  let same = 0;
  while (same < old.length && same < next.length && old[same] === next[same]) same++;
  return { erase: old.length - same, insert: next.slice(same).join('') };
}

type Point = { x: number; y: number };
type Send = (message: Record<string, unknown>) => void;
type GestureOptions = { send: Send; locate: (point: Point) => Point; ratio: () => number; now?: () => number; hold?: (run: () => void, ms: number) => () => void };

const TAP_SLOP = 8;
const HOLD_MS = 350;
const DOUBLE_MS = 350;

const holdTimer = (run: () => void, ms: number) => {
  const timer = setTimeout(run, ms);
  return () => clearTimeout(timer);
};

/**
 * One finger: a tap clicks, a swipe scrolls, and holding first drags. A mouse is passed on as it is.
 */
export class LiveGestures {
  private start?: Point;
  private last?: Point;
  private mode: 'idle' | 'pressed' | 'scroll' | 'drag' | 'mouse' = 'idle';
  private cancelHold?: () => void;
  private lastTap = { at: -Infinity, x: 0, y: 0, clicks: 0 };
  private readonly options: GestureOptions;

  constructor(options: GestureOptions) {
    this.options = options;
  }

  private pointer(kind: string, point: Point, extra: Record<string, unknown> = {}) {
    this.options.send({ type: 'pointer', kind, ...this.options.locate(point), ...extra });
  }

  private clicks(point: Point) {
    const now = (this.options.now ?? (() => performance.now()))();
    const near = Math.hypot(point.x - this.lastTap.x, point.y - this.lastTap.y) < TAP_SLOP * 3;
    const clicks = near && now - this.lastTap.at < DOUBLE_MS ? Math.min(3, this.lastTap.clicks + 1) : 1;
    this.lastTap = { at: now, x: point.x, y: point.y, clicks };
    return clicks;
  }

  down(point: Point, mouse?: { right: boolean; modifiers: number }) {
    this.start = this.last = point;
    if (mouse) {
      this.mode = 'mouse';
      this.pointer('down', point, { ...mouse, clicks: this.clicks(point) });
      return;
    }
    this.mode = 'pressed';
    this.cancelHold = (this.options.hold ?? holdTimer)(() => {
      if (this.mode !== 'pressed') return;
      this.mode = 'drag';
      this.pointer('move', point);
      this.pointer('down', point, { clicks: 1 });
    }, HOLD_MS);
  }

  move(point: Point) {
    if (this.mode === 'pressed' && this.start && Math.hypot(point.x - this.start.x, point.y - this.start.y) > TAP_SLOP) {
      this.cancelHold?.();
      this.mode = 'scroll';
    }
    if (this.mode === 'scroll' && this.start && this.last) {
      const ratio = this.options.ratio();
      // The page moves with the finger; the position stays where the swipe began, so one area scrolls.
      this.pointer('wheel', this.start, { dx: (this.last.x - point.x) * ratio, dy: (this.last.y - point.y) * ratio });
      this.last = point;
    } else if (this.mode === 'drag' || this.mode === 'mouse' || this.mode === 'idle') this.pointer('move', point);
  }

  up(point: Point, mouse?: { right: boolean; modifiers: number }) {
    this.cancelHold?.();
    if (this.mode === 'mouse') this.pointer('up', point, { ...mouse, clicks: this.lastTap.clicks });
    else if (this.mode === 'drag') this.pointer('up', point, { clicks: 1 });
    else if (this.mode === 'pressed') {
      const clicks = this.clicks(point);
      this.pointer('move', point);
      this.pointer('down', point, { clicks });
      this.pointer('up', point, { clicks });
    }
    this.mode = 'idle';
  }

  /** The system took the gesture over: release what the page thinks is held, but click nothing. */
  cancel() {
    this.cancelHold?.();
    if ((this.mode === 'drag' || this.mode === 'mouse') && this.last) this.pointer('up', this.last, { clicks: 1 });
    this.mode = 'idle';
  }

  wheel(point: Point, dx: number, dy: number, modifiers: number) {
    const ratio = this.options.ratio();
    this.pointer('wheel', point, { dx: dx * ratio, dy: dy * ratio, modifiers });
  }
}
