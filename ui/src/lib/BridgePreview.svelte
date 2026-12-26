<script module lang="ts">
  import { companion } from './companion.svelte.ts';
  import { toasts } from './toast.svelte.ts';
  import { RevocationQueue } from './bridge-lease.ts';

  /** Shared by every preview, so a revoke that failed outlives the dialog that wanted it. */
  const revocations = new RevocationQueue((sessionId, path) => companion.bridgeRevoke(sessionId, path), {
    onUnconfirmed: () =>
      toasts.show('Could not confirm that the preview link was closed. Retrying; it also expires on its own within five minutes.', 'error', 8000)
  });
  if (typeof window !== 'undefined') window.addEventListener('online', () => void revocations.flush());
</script>

<script lang="ts">
  import { onMount } from 'svelte';
  import Icon from './Icon.svelte';
  import LiveView from './LiveView.svelte';
  import { errorMessage } from './toast.svelte.ts';
  import { BridgeLease, type BridgeLink } from './bridge-lease.ts';
  import { imagePreviewMime, type BridgeTarget } from './artifact-preview.ts';
  import type { TempFile } from './types.ts';

  let { target, onfile, onshare, onclose }: { target: BridgeTarget; onfile: (file: TempFile) => void; onshare?: (picture: File) => void; onclose: () => void } = $props();
  let dialog = $state<HTMLDialogElement | null>(null);
  let busy = $state(false);
  let downloading = $state(false);
  let error = $state('');
  let frame = $state<BridgeLink | undefined>();
  let fullscreen = $state(false);
  /** Live: a browser on that computer shows the page. Otherwise this device loads it through the relay. */
  let live = $state(false);
  let closing = false;
  let disposed = false;
  /**
   * Keeps the daemon's short lease alive while this preview is open and revokes the link when it
   * ends, even if that happens before the link has arrived. A failed revoke is retried.
   */
  const lease = new BridgeLease({
    sessionId: () => (target.kind === 'bridge-endpoint' ? target.sessionId : ''),
    revocations,
    renew: (sessionId, path) => companion.bridgeRenew(sessionId, path),
    onLost: () => {
      if (disposed || closing) return;
      frame = undefined;
      error = 'This link ended, for example because Pi stopped or sharing was turned off. Open it again to continue.';
    }
  });

  const subject = $derived(target.kind === 'bridge-file' ? target.reference : target.url);
  const title = $derived.by(() => {
    if (target.kind === 'bridge-file') return target.reference.split(/[\\/]/).filter(Boolean).at(-1) ?? target.reference;
    return frame?.origin ?? target.url;
  });

  $effect(() => {
    if (!dialog) return;
    const element = dialog;
    const opener = document.activeElement;
    element.showModal();
    return () => {
      disposed = true;
      closing = true;
      lease.end();
      element.close();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  });

  function close() {
    if (closing) return;
    closing = true;
    lease.end();
    dialog?.close();
    onclose();
  }

  // Tapping a picture is the request to see it, so it opens without a second question.
  onMount(() => {
    if (target.kind === 'bridge-file' && imagePreviewMime({ name: title })) void fetchFile(false);
  });

  /** Both buttons fetch; download also saves the copy to this device. */
  async function fetchFile(download: boolean) {
    if (target.kind !== 'bridge-file' || busy) return;
    const { sessionId, reference } = target;
    busy = true;
    downloading = download;
    error = '';
    try {
      const file = await companion.bridgeFile(sessionId, reference);
      if (download) await companion.downloadFile(sessionId, file);
      if (!disposed) onfile(file);
    } catch (cause) {
      if (!disposed) error = errorMessage(cause);
    } finally {
      if (!disposed) busy = false;
    }
  }

  async function openEndpoint() {
    if (target.kind !== 'bridge-endpoint' || busy) return;
    busy = true;
    error = '';
    try {
      const link = await companion.bridgeEndpoint(target.sessionId, target.url);
      // Closed while the request was in flight: the lease revokes the new link instead of showing it.
      frame = lease.accept(link);
      live = Boolean(frame?.live);
    } catch (cause) {
      if (!disposed) error = errorMessage(cause);
    } finally {
      if (!disposed) busy = false;
    }
  }
</script>

<dialog class="bridge-preview" class:fullscreen class:live={frame && live} bind:this={dialog} aria-labelledby="bridge-preview-title" onclose={close} oncancel={(event) => { event.preventDefault(); if (fullscreen) fullscreen = false; else close(); }} onclick={(event) => { if (event.target === dialog) close(); }}>
  <header class="bridge-header">
    <div class="bridge-heading">
      <h2 id="bridge-preview-title">{title}</h2>
      <p class="bridge-description">
        {#if frame && live}Live from the computer running Pi{:else if frame}Loaded on this device{:else}On the computer running Pi{/if}
      </p>
    </div>
    <div class="bridge-actions">
      {#if frame?.live && !live}<button type="button" class="btn btn-ghost" onclick={() => live = true}>Show live</button>{/if}
      {#if frame}
        <button type="button" class="btn btn-ghost btn-icon" aria-label={fullscreen ? 'Exit full screen' : 'Enter full screen'} aria-pressed={fullscreen} data-fullscreen onclick={() => fullscreen = !fullscreen}><Icon name={fullscreen ? 'minimize' : 'maximize'} /></button>
      {/if}
      <button type="button" class="btn btn-ghost btn-icon" aria-label="Close" onclick={close}><Icon name="close" /></button>
    </div>
  </header>

  <div class="bridge-body">
    {#if frame && live}
      <LiveView path={frame.path} origin={frame.origin} {onshare} onfallback={() => live = false} />
    {:else if frame}
      <iframe class="bridge-frame" title={'Local server: ' + frame.origin} src={frame.path} sandbox="allow-scripts allow-forms allow-modals" referrerpolicy="no-referrer" allow="camera 'none'; microphone 'none'; geolocation 'none'; clipboard-read 'none'; clipboard-write 'none'; payment 'none'; usb 'none'"></iframe>
    {:else}
      <div class="bridge-confirm">
        <Icon name={target.kind === 'bridge-file' ? 'file' : 'link'} size={28} />
        {#if target.kind === 'bridge-file'}
          <h3>Fetch this file from the computer running Pi?</h3>
          <code class="bridge-address">{subject}</code>
          <p>A copy is added to this session’s shared files. Check the path first: it could hold something private.</p>
        {:else}
          <h3>Open this local server?</h3>
          <code class="bridge-address">{subject}</code>
          <p>A browser on that computer opens it, and you see and control it from here. It has its own empty profile, and closing this window ends it.</p>
        {/if}
        {#if error}<p class="bridge-error" role="alert"><Icon name="alert" size={16} />{error}</p>{/if}
      </div>
    {/if}
  </div>

  {#if !frame}<footer class="bridge-footer">
    {#if target.kind === 'bridge-file'}
      <div class="file-actions">
        <button type="button" class="btn btn-primary file-action" disabled={busy} onclick={() => fetchFile(false)}>
          <Icon name="file" size={20} />
          <span><strong>{#if busy && !downloading}Fetching…{:else}Preview{/if}</strong><small>View supported files</small></span>
          <Icon name="chevron" size={18} />
        </button>
        <button type="button" class="btn file-action" disabled={busy} onclick={() => fetchFile(true)}>
          <Icon name="download" size={20} />
          <span><strong>{#if busy && downloading}Downloading…{:else}Download{/if}</strong><small>Save a copy to this device</small></span>
          <Icon name="chevron" size={18} />
        </button>
        <button type="button" class="btn file-cancel" disabled={busy} onclick={close}>Cancel</button>
      </div>
    {:else}
      <button type="button" class="btn" disabled={busy} onclick={close}>Cancel</button>
      <button type="button" class="btn btn-primary" disabled={busy} onclick={openEndpoint}><Icon name="link" size={16} />{#if busy}Opening…{:else}Open server{/if}</button>
    {/if}
  </footer>
  {:else if !live}<footer class="bridge-footer">
    <p class="bridge-description">Sign-in and saved data do not work in this mode.</p>
    <a class="btn" href={frame.path} target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">Open in new tab<Icon name="chevron" size={16} /></a>
  </footer>{/if}
</dialog>

<style>
  .bridge-preview { width: min(1120px, calc(100vw - 32px)); max-width: none; max-height: calc(100dvh - 32px); margin: auto; padding: 0; border: 1px solid var(--border-strong); border-radius: var(--radius-lg); color: var(--text); background: var(--surface); box-shadow: var(--clay-raised); overflow: hidden; }
  .bridge-preview[open] { display: flex; flex-direction: column; }
  .bridge-preview::backdrop { background: var(--overlay); }
  .bridge-header, .bridge-footer { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 20px 24px; flex: none; }
  .bridge-header { border-bottom: 1px solid var(--border); }
  .bridge-heading { min-width: 0; display: grid; gap: 4px; }
  .bridge-heading h2 { margin: 0; font-size: 1.15rem; line-height: 1.35; overflow-wrap: anywhere; }
  .bridge-description { margin: 0; color: var(--text-2); font-size: .84rem; line-height: 1.6; }
  .bridge-body { min-width: 0; min-height: 0; overflow: auto; overscroll-behavior: contain; }
  .bridge-frame { display: block; width: 100%; height: min(66dvh, 720px); border: 0; border-top: 1px solid var(--border); background: white; }
  .bridge-confirm { display: grid; justify-items: center; gap: 12px; padding: 36px 24px; text-align: center; }
  .bridge-confirm :global(.icon) { color: var(--accent-text); }
  .bridge-confirm h3, .bridge-confirm p { margin: 0; }
  .bridge-confirm p { max-width: 62ch; color: var(--text-2); overflow-wrap: anywhere; }
  .bridge-address { display: block; max-width: 100%; padding: 12px; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--bg-sunken); overflow-wrap: anywhere; font-size: .8rem; user-select: text; }
  .bridge-error { display: flex; align-items: center; gap: 8px; color: var(--danger); }
  .bridge-footer > .bridge-description { flex: 1; }
  .bridge-footer { justify-content: flex-end; flex-wrap: wrap; border-top: 1px solid var(--border); background: var(--surface-2); }
  .file-actions { display: grid; gap: 8px; width: min(100%, 440px); margin-inline: auto; }
  .file-actions .file-action { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; align-items: center; gap: 14px; width: 100%; min-height: 64px; padding: 12px 16px; text-align: left; border-radius: var(--radius-lg); white-space: normal; }
  .file-action span { display: grid; gap: 3px; min-width: 0; }
  .file-action strong { font-size: .95rem; }
  .file-action small { font-size: .75rem; line-height: 1.35; opacity: .85; }
  .file-cancel { width: 100%; }
  .bridge-preview .btn { min-width: 44px; min-height: 44px; }
  .bridge-header .btn { flex: none; }
  .bridge-actions { display: flex; align-items: center; gap: 4px; flex: none; }
  .bridge-preview.fullscreen { width: 100vw; height: 100dvh; max-height: none; border: 0; border-radius: 0; }
  .bridge-preview.fullscreen .bridge-body { flex: 1; display: flex; flex-direction: column; overflow: hidden; }
  .bridge-preview.fullscreen .bridge-frame { flex: 1; height: auto; min-height: 0; }
  .bridge-preview.live[open] { height: calc(100dvh - 32px); }
  .live .bridge-header { padding: 10px 12px 10px 20px; }
  .live .bridge-body { flex: 1; display: flex; flex-direction: column; overflow: hidden; }
  @media (max-width: 600px) {
    .bridge-preview.live[open] { width: 100vw; height: 100dvh; max-height: none; border: 0; border-radius: 0; }
    .live [data-fullscreen] { display: none; }
    .live .bridge-header { padding: max(6px, env(safe-area-inset-top)) 6px 6px 16px; }
    .bridge-preview { width: calc(100vw - 16px); max-height: calc(100dvh - 16px); border-radius: var(--radius-lg); }
    .bridge-header, .bridge-footer { padding: 16px; gap: 12px; }
    .bridge-footer { padding-bottom: max(16px, env(safe-area-inset-bottom)); }
    .bridge-heading h2 { font-size: 1rem; }
    .bridge-footer .btn { flex: 1; }
  }
</style>
