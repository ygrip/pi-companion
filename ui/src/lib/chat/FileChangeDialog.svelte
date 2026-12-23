<script lang="ts">
  import Icon from '../Icon.svelte';
  import type { FileChangeDetail } from './conversation.ts';

  let { detail, onclose }: { detail: FileChangeDetail | null; onclose: () => void } = $props();
  let dialog = $state<HTMLDialogElement | null>(null);

  $effect(() => {
    if (!dialog) return;
    if (detail && !dialog.open) dialog.showModal();
    else if (!detail && dialog.open) dialog.close();
  });
</script>

<dialog bind:this={dialog} aria-label={detail?.title} onclose={onclose}>
  {#if detail}
    <form method="dialog"><button class="btn btn-ghost btn-icon" aria-label="Close file change"><Icon name="close" /></button></form>
    <h2>{detail.title}</h2><code>{detail.snippet}</code>
    {#each detail.patches as patch, index}
      <p>{#if detail.isWrite}Written content · previous file not captured{:else}Edit {index + 1} · captured lines{/if}</p>
      {#if patch.length}
        <!-- svelte-ignore a11y_no_noninteractive_tabindex (keyboard scrolling) -->
        <pre class="patch" role="region" aria-label="Captured lines {index + 1}" tabindex="0">{#each patch as line}<span class={line.kind}>{line.marker} {line.text}</span>{/each}</pre>
      {:else}<p>No text changes in the captured lines.</p>{/if}
    {:else}<p>No file content was captured for this operation.</p>{/each}
    {#if detail.result}<h3>Tool result</h3><pre>{detail.result}</pre>{/if}
  {/if}
</dialog>

<style>
  dialog { background: var(--surface); color: var(--text); border: 1px solid var(--border); border-radius: var(--clay-radius); box-shadow: var(--clay-raised); margin: auto; padding: 16px; max-height: 92dvh; width: min(92vw,800px); }
  dialog::backdrop { background: var(--overlay); }
  form { float: right; }
  h2 { font-size: 1.1rem; }
  code, pre { white-space: pre-wrap; font-size: .82rem; overflow-wrap: anywhere; }
  pre { background: var(--code-bg); padding: 10px; border-radius: var(--radius); overflow: auto; max-height: 45dvh; }
  .patch { white-space: pre; }
  .patch span { display: block; width: max-content; min-width: 100%; }
  .patch :global(.add) { background: var(--diff-add); }
  .patch :global(.del) { background: var(--diff-del); }
</style>
