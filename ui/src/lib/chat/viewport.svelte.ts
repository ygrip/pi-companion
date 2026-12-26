import { tick } from 'svelte';
import { atBottom } from './conversation.ts';
import type { Panel, Workspace } from './workspace.svelte.ts';

export class TranscriptScroll {
  following = $state(true);
  private view?: HTMLElement;
  private pinnedTop = -1;

  track = (node: HTMLElement) => {
    this.view = node;
    const observer = new ResizeObserver(() => {
      if (this.following) this.pin();
      else if (atBottom(node)) this.following = true;
    });
    observer.observe(node);
    if (node.firstElementChild) observer.observe(node.firstElementChild);
    this.pin();
    return { destroy: () => { observer.disconnect(); this.view = undefined; } };
  };

  private pin() {
    if (!this.view) return;
    this.view.scrollTop = this.view.scrollHeight;
    this.pinnedTop = this.view.scrollTop;
  }

  scroll = () => {
    const view = this.view;
    if (!view) return;
    // Only moving up leaves the end. The browser also scrolls down by itself when the composer
    // grows, and a scroll from the previous pin can arrive after the next streaming update.
    if (this.following && view.scrollTop >= this.pinnedTop) return;
    this.following = atBottom(view);
  };

  follow = () => {
    this.following = true;
    this.pin();
  };

  latest = () => {
    this.follow();
    this.view?.focus({ preventScroll: true });
  };

  // Reflow changes line counts. Keep the first visible event at the same offset.
  anchor() {
    const view = this.view;
    if (!view || this.following) return;
    const top = view.getBoundingClientRect().top;
    const row = Array.from(view.querySelectorAll<HTMLElement>('[data-event]')).find(item => item.getBoundingClientRect().bottom > top);
    if (!row) return;
    const offset = row.getBoundingClientRect().top;
    return () => {
      if (row.isConnected && !this.following) view.scrollTop += row.getBoundingClientRect().top - offset;
    };
  }
}

export class Inspector {
  split = $state(false);
  transcript = new TranscriptScroll();
  private trigger?: HTMLElement;
  private root?: HTMLElement;

  layout = (node: HTMLElement) => {
    this.root = node;
    const viewport = window.visualViewport;
    const resize = () => {
      const top = node.getBoundingClientRect().top;
      if (viewport && viewport.scale === 1) {
        const space = viewport.height + viewport.offsetTop - top;
        node.style.maxHeight = `${Math.max(100, space)}px`;
      } else node.style.removeProperty('max-height');
    };
    const observer = new ResizeObserver(() => {
      this.split = node.clientWidth >= 920;
      resize();
    });
    observer.observe(node);
    // A banner or status above can disappear and move the node without resizing it, because
    // max-height still caps it. The parent does resize then, so the cap is measured again.
    if (node.parentElement) observer.observe(node.parentElement);
    viewport?.addEventListener('resize', resize);
    viewport?.addEventListener('scroll', resize);
    resize();
    return { destroy: () => {
      observer.disconnect();
      viewport?.removeEventListener('resize', resize);
      viewport?.removeEventListener('scroll', resize);
    } };
  };

  async show(chat: Workspace, next: Panel, trigger?: HTMLElement) {
    if (chat.readOnly && next !== 'activity') return;
    if (chat.tab === next) next = 'activity';
    const restore = this.transcript.anchor();
    if (trigger) this.trigger = trigger;
    chat.tab = next;
    if (next === 'files') void chat.refreshFiles();
    await tick();
    restore?.();
    if (next === 'activity') this.trigger?.focus({ preventScroll: true });
    else this.root?.querySelector<HTMLElement>('[data-return]')?.focus({ preventScroll: true });
  }

  escape(event: KeyboardEvent, chat: Workspace) {
    if (event.defaultPrevented || event.key !== 'Escape' || chat.tab === 'activity') return;
    if (document.querySelector('dialog[open], .workspace header details[open]')) return;
    event.preventDefault();
    void this.show(chat, 'activity');
  }
}

// Tables and fenced code scroll independently of the conversation.
export function keyboardBlocks(node: HTMLElement, text: string) {
  const mark = () => {
    for (const block of node.querySelectorAll<HTMLElement>('pre, table')) {
      block.tabIndex = 0;
    }
  };
  mark();
  return { update(next: string) {
    if (next === text) return;
    text = next;
    void tick().then(mark);
  } };
}

export function autosize(node: HTMLTextAreaElement, value: string) {
  let width = -1;
  const resize = () => {
    node.style.height = 'auto';
    node.style.height = `${node.scrollHeight + 2}px`;
  };
  const observer = new ResizeObserver(() => {
    if (width === node.clientWidth) return;
    width = node.clientWidth;
    resize();
  });
  observer.observe(node);
  return {
    update(next: string) {
      if (value === next) return;
      value = next;
      void tick().then(resize);
    },
    destroy: () => observer.disconnect()
  };
}
