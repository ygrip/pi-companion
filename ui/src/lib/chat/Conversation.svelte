<script lang="ts">
  import { untrack } from 'svelte';
  import { beforeNavigate } from '$app/navigation';
  import ArtifactPreview from '../ArtifactPreview.svelte';
  import BridgePreview from '../BridgePreview.svelte';
  import ImageViewer from '../ImageViewer.svelte';
  import { isBridgeTarget } from '../artifact-preview.ts';
  import AskSheet from '../AskSheet.svelte';
  import TerminalPopup from '../TerminalPopup.svelte';
  import AutomatedSessionBadge from '../AutomatedSessionBadge.svelte';
  import Icon from '../Icon.svelte';
  import { companion } from '../companion.svelte.ts';
  import { toasts } from '../toast.svelte.ts';
  import Changes from '../changes/Changes.svelte';
  import { Workspace } from './workspace.svelte.ts';
  import { Inspector } from './viewport.svelte.ts';
  import SessionHeader from './SessionHeader.svelte';
  import Transcript from './Transcript.svelte';
  import Composer from './Composer.svelte';
  import Files from './Files.svelte';
  import FileChangeDialog from './FileChangeDialog.svelte';

  let { id }: { id: string } = $props();
  const inspector = new Inspector();
  const chat = new Workspace(untrack(() => id), inspector.transcript.follow);
  const layout = inspector.layout;
  const tab = $derived(chat.tab);
  const sharePicture = $derived.by(() => {
    if (chat.ended || chat.readOnly) return undefined;
    return (picture: File) => { chat.upload([picture]); toasts.show('Picture attached to your message.'); };
  });
  const covered = $derived(!inspector.split && tab !== 'activity');
  const returnIcon = $derived.by(() => {
    if (covered) return 'back';
    return 'close';
  });
  beforeNavigate(() => {
    chat.preview = null;
    chat.fileChange = null;
    chat.images = null;
  });
</script>

{#snippet askButton()}
  {#if !chat.ended && chat.asks.length && !chat.askOpen}
    <button class="btn ask" onclick={() => chat.askOpen = true}><Icon name="question" size={16} />Answer Pi <span class="badge count">{chat.asks.length}</span></button>
  {/if}
{/snippet}

<svelte:window onkeydown={event => inspector.escape(event, chat)} />
{#if !chat.session}
  <div class="page"><div class="card empty">
    <span class="empty-icon"><Icon name="sessions" /></span>
    {#if companion.connection !== 'online'}
      <h2>Waiting for workspace connection</h2><p>We cannot confirm this session’s status until your workspace reconnects.</p>
    {:else}
      <h2>Session not found</h2><p>It may have ended before the daemon restarted{#if companion.remote}, or your computer stopped sharing it{/if}.</p>
    {/if}
    <a class="btn" href="/sessions"><Icon name="back" />All sessions</a>
  </div></div>
{:else}
  <div class="workspace" use:layout class:split={inspector.split && tab !== 'activity'} class:reviewing={tab === 'changes'}>
    <div class="heading" inert={covered}><SessionHeader {chat} session={chat.session} {inspector} /></div>
    <input id="file-input" hidden type="file" multiple bind:this={chat.uploads.picker} accept={companion.uploadPolicy.allowedUploadTypes.join(',') || undefined}
      disabled={chat.ended || chat.readOnly || chat.uploads.blocked} onchange={event => chat.upload(event.currentTarget.files)} />
    <section class="conversation" aria-label="Conversation" inert={covered}>
      {#if chat.reconnecting || chat.readOnly}
        <div class="notice scroll" role="status">
          {#if chat.reconnecting}Pi is reconnecting. Your draft and attachments are kept.{/if}
          {#if chat.readOnly}
            <AutomatedSessionBadge /> You can answer questions here. Steering, plans and uploads are off.
            {#if chat.session.automationId}<a href={'/automations/' + encodeURIComponent(chat.session.automationId)}>Open automation workspace →</a>{/if}
          {/if}
        </div>
      {/if}
      <Transcript {chat} scroll={inspector.transcript} />
      {@render askButton()}
      <Composer {chat} />
    </section>
    {#if tab !== 'activity' && !chat.readOnly}
      <aside id="inspector" aria-labelledby="panel-title" class:overlay={covered}>
        <header>
          <button class="btn btn-icon control" data-return aria-label="Back to chat" title="Back to chat" onclick={() => inspector.show(chat, 'activity')}><Icon name={returnIcon} /></button>
          <h2 id="panel-title">{#if tab === 'files'}Shared files{:else}Changes{/if}</h2>
        </header>
        {#if covered}
          {#if chat.reconnecting}
            <div class="notice scroll" role="status">Pi is reconnecting. Your draft and attachments are kept.</div>
          {/if}
          {@render askButton()}
        {/if}
        {#if tab === 'files'}
          <Files {chat} />
        {:else if tab === 'changes'}
          <Changes {id} ended={chat.ended} readOnly={chat.readOnly} reconnecting={chat.reconnecting} />
        {/if}
      </aside>
    {/if}
  </div>
  {#if isBridgeTarget(chat.preview)}
    <BridgePreview target={chat.preview} onshare={sharePicture} onfile={file => chat.open({ kind: 'file', sessionId: id, file })} onclose={() => chat.preview = null} />
  {:else if chat.preview}
    <ArtifactPreview target={chat.preview} onclose={() => chat.preview = null} />
  {/if}
  {#if chat.images}<ImageViewer sessionId={id} set={chat.images} onclose={() => chat.images = null} />{/if}
  <FileChangeDialog detail={chat.fileChange} onclose={() => chat.fileChange = null} />
  {#if !chat.ended}
    <AskSheet sessionId={id} asks={chat.asks} bind:open={chat.askOpen} />
    <TerminalPopup sessionId={id} popups={chat.session.popups ?? []} />
  {/if}
{/if}

<style>
  .workspace { position: relative; height: 100%; max-width: 1500px; margin: auto; display: grid; grid-template: auto minmax(0,1fr) / minmax(0,1fr); padding: 6px max(8px,env(safe-area-inset-right)) max(8px,env(safe-area-inset-bottom)) max(8px,env(safe-area-inset-left)); gap: 6px; container-type: size; overflow: hidden; }
  .workspace :global(button), .workspace :global(summary), .workspace :global(.btn) { min-height: 44px; min-width: 44px; }
  .workspace :global(:focus-visible) { outline-color: var(--accent-text); outline-offset: -2px; }
  .heading { grid-column: 1/-1; min-width: 0; }
  /* The canvas and panels stay flat; only the objects on them are clay. */
  .conversation, aside { min-width: 0; min-height: 0; display: flex; flex-direction: column; border-radius: var(--clay-radius); overflow: hidden; }
  .conversation { container-type: size; background: var(--bg); }
  aside { background: var(--surface); }
  .notice { flex: none; margin: 6px 8px 0; padding: 8px 14px; border-radius: var(--radius); font-size: .86rem; max-height: 20%; background: var(--accent-soft); overflow-wrap: anywhere; }
  .notice a { color: var(--accent-text); }
  .ask { flex: none; align-self: center; color: var(--accent-text); border-color: var(--accent-line); background: var(--accent-soft); margin-block: 3px; }
  aside.overlay { position: absolute; inset: 0; z-index: 5; }
  aside header { display: flex; align-items: center; gap: 12px; padding: 8px 10px; }
  aside:not(.overlay) header { flex-direction: row-reverse; justify-content: space-between; padding-left: 18px; }
  .control { flex: none; border-color: transparent; border-radius: var(--clay-radius-sm); }
  h2 { font-size: 1.05rem; margin: 0; }
  .split { grid-template-columns: minmax(0,1fr) 39%; }
  .split.reviewing { grid-template-columns: minmax(0,1fr) 56%; }
  @media (min-width: 901px) { .workspace { padding: 12px 18px 16px; gap: 12px; } }
  /* Phones and small tablets: the chat is full-bleed, with no card around it. */
  @media (max-width: 900px) {
    .workspace { padding: 0 env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left); gap: 0; background: var(--bg); }
    .conversation, aside { border-radius: 0; }
    /* Transparent and unclipped, so the clay shadows of the header and composer stay whole. */
    .conversation { background: transparent; overflow: visible; }
    aside.overlay { padding: 0 env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left); }
  }
  @container (height < 210px) {
    .conversation { overflow-y: auto; }
    .conversation :global(.composer) { flex-shrink: 1; min-height: min(52px,100%); }
  }
  @media (prefers-reduced-motion: reduce) { .workspace :global(*) { animation: none !important; transition: none !important; } }
</style>
