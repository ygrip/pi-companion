<script lang="ts">
  import Icon from './Icon.svelte';
  import { sessionImage, whenVisible } from './session-images.ts';
  import type { TempFile } from './types.ts';

  let { sessionId, file, onopen, thumbnail = false, tile = false }: { sessionId: string; file: Pick<TempFile, 'id' | 'name'>; onopen: (source: HTMLElement) => void; thumbnail?: boolean; tile?: boolean } = $props();
  let url = $state('');
  let failed = $state(false);

  function load(node: HTMLElement) {
    let gone = false;
    const stop = whenVisible(node, () => {
      sessionImage(sessionId, file).then(value => { if (!gone) url = value; }, () => { if (!gone) failed = true; });
    });
    return { destroy() { gone = true; stop(); } };
  }
</script>

<button type="button" class="image" class:thumbnail class:tile data-session-image={file.id} data-image-name={file.name} aria-label="Preview {file.name}" title={file.name} onclick={event => onopen(event.currentTarget)} use:load>
  {#if url}<img src={url} alt="" onerror={() => { url = ''; failed = true; }} />
  {:else}<span class="placeholder"><Icon name={failed ? 'alert' : 'image'} size={18} />{#if !thumbnail}{#if failed}{file.name} is no longer available{:else}{file.name}{/if}{/if}</span>{/if}
</button>

<style>
  .image { display: block; max-width: 100%; min-height: 44px; margin: 8px 0 4px; padding: 0; border: 1px solid var(--border); border-radius: var(--clay-radius-sm); background: var(--surface-2); box-shadow: var(--clay-soft); overflow: hidden; cursor: zoom-in; }
  img { display: block; max-width: 100%; max-height: min(46dvh, 420px); object-fit: contain; }
  .placeholder { display: flex; align-items: center; justify-content: center; gap: 8px; min-height: 44px; padding: 10px 14px; font-size: .8rem; color: var(--text-2); }
  .thumbnail { flex: none; width: 56px; height: 56px; margin: 0; border-radius: 12px; }
  .thumbnail img { width: 100%; height: 100%; object-fit: cover; }
  .thumbnail .placeholder { height: 100%; padding: 0; }
  .tile { flex: none; height: 168px; min-width: 96px; max-width: min(78%, 300px); margin: 0; scroll-snap-align: start; }
  .tile img { width: 100%; height: 100%; object-fit: cover; object-position: top; }
  .tile .placeholder { height: 100%; }
</style>
