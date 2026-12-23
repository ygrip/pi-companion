<script lang="ts">
  import Icon from './Icon.svelte';
  import { isWaiting, statusLabel, type PendingMessage } from './outbox.ts';

  let { items, onedit, ondismiss }: {
    items: PendingMessage[];
    onedit?: (item: PendingMessage) => void;
    ondismiss: (item: PendingMessage) => void;
  } = $props();
</script>

{#if items.length}
  <ul class="pending" aria-label="Messages waiting for Pi" aria-live="polite">
    {#each items as item (item.id)}
      <li class:failed={!isWaiting(item.status)}>
        <div class="copy">
          <p class="status">{statusLabel(item)}</p>
          <p class="text" title={item.text}>{item.text}</p>
          {#if item.message}<p class="note">{item.message}</p>{/if}
        </div>
        {#if !isWaiting(item.status) || !onedit}
          <div class="actions">
            {#if onedit}<button type="button" class="btn btn-ghost btn-sm" onclick={() => onedit(item)}>Edit again</button>{/if}
            <button type="button" class="btn btn-ghost btn-icon" aria-label="Dismiss message: {item.text.slice(0, 60)}" onclick={() => ondismiss(item)}><Icon name="close" size={14} /></button>
          </div>
        {/if}
      </li>
    {/each}
  </ul>
{/if}

<style>
  .pending { display: flex; flex-direction: column; gap: 6px; margin: 0 0 8px; padding: 0; list-style: none; max-height: 30vh; overflow-y: auto; }
  li { display: flex; align-items: flex-start; gap: 8px; padding: 6px 10px; border-radius: var(--radius); background: var(--pending-surface, var(--surface-2)); min-width: 0; }
  li.failed { background: var(--danger-soft); }
  .copy { flex: 1; min-width: 0; }
  p { margin: 0; overflow-wrap: anywhere; }
  .status { font-size: 12px; color: var(--text-2); }
  .failed .status { color: var(--danger); }
  .text { display: -webkit-box; overflow: hidden; -webkit-box-orient: vertical; -webkit-line-clamp: 2; line-clamp: 2; white-space: pre-wrap; }
  .note { font-size: 12px; color: var(--text-3); }
  .actions { display: flex; flex: none; gap: 4px; }
</style>
