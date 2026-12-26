<script lang="ts">
  import { onMount } from 'svelte';
  import Icon from './Icon.svelte';
  import { companion } from './companion.svelte.ts';
  import { keyRequest, LiveGestures, liveTarget, liveViewport, SENTINEL, typedChange, type LiveEvent, type LiveMode } from './live-view.ts';
  import { toasts } from './toast.svelte.ts';

  let { path, origin, onshare, onfallback }: { path: string; origin: string; onshare?: (picture: File) => void; onfallback: () => void } = $props();
  let stage = $state<HTMLElement>();
  let canvas = $state<HTMLCanvasElement>();
  let typing = $state<HTMLTextAreaElement>();
  let socket: WebSocket | undefined;
  let mode = $state<LiveMode>(startMode());
  let drawn = $state(false);
  let loading = $state(true);
  let ended = $state('');
  let page = $state<Extract<LiveEvent, { type: 'page' }>>();
  let focus = $state<Extract<LiveEvent, { type: 'focus' }>>();
  let dialog = $state<Extract<LiveEvent, { type: 'dialog' }>>();
  let answer = $state('');
  let keyboard = $state(false);
  let address = $state('');
  let editing = $state(false);
  let sent = SENTINEL;
  let size = { width: 0, height: 0 };

  function startMode(): LiveMode {
    if (typeof matchMedia !== 'undefined' && matchMedia('(max-width: 700px)').matches) return 'phone';
    return 'desktop';
  }

  const label = $derived.by(() => {
    if (page?.title) return 'Live page: ' + page.title;
    return 'Live page';
  });

  const send = (message: Record<string, unknown>) => {
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  };
  const viewport = () => liveViewport(mode, size.width, size.height, devicePixelRatio);

  const gestures = new LiveGestures({
    send,
    locate(point) {
      const box = canvas!.getBoundingClientRect();
      return { x: (point.x - box.left) / box.width, y: (point.y - box.top) / box.height };
    },
    ratio: () => viewport().width / canvas!.getBoundingClientRect().width
  });

  async function draw(picture: Blob) {
    try {
      const bitmap = await createImageBitmap(picture);
      if (canvas) {
        if (canvas.width !== bitmap.width) canvas.width = bitmap.width;
        if (canvas.height !== bitmap.height) canvas.height = bitmap.height;
        canvas.getContext('2d')?.drawImage(bitmap, 0, 0);
        drawn = true;
      }
      bitmap.close();
    } finally {
      send({ type: 'ack' });
    }
  }

  function receive(event: LiveEvent) {
    if (event.type === 'page') {
      page = event;
      if (!editing) address = event.path ?? event.address;
    } else if (event.type === 'loading') loading = event.loading;
    else if (event.type === 'focus') focus = event;
    else if (event.type === 'dialog') { dialog = event; answer = event.value ?? ''; }
    else if (event.type === 'dialogClosed') dialog = undefined;
    else if (event.type === 'notice') toasts.show(event.message, 'info', 5000);
    else if (event.type === 'ended') ended = event.message;
  }

  function connect() {
    const target = liveTarget(path);
    if (!target) { ended = 'This link cannot be shown live.'; return; }
    ended = '';
    drawn = false;
    loading = true;
    page = focus = dialog = undefined;
    const current = companion.liveSocket(target.socketPath);
    current.binaryType = 'blob';
    socket = current;
    current.onopen = () => send({ type: 'start', path: target.pagePath, viewport: viewport() });
    current.onmessage = event => {
      if (socket !== current) return;
      if (typeof event.data !== 'string') { void draw(event.data); return; }
      try { receive(JSON.parse(event.data)); } catch { /* A newer daemon may say more. */ }
    };
    current.onclose = () => {
      if (socket === current) ended ||= 'The connection to this page was lost.';
    };
  }

  onMount(() => {
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      // The on-screen keyboard shrinks the window; the page keeps its size, so it does not jump while typing.
      if (!width || !height || (keyboard && width === size.width)) return;
      size = { width, height };
      if (!socket) connect();
      else send({ type: 'resize', viewport: viewport() });
    });
    observer.observe(stage!);
    return () => {
      observer.disconnect();
      gestures.cancel();
      const current = socket;
      socket = undefined;
      current?.close();
    };
  });

  function setMode(next: LiveMode) {
    mode = next;
    send({ type: 'resize', viewport: viewport() });
  }

  const modifiers = (event: MouseEvent) => Number(event.altKey) + 2 * Number(event.ctrlKey) + 4 * Number(event.metaKey) + 8 * Number(event.shiftKey);
  const mouse = (event: PointerEvent) => event.pointerType === 'mouse' ? { right: event.button === 2, modifiers: modifiers(event) } : undefined;
  let lastMove = 0;

  function pointerdown(event: PointerEvent) {
    if (!event.isPrimary) return;
    canvas?.setPointerCapture(event.pointerId);
    if (event.pointerType === 'mouse') canvas?.focus();
    gestures.down(event, mouse(event));
  }
  function pointermove(event: PointerEvent) {
    // Thirty positions a second look smooth and do not crowd out the pictures.
    if (!event.isPrimary || event.timeStamp - lastMove < 33) return;
    lastMove = event.timeStamp;
    gestures.move(event);
  }
  function wheel(node: HTMLElement) {
    const listen = (event: WheelEvent) => {
      event.preventDefault();
      const unit = event.deltaMode === 1 ? 16 : 1;
      gestures.wheel(event, event.deltaX * unit, event.deltaY * unit, modifiers(event));
    };
    node.addEventListener('wheel', listen, { passive: false });
    return { destroy: () => node.removeEventListener('wheel', listen) };
  }

  function keydown(event: KeyboardEvent) {
    const request = keyRequest(event);
    if (!request) return;
    event.preventDefault();
    event.stopPropagation();
    send(request);
    // Escape also leaves the page, so the keyboard is never trapped in it.
    if (event.key === 'Escape') canvas?.blur();
  }
  function paste(event: ClipboardEvent) {
    const text = event.clipboardData?.getData('text/plain');
    if (!text) return;
    event.preventDefault();
    send({ type: 'text', text: text.slice(0, 10_000) });
  }

  function toggleKeyboard() {
    keyboard = !keyboard;
    if (keyboard) { resetTyping(); typing?.focus(); } else typing?.blur();
  }
  function resetTyping() {
    sent = SENTINEL;
    if (typing) {
      typing.value = SENTINEL;
      typing.setSelectionRange(1, 1);
    }
  }
  function typed() {
    if (!typing) return;
    const change = typedChange(sent, typing.value);
    for (let i = 0; i < Math.min(change.erase, 200); i++) send({ type: 'key', key: 'Backspace', modifiers: 0 });
    const [first, ...lines] = change.insert.split('\n');
    if (first) send({ type: 'text', text: first });
    for (const line of lines) {
      send({ type: 'key', key: 'Enter', modifiers: 0 });
      if (line) send({ type: 'text', text: line });
    }
    sent = typing.value;
    if (!sent.startsWith(SENTINEL) || lines.length) resetTyping();
  }

  function go() {
    editing = false;
    const next = samePage(address);
    if (next) send({ type: 'go', path: next });
    else toasts.show('A live view stays on ' + origin + '. Ask Pi for a link to another server.', 'info', 5000);
    canvas?.focus();
  }

  /** A path on this server, from a path or a full address. */
  function samePage(typed: string) {
    const text = typed.trim();
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) return '/' + text.replace(/^\/+/, '');
    if (!URL.canParse(text)) return undefined;
    const url = new URL(text);
    if (url.origin !== new URL(origin).origin) return undefined;
    return url.pathname + url.search + url.hash;
  }

  function finishDialog(accept: boolean) {
    send({ type: 'dialog', accept, text: answer });
    dialog = undefined;
  }

  function choose(index: number) {
    send({ type: 'choose', index });
    focus = undefined;
  }

  function share() {
    canvas?.toBlob(blob => {
      if (blob) onshare?.(new File([blob], 'localhost-page.jpg', { type: 'image/jpeg' }));
    }, 'image/jpeg', 0.9);
  }
</script>

<div class="live">
  <form class="bar" onsubmit={event => { event.preventDefault(); go(); }}>
    <button type="button" class="btn btn-ghost btn-icon" aria-label="Back" disabled={!page?.back} onclick={() => send({ type: 'travel', to: 'back' })}><Icon name="back" size={18} /></button>
    <button type="button" class="btn btn-ghost btn-icon" aria-label="Reload page" disabled={!!ended} onclick={() => send({ type: 'travel', to: 'reload' })}><Icon name="refresh" size={18} /></button>
    <input class="input" aria-label="Page address" title={page?.address} autocapitalize="off" autocomplete="off" spellcheck="false" enterkeyhint="go" bind:value={address} onfocus={() => editing = true} onblur={() => editing = false} disabled={!!ended} />
    <button type="button" class="btn btn-ghost btn-icon" aria-label="Desktop size" aria-pressed={mode === 'desktop'} title={mode === 'desktop' ? 'Showing the desktop size' : 'Showing the phone size'} onclick={() => setMode(mode === 'desktop' ? 'phone' : 'desktop')}><Icon name={mode === 'desktop' ? 'monitor' : 'devices'} size={18} /></button>
    {#if onshare}<button type="button" class="btn btn-ghost btn-icon" aria-label="Attach a picture of this page to your message" title="Attach a picture to your message" disabled={!drawn} onclick={share}><Icon name="camera" size={18} /></button>{/if}
    <button type="button" class="btn btn-ghost btn-icon keyboard" class:wanted={focus?.editable && !keyboard} aria-label="Keyboard" aria-pressed={keyboard} disabled={!!ended} onclick={toggleKeyboard}><Icon name="keyboard" size={18} /></button>
  </form>
  <div class="progress" class:busy={loading && !ended}></div>
  <div class="stage" bind:this={stage}>
    <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions (the picture is the page's control surface) -->
    <canvas bind:this={canvas} class:hidden={!drawn || !!ended} tabindex="0" aria-label={label}
      use:wheel onpointerdown={pointerdown} onpointermove={pointermove} onpointerup={event => { if (event.isPrimary) gestures.up(event, mouse(event)); }}
      onpointercancel={() => gestures.cancel()} oncontextmenu={event => event.preventDefault()} onkeydown={keydown} onpaste={paste}></canvas>
    <textarea class="typing" bind:this={typing} aria-label="Type into the page" tabindex="-1" autocapitalize="off" autocomplete="off" spellcheck="false"
      oninput={typed} onblur={() => keyboard = false}></textarea>
    {#if ended}
      <div class="message" role="alert"><Icon name="alert" size={26} /><p>{ended}</p>
        <div><button type="button" class="btn btn-primary" onclick={connect}>Try again</button><button type="button" class="btn" onclick={onfallback}>Load on this device instead</button></div>
      </div>
    {:else if !drawn}
      <div class="message" role="status"><Icon name="monitor" size={26} /><p>Opening a browser on the computer running Pi…</p></div>
    {/if}
    {#if dialog}
      <div class="ask" role="alertdialog" aria-label="Message from the page">
        <p>{dialog.message}</p>
        {#if dialog.kind === 'prompt'}<input class="input" aria-label="Answer" bind:value={answer} />{/if}
        <div>{#if dialog.kind !== 'alert'}<button type="button" class="btn" onclick={() => finishDialog(false)}>Cancel</button>{/if}<button type="button" class="btn btn-primary" onclick={() => finishDialog(true)}>OK</button></div>
      </div>
    {:else if focus?.options}
      <div class="ask options" role="listbox" aria-label="Options">
        {#each focus.options as option, index}<button type="button" role="option" aria-selected={index === focus.selected} disabled={option.disabled} onclick={() => choose(index)}>{option.label || '—'}</button>{/each}
        <button type="button" class="dismiss" onclick={() => focus = undefined}>Cancel</button>
      </div>
    {/if}
  </div>
</div>

<style>
  .live { display: flex; flex-direction: column; flex: 1; min-height: 0; height: 100%; }
  .bar { display: flex; align-items: center; gap: 2px; padding: 6px 8px; }
  .bar .btn { flex: none; }
  .bar .input { flex: 1; min-width: 0; height: 40px; min-height: 40px; padding: 0 12px; border-radius: 999px; font: 16px/1.2 var(--mono); text-overflow: ellipsis; }
  .bar [aria-pressed=true], .wanted { background: var(--accent-soft); color: var(--accent-text); }
  .progress { height: 2px; }
  .progress.busy { background: linear-gradient(90deg, transparent, var(--accent), transparent) 0 0 / 40% 100% no-repeat var(--accent-soft); animation: slide 1.1s linear infinite; }
  @keyframes slide { from { background-position: -60% 0; } to { background-position: 160% 0; } }
  @media (prefers-reduced-motion: reduce) { .progress.busy { animation: none; background: var(--accent); } }
  .stage { position: relative; flex: 1; min-height: 200px; overflow: hidden; background: var(--bg-sunken); }
  canvas { display: block; width: 100%; height: 100%; object-fit: contain; object-position: top; touch-action: none; user-select: none; -webkit-touch-callout: none; cursor: default; }
  canvas:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
  .hidden { visibility: hidden; }
  /* Off-screen fields do not open the phone keyboard, so it stays in place but invisible. */
  .typing { position: absolute; bottom: 0; left: 0; width: 1px; height: 1px; padding: 0; border: 0; opacity: 0; font-size: 16px; resize: none; pointer-events: none; }
  .message { position: absolute; inset: 0; display: grid; place-content: center; justify-items: center; gap: 12px; padding: 24px; text-align: center; color: var(--text-2); }
  .message p { margin: 0; max-width: 46ch; }
  .message div, .ask div { display: flex; flex-wrap: wrap; justify-content: center; gap: 8px; }
  .ask { position: absolute; inset-inline: 12px; bottom: 12px; max-width: 480px; max-height: calc(100% - 24px); margin: auto; padding: 16px; overflow: auto; border: 1px solid var(--border); border-radius: var(--clay-radius); background: var(--surface); box-shadow: var(--clay-raised); }
  .ask p { margin: 0 0 14px; white-space: pre-wrap; overflow-wrap: anywhere; }
  .ask .input { width: 100%; margin-bottom: 14px; font-size: 16px; }
  .ask div { justify-content: flex-end; }
  .options { display: grid; padding: 8px; max-height: 60%; }
  .options button { min-height: 44px; padding: 8px 12px; border: 0; border-radius: 10px; background: none; color: var(--text); font: inherit; text-align: left; cursor: pointer; }
  .options button:hover { background: var(--surface-2); }
  .options button:disabled { opacity: .5; }
  .options [aria-selected=true] { background: var(--accent-soft); color: var(--accent-text); font-weight: 650; }
  .options .dismiss { color: var(--text-2); text-align: center; }
</style>
