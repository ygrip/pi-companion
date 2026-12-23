<script lang="ts">
  import Icon from './Icon.svelte';
  import type { LocalLink } from './local-links.ts';

  let { links, onopen }: { links: LocalLink[]; onopen: (url: string) => void } = $props();
</script>

{#if links.length}
  <nav class="local-links" aria-label="Local servers mentioned in this session">
    <span class="local-links-title">Local servers</span>
    <ul>
      {#each links as link (link.url)}
        <li><button type="button" class="btn btn-ghost" title={link.url} aria-haspopup="dialog" onclick={() => onopen(link.url)}><Icon name="maximize" size={16} /><span>{link.label}</span></button></li>
      {/each}
    </ul>
  </nav>
{/if}

<style>
  .local-links { display: grid; gap: 2px; min-width: 0; margin-block: 8px; }
  .local-links-title { padding: 0 8px; font-size: .75rem; color: var(--text-3); }
  ul { margin: 0; padding: 0; list-style: none; }
  button { width: 100%; justify-content: flex-start; }
  button span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
</style>
