<script lang="ts">
  import SessionImage from './SessionImage.svelte';
  import type { ViewerImage } from './ImageViewer.svelte';

  /** One picture is shown whole; several become a row to scroll through. */
  let { sessionId, images, onopen }: { sessionId: string; images: ViewerImage[]; onopen: (image: ViewerImage, source: HTMLElement) => void } = $props();
</script>

{#if images.length === 1}
  <SessionImage {sessionId} file={images[0]} onopen={source => onopen(images[0], source)} />
{:else if images.length}
  <div class="images" role="group" aria-label="{images.length} images">
    {#each images as image (image.id)}<SessionImage {sessionId} file={image} tile onopen={source => onopen(image, source)} />{/each}
  </div>
{/if}

<style>
  .images { display: flex; gap: 10px; margin: 4px -4px 8px; padding: 4px 4px 10px; overflow-x: auto; overscroll-behavior-x: contain; scroll-snap-type: x proximity; scrollbar-width: thin; }
</style>
