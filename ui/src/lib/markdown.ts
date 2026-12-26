import DOMPurify from 'dompurify';
import type { HLJSApi } from 'highlight.js';
import { Marked, type MarkedExtension } from 'marked';
import type { Mermaid } from 'mermaid';

function escapeAttribute(text: string) {
  const escapes: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  return text.replace(/[&<>"']/g, character => escapes[character]);
}

/**
 * A local image becomes a placeholder that `inlineImages` fills with an authenticated copy. A remote
 * one becomes a link: loading it would tell another server that, and when, this reply was read.
 */
export function imageHtml(href: string, alt: string) {
  const name = escapeAttribute(alt);
  if (/^data:image\/(?:png|jpeg|gif|webp);base64,/i.test(href)) return `<img src="${escapeAttribute(href)}" alt="${name}">`;
  if (/^https?:\/\//i.test(href)) return `<a href="${escapeAttribute(href)}">${name || 'Image'}</a>`;
  let reference = href;
  // Markdown writes spaces in a path as %20; the computer knows the real name.
  if (!/^file:/i.test(href)) {
    try { reference = decodeURIComponent(href); } catch { /* A literal % in the name. */ }
  }
  return `<span class="inline-image" data-image-ref="${escapeAttribute(reference)}" data-image-alt="${name}">${name}</span>`;
}

/**
 * Pi's replies are Markdown. Render them to sanitized HTML; code highlighting and Mermaid
 * diagrams are applied afterwards by the `prettify` action, loading their libraries lazily.
 */
const markdownOptions: MarkedExtension = {
  gfm: true,
  breaks: true,
  renderer: {
    link(token) {
      if (!/^file:\/\//i.test(token.href)) return false;
      // DOMPurify removes file: hrefs. Keep the reference as inert data so Companion's
      // delegated handler can request explicit confirmation through the scoped bridge.
      const reference = escapeAttribute(token.href);
      return `<a href="#" data-bridge-ref="${reference}">${this.parser.parseInline(token.tokens)}</a>`;
    },
    image(token) { return imageHtml(token.href, token.text); }
  }
};
const markdown = new Marked(markdownOptions);

// Host output can contain arbitrary HTML. Display it literally, including remote images.
const outputMarkdown = new Marked(markdownOptions, {
  renderer: {
    html(token) { return escapeOutput(token.raw); },
    image(token) { return escapeOutput(token.raw); }
  }
});

function escapeOutput(text: string) {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

export function renderOutputMarkdown(text: string) {
  return DOMPurify.sanitize(outputMarkdown.parse(text, { async: false }), { FORBID_TAGS: ['img', 'style', 'form', 'input'] });
}

export function renderMarkdown(text: string) {
  return DOMPurify.sanitize(markdown.parse(text, { async: false }));
}

type Hljs = HLJSApi;

let hljs: Promise<Hljs> | null = null;
let mermaid: Promise<Mermaid> | null = null;
let diagramId = 0;

function loadHljs() {
  hljs ??= import('highlight.js/lib/common').then((module) => module.default);
  return hljs;
}

function loadMermaid() {
  mermaid ??= import('mermaid').then((module) => module.default);
  return mermaid;
}

function mermaidTheme() {
  return document.documentElement.dataset.theme === 'light' ? 'neutral' : 'dark';
}

async function highlight(root: HTMLElement) {
  const blocks = root.querySelectorAll<HTMLElement>('pre code:not(.hljs):not(.language-mermaid)');
  if (!blocks.length) return;
  const lib = await loadHljs();
  for (const block of blocks) {
    const lang = /language-([\w-]+)/.exec(block.className)?.[1];
    if (lang && !lib.getLanguage(lang)) block.className = block.className.replace(/language-[\w-]+/, '');
    lib.highlightElement(block);
  }
}

async function diagrams(root: HTMLElement) {
  const blocks = root.querySelectorAll<HTMLElement>('pre > code.language-mermaid');
  if (!blocks.length) return;
  const lib = await loadMermaid();
  lib.initialize({ startOnLoad: false, securityLevel: 'strict', theme: mermaidTheme() });
  for (const block of blocks) {
    const pre = block.parentElement;
    if (!pre?.isConnected) continue;
    try {
      const { svg } = await lib.render('pc-mermaid-' + ++diagramId, block.textContent ?? '');
      const figure = document.createElement('figure');
      figure.className = 'mermaid-diagram';
      figure.innerHTML = svg;
      pre.replaceWith(figure);
    } catch {
      // Incomplete or invalid diagram (often mid-stream): leave the source visible.
      block.classList.add('hljs');
    }
  }
}

/**
 * Svelte action: highlight code and draw diagrams inside rendered Markdown.
 * `final` is false while text is still streaming; diagrams wait for the final text.
 */
export function prettify(node: HTMLElement, params: { text: string; final: boolean }) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const run = ({ final }: { text: string; final: boolean }) => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      void highlight(node);
      if (final) void diagrams(node);
    }, final ? 0 : 250);
  };
  run(params);
  return {
    update: run,
    destroy: () => clearTimeout(timer)
  };
}
