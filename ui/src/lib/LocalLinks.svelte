<script lang="ts">
  import Icon from './Icon.svelte';
  import type { LocalLink } from './local-links.ts';

  let { links, onopen }: { links: LocalLink[]; onopen: (url: string) => void } = $props();
</script>

{#if links.length}
  <nav class="local-links" aria-label="Local servers mentioned in this session">
    <span class="local-links-title">Local</span>
    <ul>
      {#each links as link (link.url)}
        <li><button type="button" class="btn btn-ghost btn-sm" title={link.url} aria-haspopup="dialog" onclick={() => onopen(link.url)}><Icon name="maximize" size={14} /><span>{link.label}</span></button></li>
      {/each}
    </ul>
  </nav>
{/if}

<style>
  .local-links { display: flex; align-items: center; gap: 8px; padding: 6px 12px; border-bottom: 1px solid var(--border); min-width: 0; }
  .local-links-title { flex: none; font-size: 12px; color: var(--text-3); }
  ul { display: flex; gap: 6px; margin: 0; padding: 0; list-style: none; overflow-x: auto; min-width: 0; }
  li { flex: none; }
  button { max-width: 70vw; }
  button span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
</style>
