<script lang="ts">
  import Icon from '../Icon.svelte';
  import ModelPicker from '../ModelPicker.svelte';
  import ArchiveSession from '../ArchiveSession.svelte';
  import { companion } from '../companion.svelte.ts';
  import { relativeTime, sessionTitle, shortModelName, statusLabel } from '../format.ts';
  import { contextUsage, estimatedCost, unattributedUsage } from '../usage.ts';
  import type { Session } from '../types.ts';
  import type { Panel, Workspace } from './workspace.svelte.ts';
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
  const share = $derived(contextShare(context));
  const headline = $derived.by(() => {
    if (session.compacting) return 'Compacting…';
    return statusLabel[session.status];
  });
  const items = $derived(backgroundItems(session.backgroundWork));
  const active = $derived(items.filter(isActive));
  const leaves = $derived(leafTasks(session.tasks ?? []));
  const completed = $derived(leaves.filter(task => task.status === 'completed').length);

  // The subtitle only has room for the percentage; token counts stay in session details.
  function contextShare(usage: string) {
    const [first] = usage.split(' · ');
    if (first.endsWith('%')) return first;
    return '';
  }
  function describedBy(count: number, id: string) {
    if (count) return id;
  }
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
  function openPanel(panel: Panel) {
    menu.open = false;
    void inspector.show(chat, panel, menu.querySelector('summary') ?? undefined);
  }
  function compact() { closeMenu(); void chat.compact(); }
  function reload() { closeMenu(); void chat.reload(); }
</script>

<svelte:window onpointerdown={outside} onfocusin={outside} onkeydown={menuKey} />
<header>
  <a class="btn btn-icon control" href="/sessions" aria-label="All sessions"><Icon name="back" /></a>
  <button class="title" aria-label="Session information: {sessionTitle(session)}. Status: {statusLabel[session.status]}" aria-describedby="session-subtitle" aria-haspopup="dialog" title={sessionTitle(session)} onclick={showInfo}>
    <strong>{sessionTitle(session)}</strong>
    <small id="session-subtitle">
      <span class="dot {session.status}" aria-hidden="true"></span>
      <span class="detail" class:status-word={!session.compacting}>{headline}</span>
      {#if session.mainModel}<span class="detail model">{shortModelName(session.mainModel)}</span>{/if}
      {#if session.effort}<span class="detail effort">{session.effort}</span>{/if}
      {#if share}<span class="detail share">{share}</span>{/if}
    </small>
  </button>
  {#if session.compacting}<span class="sr-only" role="status">Compacting…</span>{/if}
  <details bind:this={menu}>
    <summary class="btn btn-icon control" aria-label="Session options" title="Session options"><Icon name="more" /></summary>
    <div class="actions">
      {#if !chat.readOnly && !ended}
        <button class="btn btn-ghost" onclick={() => openPanel('changes')} aria-label="Review changes" aria-describedby={describedBy(changes, 'changes-count')}><Icon name="diff" size={17} />Changes{#if changes}<b id="changes-count" title="Files Pi edited in this conversation">{changes} edited</b>{/if}</button>
        <button class="btn btn-ghost" onclick={() => openPanel('files')} aria-label="Shared files" aria-describedby={describedBy(chat.files.length, 'files-count')}><Icon name="folder" size={17} />Files{#if chat.files.length}<b id="files-count">{chat.files.length}</b>{/if}</button>
      {/if}
      <button class="btn btn-ghost" onclick={openBackground} aria-haspopup="dialog"><Icon name="activity" size={17} />Background work{#if active.length}<b>{active.length} active</b>{/if}</button>
      <button class="btn btn-ghost" onclick={openTasks} aria-haspopup="dialog"><Icon name="plan" size={17} />Tasks{#if leaves.length}<b>{completed}/{leaves.length}</b>{/if}</button>
      {#if !chat.readOnly && !ended && (chat.modelSupported || chat.compactSupported || chat.reloadSupported)}
        <hr />
        {#if chat.modelSupported}
          <button class="btn btn-ghost" onclick={openModel} aria-haspopup="dialog" title="Change model and thinking effort"><Icon name="lightning" size={17} />Change model</button>
        {/if}
        {#if chat.compactSupported}
          <button class="btn btn-ghost" disabled={!chat.canCompact} onclick={compact} title="Summarize earlier messages to free up context"><Icon name="compact" size={17} />{#if session.compacting || chat.compacting}Compacting…{:else}Compact session{/if}{#if share}<b>{share} used</b>{/if}</button>
        {/if}
        {#if chat.reloadSupported}
          <button class="btn btn-ghost" disabled={!chat.canReload} onclick={reload} title="Reload extensions, skills, prompts and settings"><Icon name="refresh" size={17} />{#if chat.reloading}Reloading…{:else}Reload session{/if}</button>
        {/if}
        {#if !chat.idle}<small>Compact and reload need Pi to be idle.</small>{/if}
      {/if}
      {#if ended}<hr /><ArchiveSession {session} redirect />{/if}
    </div>
  </details>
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
  header { display: flex; align-items: center; gap: 8px; min-width: 0; padding: 6px 8px 8px; }
  header .control { flex: none; border-color: transparent; border-radius: var(--clay-radius-sm); background: var(--clay-surface); box-shadow: var(--clay-soft); color: var(--text-2); }
  header .control:hover { border-color: transparent; background: var(--surface-2); color: var(--text); }
  .title { flex: 1; min-width: 0; display: grid; grid-template-columns: minmax(0,1fr); align-content: center; padding: 2px 6px; border: 0; border-radius: var(--radius); background: transparent; color: var(--text); text-align: left; line-height: 1.3; }
  .title:hover { background: var(--surface-3); }
  .title strong, .title small { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .title small { display: flex; align-items: center; gap: .35em; min-width: 0; }
  .title .dot { margin-inline: 3px; }
  .detail { flex: none; }
  .detail + .detail::before { content: '·'; margin-right: .35em; }
  .detail.model { flex: 0 1 auto; min-width: 4ch; overflow: hidden; text-overflow: ellipsis; }
  small, dt { font-size: .78rem; color: var(--text-2); }
  b { color: var(--accent-text); font-size: .8rem; }
  details[open] > summary { color: var(--accent-text); background: var(--accent-soft); box-shadow: var(--clay-pressed); }
  details { position: relative; flex: none; }
  summary::-webkit-details-marker { display: none; }
  .actions { display: grid; grid-template-columns: minmax(0,1fr); align-content: start; gap: 2px; position: absolute; right: 0; top: calc(100% + 6px); z-index: 6; width: min(300px, 94cqw); max-height: calc(100cqh - 64px); overflow: auto; padding: 8px; background: var(--surface); box-shadow: var(--clay-raised); border: 1px solid var(--border); border-radius: var(--clay-radius); }
  /* Global so that buttons rendered by child components line up with the rest of the menu. */
  .actions :global(.btn) { width: 100%; justify-content: flex-start; white-space: normal; text-align: left; font-size: .9rem; padding-inline: 14px; }
  .actions b { margin-left: auto; padding-left: 10px; font-weight: 600; font-variant-numeric: tabular-nums; }
  .actions small { padding: 0 14px 6px; white-space: normal; }
  hr { width: calc(100% - 28px); margin: 6px auto; border: 0; border-top: 1px solid var(--border); }
  dialog { width: min(480px,94vw); max-height: 92dvh; overflow-wrap: anywhere; color: var(--text); margin: auto; padding: 20px; }
  dialog::backdrop, :global(.workspace .model-popup::backdrop) { background: var(--overlay); }
  :global(.workspace .model-popup) { margin: auto; max-height: 92dvh; padding: 16px; border-radius: var(--clay-radius); border: 1px solid var(--border); background: var(--surface); color: var(--text); box-shadow: var(--clay-raised); overflow-wrap: anywhere; }
  :global(.workspace .model-popup[open]) { overflow-y: auto; }
  :global(.workspace .model-popup header) { display: flex; justify-content: space-between; gap: 10px; }
  :global(.workspace .model-popup header p) { color: var(--text-2); font-size: .86rem; }
  :global(.workspace .model-popup .model-list) { flex: 1 0 8rem; }
  :global(.workspace .model-popup .efforts) { min-width: 0; }
  form { float: right; }
  h2 { margin: 6px 0; font-size: 1.1rem; }
  dl { display: grid; gap: 12px; }
  dd { margin: 2px 0; font-size: .9rem; }
  @container (width < 500px) {
    header { gap: 6px; padding: 8px 10px; }
    /* The status dot shows this; the words stay available to screen readers. */
    .status-word { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
    .status-word + .detail::before { content: none; }
  }
  @container (width < 340px) {
    header { gap: 0; padding-inline: 4px; }
    .title { padding-inline: 2px; }
    .detail.model, .detail.effort { display: none; }
    .detail.share::before { content: none; }
  }
</style>
