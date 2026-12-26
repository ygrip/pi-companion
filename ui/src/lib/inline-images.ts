import { imagePreviewMime } from './artifact-preview.ts';
import { sharedFileTarget } from './artifact-links.ts';
import { forgetImage, mentionedImage, sessionImage, whenVisible } from './session-images.ts';
import { errorMessage } from './toast.svelte.ts';
import type { TempFile } from './types.ts';

type InlineImageOptions = { sessionId: string; files: TempFile[]; onopen: (image: { id: string; name: string }, source: HTMLElement) => void };

/**
 * Show local images a reply contains (`![chart](out/chart.png)`). Markdown leaves a placeholder that
 * names the file; the picture comes from the session's shared files or from the computer running Pi.
 */
export function inlineImages(node: HTMLElement, initial: InlineImageOptions) {
  let options = initial;
  const waiting = new Set<() => void>();

  async function resolve(reference: string) {
    const { sessionId, files } = options;
    const shared = sharedFileTarget(reference, sessionId, files, location.origin);
    if (shared?.kind === 'file') return shared.file;
    if (!imagePreviewMime({ name: reference.split(/[?#]/)[0] })) throw new Error('This image format cannot be shown here.');
    return mentionedImage(sessionId, reference);
  }

  async function show(host: HTMLElement) {
    const reference = host.dataset.imageRef ?? '';
    const name = host.dataset.imageAlt || reference.split(/[\\/]/).at(-1) || 'Image';
    const { sessionId } = options;
    host.dataset.state = 'loading';
    host.textContent = name;
    try {
      const file = await resolve(reference);
      const url = await sessionImage(sessionId, file);
      const image = document.createElement('img');
      image.src = url;
      image.alt = name;
      const button = document.createElement('button');
      button.type = 'button';
      button.setAttribute('aria-label', 'Preview ' + name);
      button.append(image);
      button.dataset.sessionImage = file.id;
      button.dataset.imageName = file.name;
      button.onclick = () => options.onopen(file, button);
      host.replaceChildren(button);
      host.dataset.state = 'ready';
    } catch (error) {
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.textContent = 'Try again';
      retry.onclick = () => { forgetImage(sessionId, reference); void show(host); };
      host.replaceChildren(`${name}: ${errorMessage(error)} `, retry);
      host.dataset.state = 'error';
    }
  }

  function scan() {
    for (const host of node.querySelectorAll<HTMLElement>('[data-image-ref]:not([data-state])')) {
      host.dataset.state = 'waiting';
      const stop = whenVisible(host, () => { waiting.delete(stop); void show(host); });
      waiting.add(stop);
    }
  }

  scan();
  const observer = new MutationObserver(scan);
  observer.observe(node, { childList: true, subtree: true });
  return {
    update(next: InlineImageOptions) { options = next; },
    destroy() {
      observer.disconnect();
      for (const stop of waiting) stop();
    }
  };
}

/** Pictures shown in the same turn as `source`: from the person's message to the next one. */
export function turnImages(source: HTMLElement): HTMLElement[] {
  const line = source.closest<HTMLElement>('.stream > ol > li');
  if (!line) return [source];
  const lines = [line];
  const isMessage = (item: Element) => item.classList.contains('user');
  // What the person attached is its own set.
  if (!isMessage(line)) {
    for (let item = line.previousElementSibling; item && !isMessage(item); item = item.previousElementSibling) lines.unshift(item as HTMLElement);
    for (let item = line.nextElementSibling; item && !isMessage(item); item = item.nextElementSibling) lines.push(item as HTMLElement);
  }
  return lines.flatMap(item => [...item.querySelectorAll<HTMLElement>('[data-session-image]')]);
}
