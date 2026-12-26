<script lang="ts">
  import type { Row } from './review.ts';
  let { file }: { file: Row } = $props();
</script>

<span class="badges">
  {#if file.binary}<span>Binary</span>{:else if file.truncated}<span>Truncated</span>
  {:else if file.entry?.omitted === 'blocked'}<span>Blocked</span>
  {:else if file.entry?.omitted === 'confirm'}<span>Hidden</span>
  {:else if file.previewUnavailable}<span>No preview</span>{/if}
  {#if file.stats}
    {#if file.stats.additions}<b class="add"><span class="sr-only">Added </span>+{file.stats.additions}</b>{/if}
    {#if file.stats.deletions}<b class="del"><span class="sr-only">Removed </span>−{file.stats.deletions}</b>{/if}
  {/if}
</span>

<style>
  .badges { display: flex; flex: none; gap: 6px; align-items: center; font-size: .75rem; color: var(--text-2); }
  .badges > span { padding: 1px 8px; border-radius: 999px; background: var(--surface-3); }
  b { font-weight: 650; font-variant-numeric: tabular-nums; }
  .add { color: var(--ok); }
  .del { color: var(--danger); }
</style>
