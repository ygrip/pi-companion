import assert from 'node:assert/strict';
import { test } from 'node:test';
import { keyRequest, LiveGestures, liveTarget, liveViewport, SENTINEL, typedChange } from '../ui/src/lib/live-view.ts';

test('a phone page fits the screen and a desktop page keeps the shape of the screen', () => {
  assert.deepEqual(liveViewport('phone', 393.4, 640.2, 3), { width: 393, height: 640, scale: 2, mobile: true });
  assert.deepEqual(liveViewport('desktop', 400, 800, 3), { width: 1280, height: 2560, scale: 1, mobile: false });
  assert.deepEqual(liveViewport('desktop', 1400, 800, 1), { width: 1400, height: 800, scale: 1, mobile: false });
});

test('a bridge link names its live socket and page', () => {
  assert.deepEqual(liveTarget('/bridge/abc123/shop?q=1'), { socketPath: '/ws/live/abc123', pagePath: '/shop?q=1' });
  assert.deepEqual(liveTarget('/bridge/abc123'), { socketPath: '/ws/live/abc123', pagePath: '/' });
  assert.equal(liveTarget('/bridge/../x'), undefined);
});

test('hardware keys carry their modifiers; modifiers alone and unfinished words are left out', () => {
  const key = (name: string, extra = {}) => keyRequest({ key: name, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, isComposing: false, ...extra });
  assert.deepEqual(key('a', { ctrlKey: true, shiftKey: true }), { type: 'key', key: 'a', modifiers: 10 });
  assert.deepEqual(key('Enter'), { type: 'key', key: 'Enter', modifiers: 0 });
  assert.equal(key('Shift', { shiftKey: true }), undefined);
  assert.equal(key('F5'), undefined);
  assert.equal(key('a', { isComposing: true }), undefined);
});

test('typing on a phone keyboard is compared, so corrected words arrive right', () => {
  assert.deepEqual(typedChange(SENTINEL, SENTINEL + 'h'), { erase: 0, insert: 'h' });
  assert.deepEqual(typedChange(SENTINEL + 'helo wrld', SENTINEL + 'helo world '), { erase: 3, insert: 'orld ' });
  assert.deepEqual(typedChange(SENTINEL, ''), { erase: 1, insert: '' });
  assert.deepEqual(typedChange('a👍', 'a'), { erase: 1, insert: '' }, 'an emoji is one Backspace');
});

function gestures() {
  const sent: any[] = [];
  let hold = () => {};
  let now = 0;
  const live = new LiveGestures({
    send: message => sent.push(message), locate: point => ({ x: point.x / 100, y: point.y / 100 }), ratio: () => 2, now: () => now,
    hold: run => { hold = run; return () => { hold = () => {}; }; }
  });
  return { live, sent, hold: () => hold(), later: (ms: number) => { now += ms; }, kinds: () => sent.map(message => message.kind) };
}

test('a tap clicks once and two quick taps double-click', () => {
  const { live, sent, later, kinds } = gestures();
  live.down({ x: 10, y: 20 });
  live.move({ x: 12, y: 21 });
  live.up({ x: 12, y: 21 });
  assert.deepEqual(kinds(), ['move', 'down', 'up'], 'nothing is sent until it is certain to be a tap');
  assert.deepEqual([sent[1].x, sent[1].clicks], [0.12, 1]);
  later(200);
  live.down({ x: 12, y: 21 });
  live.up({ x: 12, y: 21 });
  assert.equal(sent.at(-1).clicks, 2);
  later(1000);
  live.down({ x: 12, y: 21 });
  live.up({ x: 12, y: 21 });
  assert.equal(sent.at(-1).clicks, 1);
});

test('a swipe scrolls with the finger and never clicks', () => {
  const { live, sent, hold } = gestures();
  live.down({ x: 50, y: 80 });
  live.move({ x: 50, y: 60 });
  hold();
  live.move({ x: 50, y: 50 });
  live.up({ x: 50, y: 50 });
  assert.deepEqual(sent.map(message => [message.kind, message.dy, message.y]), [['wheel', 40, 0.8], ['wheel', 20, 0.8]]);
});

test('holding drags, and an interrupted drag is released', () => {
  const { live, kinds, hold } = gestures();
  live.down({ x: 10, y: 10 });
  hold();
  live.move({ x: 40, y: 10 });
  live.up({ x: 40, y: 10 });
  assert.deepEqual(kinds(), ['move', 'down', 'move', 'up']);
  live.down({ x: 10, y: 10 });
  hold();
  live.cancel();
  assert.deepEqual(kinds().slice(4), ['move', 'down', 'up']);
  live.down({ x: 10, y: 10 });
  live.cancel();
  assert.equal(kinds().length, 7, 'a cancelled tap sends nothing');
});

test('a mouse is passed on with its button', () => {
  const { live, sent } = gestures();
  live.move({ x: 1, y: 1 });
  live.down({ x: 1, y: 1 }, { right: true, modifiers: 2 });
  live.up({ x: 1, y: 1 }, { right: true, modifiers: 2 });
  assert.deepEqual(sent.map(message => [message.kind, message.right, message.modifiers]), [['move', undefined, undefined], ['down', true, 2], ['up', true, 2]]);
});
