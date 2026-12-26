<script lang="ts">
  import Icon from './Icon.svelte';
  import { lastLines, plainTerminal, terminalSegments } from './terminal-output.ts';
  import { toasts } from './toast.svelte.ts';

  /** Rendering is cheap up to here; longer output starts at its end, where the result is. */
  const SHOWN_LINES = 400;
  let { text, label, live = false, failed = false }: { text: string; label: string; live?: boolean; failed?: boolean } = $props();
  let all = $state(false);
  let wrap = $state(true);
  let view = $state<HTMLElement>();
  let atEnd = true;
  const shown = $derived.by(() => {
    if (all) return { text, hidden: 0, total: lastLines(text, 1).total };
    return lastLines(text, SHOWN_LINES);
  });
  const segments = $derived(terminalSegments(shown.text));

  $effect(() => {
    void segments;
    if (live && atEnd && view) view.scrollTop = view.scrollHeight;
  });

  async function copy() {
    try {
      await navigator.clipboard.writeText(plainTerminal(text));
      toasts.show('Output copied.');
    } catch { toasts.show('Copying is not available here. Select the text instead.', 'error'); }
  }
</script>

<div class="terminal" class:failed>
  <div class="tools">
    <span>{shown.total} {#if shown.total === 1}line{:else}lines{/if}</span>
    <button type="button" class="btn btn-ghost" aria-pressed={wrap} onclick={() => wrap = !wrap}>Wrap</button>
    <button type="button" class="btn btn-ghost" aria-label="Copy output" onclick={copy}><Icon name="copy" size={14} />Copy</button>
  </div>
  {#if shown.hidden}<button type="button" class="btn btn-ghost earlier" onclick={() => all = true}>Show {shown.hidden} earlier {#if shown.hidden === 1}line{:else}lines{/if}</button>{/if}
  <!-- svelte-ignore a11y_no_noninteractive_tabindex (keyboard scrolling) -->
  <pre class:wrap role="region" aria-label={label} tabindex="0" bind:this={view}
    onscroll={() => { if (view) atEnd = view.scrollHeight - view.scrollTop - view.clientHeight < 8; }}>{#each segments as part}{#if part.className || part.color}<span class={part.className} style:color={part.color}>{part.text}</span>{:else}{part.text}{/if}{/each}</pre>
</div>

<style>
  /* A terminal keeps its dark screen in both themes, so program colours stay readable. */
  .terminal { overflow: hidden; border: 1px solid var(--border); border-radius: var(--clay-radius-sm); background: #1b1d22; color: #e4e6eb; }
  .failed { border-left: 3px solid var(--danger); }
  .tools { display: flex; align-items: center; gap: 2px; padding: 0 4px 0 12px; border-bottom: 1px solid rgb(255 255 255 / .08); }
  .tools span { flex: 1; font-size: .74rem; color: #a4aab6; }
  .tools .btn, .earlier { min-height: 40px; padding-inline: 10px; font-size: .76rem; color: #c9ced8; background: transparent; box-shadow: none; }
  .tools .btn:hover, .earlier:hover { color: #fff; }
  .tools [aria-pressed=true] { color: #f7c65c; }
  .earlier { width: 100%; justify-content: center; border-radius: 0; }
  pre { margin: 0; padding: 10px 12px 12px; max-height: 45dvh; overflow: auto; overscroll-behavior: contain; background: transparent; font: .78rem/1.55 var(--mono); white-space: pre; tab-size: 4; user-select: text; }
  pre:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
  .wrap { white-space: pre-wrap; overflow-wrap: anywhere; }
  .bold { font-weight: 700; } .dim { opacity: .65; } .italic { font-style: italic; } .underline { text-decoration: underline; }
  .c0, .c8 { color: #8b93a1; } .c1, .c9 { color: #ff8a80; } .c2, .c10 { color: #7ddc9a; } .c3, .c11 { color: #f7c65c; }
  .c4, .c12 { color: #86b7ff; } .c5, .c13 { color: #d7a3ff; } .c6, .c14 { color: #74d7dd; } .c7, .c15 { color: #f4f5f7; }
</style>
