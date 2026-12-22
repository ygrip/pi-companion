import assert from 'node:assert/strict';
import { test } from 'node:test';
import { localLinks } from '../ui/src/lib/local-links.ts';
import type { ActivityEntry, ActivityKind } from '../ui/src/lib/activity.ts';

const entry = (kind: ActivityKind, body: string): ActivityEntry => ({ id: 0, kind, title: 'bash', body, at: 0 });

test('links printed by tools are listed newest first, once each, without punctuation', () => {
  const links = localLinks([
    entry('tool', '  url: "http://127.0.0.1:4387/session/7d7c"\n'),
    entry('assistant', 'Dev server at http://localhost:5173/. Again: http://localhost:5173/, docs at https://example.com'),
  ]);
  assert.deepEqual(links.map(link => link.url), ['http://localhost:5173/', 'http://127.0.0.1:4387/session/7d7c']);
  assert.equal(links[1].label, '127.0.0.1:4387/session/7d7c');
});

test('only agent output counts and the list is bounded', () => {
  assert.deepEqual(localLinks([entry('user', 'http://localhost:1111'), entry('notice', 'http://localhost:2222')]), []);
  const many = Array.from({ length: 9 }, (_, index) => entry('tool', `http://localhost:${3000 + index}`));
  assert.deepEqual(localLinks(many).map(link => link.url), [8, 7, 6, 5].map(index => `http://localhost:${3000 + index}`));
});
