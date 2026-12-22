<script lang="ts">
  import Icon from '../Icon.svelte';
  import { formatBytes } from '../format.ts';
  import type { Uploads } from './uploads.svelte.ts';
  let { uploads }: { uploads: Uploads } = $props();
</script>

<ul aria-label="Files attached to this message" class="scroll-x">
  {#each uploads.items as item (item.key)}
    <li class:invalid={item.status === 'error'}>
      {#if item.preview && item.status !== 'error'}<img src={item.preview} alt="" onerror={() => uploads.unavailable(item)} />
      {:else if item.status === 'error'}<Icon name="alert" />{:else}<Icon name="file" />{/if}
      <div><strong title={item.file.name}>{item.file.name}</strong>
        {formatBytes(item.file.size)} · {#if item.status === 'uploading'}Uploading…{:else if item.status === 'ready'}Ready{:else}Not attached{/if}
        {#if item.error}<p role="alert">{item.error}</p>{/if}
        {#if item.previewUnavailable && item.status === 'ready'}<p>Preview unavailable. File is still attached.</p>{/if}
      </div>
      <button type="button" class="btn btn-ghost btn-icon" aria-label="Remove attachment: {item.file.name}" title="Remove from this message; uploaded files remain in Shared files" disabled={item.status === 'uploading'} onclick={() => uploads.remove([item])}><Icon name="close" size={16} /></button>
    </li>
  {/each}
</ul>

<style>
  ul { display: flex; gap: 8px; margin: 0; padding: 2px; list-style: none; align-items: flex-start; }
  li { flex: 0 0 min(250px, 95%); display: grid; grid-template-columns: 36px minmax(0,1fr) auto; align-items: center; gap: 6px; padding: 4px; background: var(--surface); border: 1px solid var(--border); border-radius: 12px; font-size: .78rem; color: var(--text-2); }
  img { width: 36px; height: 36px; object-fit: cover; border-radius: 8px; }
  strong { display: block; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: var(--text); }
  .invalid { border-color: var(--danger); color: var(--danger); }
  p { margin: 0; overflow-wrap: anywhere; }
</style>
