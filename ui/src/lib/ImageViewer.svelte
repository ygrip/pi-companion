<script module lang="ts">
  export type ViewerImage = { id: string; name: string };
  export type ViewerSet = { items: ViewerImage[]; index: number };
</script>

<script lang="ts">
  import { tick, untrack } from 'svelte';
  import Icon from './Icon.svelte';
  import { companion } from './companion.svelte.ts';
  import { sessionImage } from './session-images.ts';
  import { errorMessage, toasts } from './toast.svelte.ts';

  let { sessionId, set, onclose }: { sessionId: string; set: ViewerSet; onclose: () => void } = $props();
  let dialog = $state<HTMLDialogElement>();
  let track = $state<HTMLElement>();
  let strip = $state<HTMLElement>();
  let index = $state(untrack(() => set.index));
  let zoomed = $state(false);
  let saving = $state(false);
  let urls = $state<Record<string, string>>({});
  let errors = $state<Record<string, string>>({});
  let closing = false;
  const items = $derived(set.items);
  const current = $derived(items[index]);

  $effect(() => {
    if (!dialog) return;
    const element = dialog;
    const opener = document.activeElement;
    element.showModal();
    untrack(() => slideTo(index, 'instant'));
    return () => {
      closing = true;
      element.close();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  });

  // The picture on screen and its neighbours, so a swipe never lands on an empty slide.
  $effect(() => {
    for (const item of items.slice(Math.max(0, index - 1), index + 2)) untrack(() => load(item));
  });

  $effect(() => {
    strip?.children[index]?.scrollIntoView({ block: 'nearest', inline: 'center' });
  });

  function load(item: ViewerImage) {
    if (urls[item.id]) return;
    delete errors[item.id];
    sessionImage(sessionId, item).then(url => { urls[item.id] = url; }, error => { errors[item.id] = errorMessage(error); });
  }

  function slideTo(next: number, behavior: ScrollBehavior = 'smooth') {
    if (!track || next < 0 || next >= items.length) return;
    zoomed = false;
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) behavior = 'instant';
    track.scrollTo({ left: next * track.clientWidth, behavior });
  }

  /** Zoom in on the spot that was tapped, or on the middle when a key did it. */
  async function zoom(event: MouseEvent) {
    const button = event.currentTarget as HTMLElement;
    const slide = button.parentElement;
    const box = button.querySelector('img')?.getBoundingClientRect();
    zoomed = !zoomed;
    if (!zoomed || !slide || !box) return;
    const byPointer = event.detail > 0;
    const x = byPointer ? (event.clientX - box.left) / box.width : 0.5;
    const y = byPointer ? (event.clientY - box.top) / box.height : 0.5;
    await tick();
    slide.scrollTo(x * slide.scrollWidth - slide.clientWidth / 2, y * slide.scrollHeight - slide.clientHeight / 2);
  }

  /** Swiping, arrows and thumbnails all end in a scroll, which decides the current picture. */
  function scrolled() {
    if (!track || zoomed) return;
    const next = Math.round(track.scrollLeft / Math.max(1, track.clientWidth));
    if (next !== index && next < items.length) index = next;
  }

  function key(event: KeyboardEvent) {
    if (event.key === 'ArrowLeft') slideTo(index - 1);
    else if (event.key === 'ArrowRight') slideTo(index + 1);
    else return;
    event.preventDefault();
  }

  function close() {
    if (closing) return;
    closing = true;
    onclose();
  }

  async function download() {
    saving = true;
    try { await companion.downloadFile(sessionId, current); }
    catch (error) { toasts.show(errorMessage(error), 'error'); }
    finally { saving = false; }
  }
</script>

<svelte:window onresize={() => slideTo(index, 'instant')} />
<dialog class="viewer" bind:this={dialog} aria-label="Image preview" onkeydown={key} onclose={close} oncancel={event => { event.preventDefault(); close(); }}>
  <header>
    <button type="button" class="round" aria-label="Close image preview" onclick={close}><Icon name="close" size={20} /></button>
    <div class="about"><strong>{current.name}</strong>{#if items.length > 1}<span aria-live="polite">{index + 1} of {items.length}</span>{/if}</div>
    <button type="button" class="round" aria-label="Download {current.name}" disabled={saving} onclick={download}><Icon name="download" size={20} /></button>
  </header>
  <div class="stage">
    <div class="track" class:zoomed bind:this={track} onscroll={scrolled}>
      {#each items as item, position (item.id)}
        <div class="slide" inert={position !== index}>
          {#if errors[item.id]}
            <p role="alert">{errors[item.id]} <button type="button" onclick={() => load(item)}>Try again</button></p>
          {:else if urls[item.id]}
            <button type="button" class="picture" aria-label={zoomed ? 'Fit image to screen' : 'Zoom in'} onclick={zoom}><img src={urls[item.id]} alt={item.name} draggable="false" /></button>
          {:else}<p role="status">Loading…</p>{/if}
        </div>
      {/each}
    </div>
    {#if items.length > 1}
      <button type="button" class="round step previous" aria-label="Previous image" disabled={index === 0} onclick={() => slideTo(index - 1)}><Icon name="chevron" size={22} /></button>
      <button type="button" class="round step next" aria-label="Next image" disabled={index === items.length - 1} onclick={() => slideTo(index + 1)}><Icon name="chevron" size={22} /></button>
    {/if}
  </div>
  {#if items.length > 1}
    <div class="strip" bind:this={strip} role="group" aria-label="All images">
      {#each items as item, position (item.id)}
        <button type="button" aria-label="Image {position + 1}: {item.name}" aria-current={position === index} onclick={() => slideTo(position)}>
          {#await sessionImage(sessionId, item) then url}<img src={url} alt="" draggable="false" />{:catch}<Icon name="alert" size={16} />{/await}
        </button>
      {/each}
    </div>
  {/if}
</dialog>

<style>
  /* Pictures are judged against a dark, neutral surround in both themes. */
  .viewer { width: 100vw; height: 100dvh; max-width: none; max-height: none; margin: 0; padding: 0; border: 0; background: #0d0e11; color: #f1f2f5; overflow: hidden; }
  .viewer[open] { display: flex; flex-direction: column; }
  .viewer::backdrop { background: #0d0e11; }
  header { display: flex; align-items: center; gap: 12px; padding: max(10px, env(safe-area-inset-top)) 12px 10px; }
  .about { flex: 1; min-width: 0; display: grid; justify-items: center; text-align: center; }
  .about strong { max-width: 100%; font-size: .88rem; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .about span { font-size: .76rem; color: #a8adb8; font-variant-numeric: tabular-nums; }
  button { color: inherit; font: inherit; cursor: pointer; }
  button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  .round { display: grid; place-items: center; flex: none; width: 44px; height: 44px; padding: 0; border: 0; border-radius: 50%; background: rgb(255 255 255 / .1); }
  .round:hover { background: rgb(255 255 255 / .2); }
  .stage { flex: 1; min-height: 0; position: relative; }
  .track { display: flex; height: 100%; overflow-x: auto; overflow-y: hidden; scroll-snap-type: x mandatory; scrollbar-width: none; overscroll-behavior: contain; }
  .track::-webkit-scrollbar, .strip::-webkit-scrollbar { display: none; }
  .track.zoomed { overflow: hidden; }
  .slide { flex: 0 0 100%; height: 100%; display: grid; place-items: center; scroll-snap-align: center; scroll-snap-stop: always; overflow: hidden; }
  .picture { display: grid; place-items: center; width: 100%; height: 100%; min-height: 0; padding: 0 8px; border: 0; background: none; cursor: zoom-in; }
  .picture:focus-visible { outline-offset: -2px; }
  .picture img { display: block; max-width: 100%; max-height: 100%; min-height: 0; object-fit: contain; border-radius: 6px; }
  .zoomed .slide { display: block; overflow: auto; }
  .zoomed .picture { display: block; width: auto; height: auto; padding: 0; cursor: zoom-out; }
  .zoomed .picture img { width: 250%; max-width: none; max-height: none; border-radius: 0; }
  p { margin: 0; padding: 24px; text-align: center; color: #c4c8d1; }
  p button { min-height: 44px; padding: 0 8px; border: 0; background: none; color: #f7c65c; text-decoration: underline; }
  .step { position: absolute; top: 50%; translate: 0 -50%; background: rgb(20 22 27 / .7); }
  .step:disabled { visibility: hidden; }
  .previous { left: 16px; } .previous :global(.icon) { rotate: 180deg; } .next { right: 16px; }
  .strip { display: flex; gap: 8px; padding: 12px 16px max(14px, env(safe-area-inset-bottom)); overflow-x: auto; scrollbar-width: none; }
  .strip::before, .strip::after { content: ''; margin: auto; }
  .strip button { display: grid; place-items: center; flex: none; width: 52px; height: 52px; padding: 0; border: 2px solid transparent; border-radius: 12px; background: rgb(255 255 255 / .08); overflow: hidden; opacity: .55; }
  .strip button[aria-current=true] { border-color: var(--accent); opacity: 1; }
  .strip img { width: 100%; height: 100%; object-fit: cover; }
  /* Touch swipes; the arrows would only cover the picture. */
  @media (hover: none) { .step { display: none; } }
</style>
