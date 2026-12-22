<script lang="ts">
  import Icon from '../Icon.svelte';
  import ModelPicker from '../ModelPicker.svelte';
  import ArchiveSession from '../ArchiveSession.svelte';
  import { companion } from '../companion.svelte.ts';
  import { prettyPath, relativeTime, sessionTitle, statusLabel } from '../format.ts';
  import { contextUsage, estimatedCost, unattributedUsage } from '../usage.ts';
  import type { Session } from '../types.ts';
  import type { Workspace } from './workspace.svelte.ts';
  import type { Inspector } from './viewport.svelte.ts';
  import { editedPaths } from './conversation.ts';
  import WorkDialogs from './WorkDialogs.svelte';
  import { backgroundItems, isActive, leafTasks } from './work.ts';

  let { chat, session, inspector }: { chat: Workspace; session: Session; inspector: Inspector } = $props();
  let menu: HTMLDetailsElement;
  let info: HTMLDialogElement;
  let work: WorkDialogs;
  const ended = $derived(chat.ended);
  const changes = $derived(editedPaths(chat.feed));
  const context = $derived(contextUsage(session.telemetry?.context));
  const items = $derived(backgroundItems(session.backgroundWork));
  const active = $derived(items.filter(isActive));
  const leaves = $derived(leafTasks(session.tasks ?? []));
  const completed = $derived(leaves.filter(task => task.status === 'completed').length);

  function closeMenu() {
    menu.open = false;
    menu.querySelector('summary')?.focus();
  }
  function outside(event: Event) {
    if (menu?.open && !menu.contains(event.target as Node)) menu.open = false;
  }
  function menuKey(event: KeyboardEvent) {
    if (event.key !== 'Escape' || !menu?.open || event.defaultPrevented) return;
    event.preventDefault();
    closeMenu();
  }
  function showInfo(event: MouseEvent & { currentTarget: HTMLButtonElement }) {
    event.currentTarget.focus({ preventScroll: true });
    info.showModal();
  }
  function openBackground() { closeMenu(); work.openBackground(); }
  function openTasks() { closeMenu(); work.openTasks(); }
  function openModel() { closeMenu(); chat.modelPicker?.open(); }
</script>

<svelte:window onpointerdown={outside} onfocusin={outside} onkeydown={menuKey} />
<header>
  <a class="btn btn-ghost btn-icon" href="/sessions" aria-label="All sessions"><Icon name="back" /></a>
  <button class="title" aria-label="Session information: {sessionTitle(session)}. Status: {statusLabel[session.status]}" aria-haspopup="dialog" title={sessionTitle(session)} onclick={showInfo}>
    <span class="dot {session.status}"></span>
    <span class="copy"><strong>{sessionTitle(session)}</strong><small>{statusLabel[session.status]} · {prettyPath(session.cwd)}</small></span>
    <Icon name="chevron" size={14} />
  </button>
  {#if !chat.readOnly}
    <button class="btn direct" aria-expanded={chat.tab === 'changes'} aria-label="Review changes" aria-describedby="changes-history-note" title="Changes · paths edited in conversation history, not a Git total" onclick={event => inspector.show(chat, 'changes', event.currentTarget)}>
      <Icon name="diff" size={17} /><span>Changes</span>{#if changes}<b>{changes}</b>{/if}
    </button>
    <span class="sr-only" id="changes-history-note">{changes} distinct paths edited in visible history</span>
    <button class="btn direct" aria-expanded={chat.tab === 'files'} aria-label="Shared files" title="Shared files" onclick={event => inspector.show(chat, 'files', event.currentTarget)}>
      <Icon name="folder" size={17} /><span>Files</span>{#if companion.files[chat.id]}<b>{chat.files.length}</b>{/if}
    </button>
  {/if}
  <details bind:this={menu}>
    <summary class="btn btn-ghost btn-icon" aria-label="Session options" title="Session options"><Icon name="more" /></summary>
    <div class="actions">
      <button class="btn btn-ghost" onclick={openBackground} aria-haspopup="dialog"><Icon name="activity" size={16} />Background work <b>{active.length} active</b></button>
      <button class="btn btn-ghost" onclick={openTasks} aria-haspopup="dialog"><Icon name="plan" size={16} />Tasks <b>{completed}/{leaves.length}</b></button>
      {#if chat.modelSupported && !chat.readOnly && !ended}
        <button class="btn btn-ghost" onclick={openModel} aria-haspopup="dialog"><Icon name="lightning" size={16} />Change model <b>{session.mainModel || 'Model'}</b></button>
      {/if}
      {#if !chat.readOnly && chat.compactSupported}
        <button class="btn btn-ghost" disabled={!chat.canCompact} onclick={() => { closeMenu(); void chat.compact(); }} title="Summarize earlier context when Pi is connected and idle"><Icon name="compact" size={16} />{#if session.compacting || chat.compacting}Compacting…{:else}Compact session{/if}</button>
      {/if}
      <ArchiveSession {session} redirect />
      {#if !ended}<small>Only ended sessions can be archived.</small>{/if}
    </div>
  </details>
  <div class="meta">
    {#if chat.modelSupported && !chat.readOnly && !ended}
      <button class="chip-button" aria-haspopup="dialog" title="Change model and thinking effort" onclick={event => { event.currentTarget.focus({ preventScroll: true }); chat.modelPicker?.open(); }}>
        <Icon name="lightning" size={15} /><span>{session.mainModel || 'Model'}</span>{#if session.effort}<b>{session.effort}</b>{/if}
      </button>
    {:else if session.mainModel || session.effort}
      <span class="chip-button"><span>{session.mainModel ?? ''}</span>{#if session.effort}<b>{session.effort}</b>{/if}</span>
    {/if}
    <button class="chip-button" title={context} aria-haspopup="dialog" onclick={showInfo}><span>Context {context.split(' · ')[0]}</span></button>
    {#if session.compacting}<span role="status">Compacting…</span>{/if}
  </div>
</header>

<dialog class="clay" bind:this={info} aria-labelledby="session-info-heading">
  <form method="dialog"><button class="btn btn-icon btn-ghost" aria-label="Close session details"><Icon name="close" /></button></form>
  <small>Session details</small><h2 id="session-info-heading">{sessionTitle(session)}</h2>
  <dl>
    <div><dt>Status</dt><dd>{statusLabel[session.status]}</dd></div>
    <div><dt>Started</dt><dd>{relativeTime(session.connectedAt)}</dd></div>
    <div><dt>Working directory</dt><dd><code>{session.cwd}</code></dd></div>
    {#if session.mainModel}<div><dt>Model</dt><dd>{session.mainModel}</dd></div>{/if}
    {#if session.effort}<div><dt>Thinking effort</dt><dd>{session.effort}</dd></div>{/if}
    <div><dt>Context{#if ended} (last report){/if}</dt><dd title={session.telemetry?.context?.source}>{context}</dd></div>
    <div><dt>Estimated cost</dt><dd title={session.telemetry?.cost?.source}>{estimatedCost(session.telemetry?.cost)}</dd></div>
    {#if unattributedUsage(session.telemetry?.unattributed)}<div><dt title="Compaction, branch summaries and tool results do not name a provider. Included in the total, not in any provider.">Unattributed usage</dt><dd>{unattributedUsage(session.telemetry?.unattributed)}</dd></div>{/if}
    {#if companion.isAdmin}<div><dt>Sharing</dt><dd>{#if session.remoteEnabled}Shared with devices{:else}Not shared · run /companion{/if}</dd></div>{/if}
  </dl>
</dialog>
<WorkDialogs bind:this={work} {items} {active} tasks={session.tasks ?? []} {completed} total={leaves.length} />
<ModelPicker bind:this={chat.modelPicker} models={session.availableModels ?? []} currentKey="{session.mainModelProvider}/{session.mainModel}" effort={session.effort}
  canChange={chat.canChange} changing={chat.changing} onselect={modelId => chat.select({ type: 'model_select', modelId })} oneffort={level => chat.select({ type: 'effort_select', level })}
  onclose={() => { if (document.activeElement === document.body) menu.querySelector('summary')?.focus(); }} />

<style>
  header { display: flex; align-items: center; gap: 6px; min-width: 0; }
  .title, .chip-button { display: flex; align-items: center; gap: 6px; text-align: left; background: transparent; border: none; padding: 0 6px; color: var(--text); border-radius: 12px; }
  .title { flex: 1; }
  .title:hover, button.chip-button:hover { background: var(--surface-3); }
  .copy { min-width: 0; flex: 1; }
  strong, small, .chip-button span, .chip-button b { display: block; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  small, dt { font-size: .78rem; color: var(--text-2); }
  .meta { display: flex; min-width: 0; order: -1; gap: 4px; align-items: center; font-size: .8rem; max-width: 40%; }
  header > a, .title { order: -2; }
  .chip-button { min-width: 0; height: 44px; background: var(--surface-2); padding-inline: 10px; }
  b { color: var(--accent-text); font-size: .8rem; }
  .direct { padding-inline: 10px; gap: 5px; flex-shrink: 0; }
  .direct b, .chip-button b { max-width: 8ch; overflow: hidden; text-overflow: ellipsis; }
  .meta > span[role="status"] { overflow-wrap: anywhere; min-width: 0; }
  [aria-expanded=true] { color: var(--accent-text); border-color: var(--accent-line); background: var(--accent-soft); }
  details { position: relative; }
  summary::-webkit-details-marker { display: none; }
  .actions { position: absolute; right: 0; top: 100%; z-index: 6; width: min(300px, 94cqw); max-height: calc(100cqh - 52px); overflow: auto; padding: 8px; background: var(--surface); box-shadow: var(--clay-raised); border: 1px solid var(--border); border-radius: 16px; }
  .actions .btn { width: 100%; justify-content: flex-start; white-space: normal; text-align: left; }
  .actions b { margin-left: auto; }
  .actions small { padding: 8px; white-space: normal; }
  dialog { width: min(480px,94vw); max-height: 92dvh; overflow-wrap: anywhere; background: var(--surface); border: 1px solid var(--border); color: var(--text); border-radius: 20px; margin: auto; padding: 20px; }
  dialog::backdrop, :global(.workspace .model-popup::backdrop) { background: var(--overlay); }
  :global(.workspace .model-popup) { margin: auto; max-height: 92dvh; padding: 16px; border-radius: 20px; border: 1px solid var(--border); background: var(--surface); color: var(--text); box-shadow: var(--clay-raised); overflow-wrap: anywhere; }
  :global(.workspace .model-popup[open]) { overflow-y: auto; }
  :global(.workspace .model-popup header) { display: flex; justify-content: space-between; gap: 10px; }
  :global(.workspace .model-popup header p) { color: var(--text-2); font-size: .86rem; }
  :global(.workspace .model-popup .model-list) { flex: 1 0 8rem; }
  :global(.workspace .model-popup .efforts) { min-width: 0; }
  form { float: right; }
  h2 { margin: 6px 0; font-size: 1.1rem; }
  dl { display: grid; gap: 12px; }
  dd { margin: 2px 0; font-size: .9rem; }
  @container (width < 850px) and (height >= 360px) {
    header { flex-wrap: wrap; gap: 2px; }
    .meta { order: 1; flex-basis: 100%; max-width: 100%; }
    .chip-button { flex: 1; justify-content: center; }
  }
  @container (width < 520px) { .direct { padding-inline: 6px; } .direct span { display: none; } .title { padding: 0; } .title :global(svg) { display: none; } }
  @container (height < 360px) { .meta { display: none; } }
  @container (width < 310px) { .direct b { max-width: 3ch; } }
</style>
