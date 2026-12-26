import { imagePreviewMime, MAX_IMAGE_BYTES } from './artifact-preview.ts';
import { companion } from './companion.svelte.ts';
import type { TempFile } from './types.ts';

const MAX_CACHED = 60;
/** How long a failed lookup is remembered, so a reply still being written does not ask again on every word. */
const FAILURE_MS = 30_000;

type Cached<T> = { value: Promise<T>; failedAt?: number };

function cached<T>(store: Map<string, Cached<T>>, key: string, load: () => Promise<T>, evicted?: (value: T) => void): Promise<T> {
  const held = store.get(key);
  if (held && !(held.failedAt && Date.now() - held.failedAt > FAILURE_MS)) {
    store.delete(key);
    store.set(key, held); // Most recently used last.
    return held.value;
  }
  const entry: Cached<T> = { value: load() };
  entry.value.catch(() => { entry.failedAt = Date.now(); });
  store.set(key, entry);
  if (store.size > MAX_CACHED) {
    const [oldest, old] = store.entries().next().value!;
    store.delete(oldest);
    if (evicted) old.value.then(evicted, () => {});
  }
  return entry.value;
}

const urls = new Map<string, Cached<string>>();
const copies = new Map<string, Cached<TempFile>>();

/** An object URL for a shared image. It is fetched once, then reused by every place that shows it. */
export function sessionImage(sessionId: string, file: Pick<TempFile, 'id' | 'name'>): Promise<string> {
  return cached(urls, `${sessionId}/${file.id}`, async () => {
    const type = imagePreviewMime(file);
    if (!type) throw new Error('This image format cannot be shown here.');
    const path = '/api/sessions/' + encodeURIComponent(sessionId) + '/files/' + encodeURIComponent(file.id);
    const blob = await companion.request<Blob>(path, {}, 60_000, 'blob');
    if (blob.size > MAX_IMAGE_BYTES) throw new Error('This image is too large to preview.');
    return URL.createObjectURL(new Blob([blob], { type }));
  }, url => URL.revokeObjectURL(url));
}

/** The shared copy of an image the agent put in a reply. The daemon checks the path before it copies. */
export function mentionedImage(sessionId: string, reference: string): Promise<TempFile> {
  return cached(copies, `${sessionId}\n${reference}`, () => companion.bridgeFile(sessionId, reference));
}

export function forgetImage(sessionId: string, reference: string) {
  copies.delete(`${sessionId}\n${reference}`);
}

/** Run once, when the element is about to scroll into view. */
export function whenVisible(node: Element, run: () => void) {
  if (typeof IntersectionObserver === 'undefined') { run(); return () => {}; }
  const observer = new IntersectionObserver(entries => {
    if (!entries.some(entry => entry.isIntersecting)) return;
    observer.disconnect();
    run();
  }, { rootMargin: '300px' });
  observer.observe(node);
  return () => observer.disconnect();
}
