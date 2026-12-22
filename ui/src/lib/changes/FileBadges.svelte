<script lang="ts">
  import type { Row } from './review.ts';
  let { file }: { file: Row } = $props();
</script>

<span class="badges">
  {#if file.isNew}<span>New</span>{:else if file.deleted}<span>Deleted</span>
  {:else if file.oldPath && file.newPath && file.oldPath !== file.newPath}
    <span>{#if file.isCopy}Copied{:else}Renamed{/if}</span>
  {/if}
  {#if file.entry?.attribution === 'session'}<span>Session edit · may be mixed</span>{:else}<span>Author unknown</span>{/if}
  {#if file.binary}<span>Binary</span>{:else if file.truncated}<span>Truncated</span>
  {:else if file.entry?.omitted === 'blocked'}<span>Blocked</span>
  {:else if file.entry?.omitted === 'confirm'}<span>Hidden</span>
  {:else if file.previewUnavailable}<span>No preview</span>{/if}
  {#if file.stats}<b>+{file.stats.additions} −{file.stats.deletions}</b>{:else}<b>Stats unknown</b>{/if}
</span>

<style>
  .badges { display: flex; flex-wrap: wrap; gap: 4px; align-items: center; font-size: .75rem; color: var(--text-2); font-weight: 500; }
  .badges span { border: 1px solid var(--border-strong); padding: 2px 6px; border-radius: 8px; background: var(--surface); }
  b { color: var(--text); font-variant-numeric: tabular-nums; }
</style>
