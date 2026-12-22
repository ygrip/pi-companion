<script lang="ts">
  import { page } from '$app/state';
  import Icon from '#lib/Icon.svelte';
  import AutomationEditor from '#lib/AutomationEditor.svelte';
  import AutomationFlow from '#lib/AutomationFlow.svelte';
  import AutomationHistory from '#lib/AutomationHistory.svelte';
  import AutomationBadge from '#lib/AutomationBadge.svelte';
  import { companion } from '#lib/companion.svelte.ts';
  import { automationWorkspace } from '#lib/automation-workspace.svelte.ts';
  import { automationDraft, automationTime, automationSchedule, automationNextRun, automationTriggerState } from '#lib/automations.ts';
  import { warnAboutUnsavedDrafts } from '#lib/automation-drafts.ts';
  import '#lib/automation.css';

  const workspace = automationWorkspace(() => page.params.id ?? '');
  const { definition, history, view, act, save, showEditor } = workspace;
  const automation = $derived(definition.value);
  const latest = $derived(workspace.runs[0]);
  const trigger = $derived(automationTriggerState(automation ?? null));
  const cannotDelete = $derived(view.busy || workspace.running || !history.value || Boolean(history.error));
  let editor = $state<ReturnType<typeof AutomationEditor>>();
  let confirmation = $state<HTMLDialogElement>();
  let menu = $state<HTMLDetailsElement>();
  function handleEscape(event: KeyboardEvent) {
    if (event.key === 'Escape' && menu?.open && !confirmation?.open && menu.contains(document.activeElement)) closeMenu();
  }
  function closeMenu() {
    if (!menu) return;
    menu.open = false;
    menu.querySelector('summary')?.focus();
  }
</script>
<svelte:head><title>{automation?.name ?? 'Automation'} · Pi Companion</title></svelte:head>
<svelte:window onbeforeunload={warnAboutUnsavedDrafts} onkeydown={handleEscape} />
<div class="page automation-workspace automation-detail">
  <nav class="line" aria-label="Automation navigation">
    <a class="automation-back btn btn-ghost" href="/automations"><Icon name="back" size={16} />All automations</a>
    <a class="btn btn-ghost" href="#history">Run history</a>
  </nav>
  {#if definition.error}<p class="error" role="alert">Definition unavailable: {definition.error} {#if automation}Showing the last received version.{/if}</p>{/if}
  {#if view.actionError}<p class="error" role="alert">{view.actionError}</p>{/if}
  {#if automation}
    <header class="bento-card heading">
      <div>
        <h1>{automation.name}</h1>
        <div class="status"><strong>{trigger.label}</strong>{#if workspace.running}<AutomationBadge status="running" />{/if}
          {#if automation.schedule}<span>{automationSchedule(automation.schedule, automation.timezone)}</span>{/if}
        </div>
        <dl class="info-pairs">
          <div><dt>Last run</dt><dd>{#if latest}{automationTime(latest.startedAt)}{:else if history.value}None recorded{:else}Unavailable{/if}</dd></div>
          <div><dt>Next scheduled run</dt><dd>{automationNextRun(automation)}</dd></div>
        </dl>
        <details><summary>Trigger details</summary><p class="automation-note">{trigger.description}</p>
          {#if automation.schedule}<code>{automation.schedule}</code> · {automation.timezone ?? 'UTC'}{/if}
        </details>
      </div>
      <div class="controls">
        {#if workspace.running}
          <button class="btn btn-primary" disabled={view.busy} onclick={() => act('stop')}><Icon name="stop" />Stop run</button>
          <p>Stops remaining steps, including finalizers.</p>
        {:else}
          <button class="btn btn-primary" disabled={view.busy || !history.value || Boolean(history.error)} onclick={() => act('start')}><Icon name="send" />Run now</button>
          <p>{#if history.error}Waiting for run status.{:else}Runs the saved definition once, even when paused.{/if}</p>
        {/if}
        {#if workspace.canEdit}
          {#if automation.schedule}<button class="btn" disabled={view.busy} onclick={() => act('toggle')}>{#if automation.enabled}Pause schedule{:else}Resume schedule{/if}</button>{/if}
          <details bind:this={menu}>
            <summary id="definition-menu">Manage definition</summary>
            <div class="controls">
              <button class="btn" disabled={view.busy} aria-expanded={view.editing} onclick={() => { closeMenu(); if (view.editing) editor?.requestClose(); else void showEditor(true); }}><Icon name="file" size={15} />{#if view.editing}Close editor{:else}Edit definition{/if}</button>
              <button class="btn btn-danger" disabled={cannotDelete} aria-haspopup="dialog" onclick={() => confirmation?.showModal()}><Icon name="trash" size={15} />Delete automation</button>
            </div>
          </details>
          <dialog bind:this={confirmation} aria-labelledby="delete-title">
            <h2 id="delete-title">Delete {automation.name}?</h2>
            <p>This removes the automation, its draft and run history. This cannot be undone.</p>
            <div class="line"><button class="btn" onclick={() => confirmation?.close()}>Cancel</button>
              <button class="btn btn-danger" disabled={cannotDelete} onclick={() => { confirmation?.close(); void act('delete'); }}>Delete automation</button></div>
          </dialog>
        {/if}
      </div>
    </header>
    {#if view.editing && workspace.canEdit}
      <div id="automation-editor">{#key automation.id}<AutomationEditor bind:this={editor} {automation} busy={view.busy} onsave={save} oncancel={() => showEditor(false)} />{/key}</div>
    {:else if view.editing}<p class="automation-note" role="status">Editing is unavailable here. Your draft is kept until you return to the desktop host dashboard.</p>{/if}
  {:else if !definition.error}<p role="status">Loading automation…</p>{/if}
  <div class="panes">
    {#if automation}
      <section class="bento-card" aria-labelledby="definition-title">
        <span class="eyebrow">SAVED DEFINITION</span>
        <h2 id="definition-title">Execution order</h2>
        <p class="automation-note">Updated {automationTime(automation.updatedAt)} · Configured steps, not measured results.</p>
        <AutomationFlow {automation} />
        <p class="detail-host-note"><Icon name="alert" size={16} /><span>Commands and Pi tasks use the host user's permissions. They are not sandboxed.</span></p>
        {#if !workspace.canEdit}<p class="automation-note detail-access-note">{#if companion.isAdmin}To edit or pause, open the local admin dashboard in a desktop-width window.{:else}Paired devices can start and stop runs. Only the desktop host dashboard allows editing, schedule changes and deletion.{/if}</p>{/if}
        <details class="script-view"><summary>Advanced · Saved JSON</summary><pre>{JSON.stringify(automationDraft(automation), null, 2)}</pre></details>
      </section>
    {/if}
    <AutomationHistory runs={workspace.runs} limit={automation?.historyLimit} error={history.error} loaded={Boolean(history.value)} />
  </div>
</div>
<style>
  .line, .status { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
  .line { justify-content: space-between; }
  .heading, .panes { display: grid; grid-template-columns: minmax(0, 1fr); gap: 18px; align-items: start; }
  .heading { background: linear-gradient(120deg, var(--accent-soft), transparent 65%), var(--clay-surface); font-size: .82rem; }
  .status { margin-top: 8px; color: var(--text-2); }
  strong { color: var(--accent-text); }
  .controls { display: grid; gap: 8px; grid-template-columns: minmax(0, 1fr); }
  .controls p { font-size: .78rem; line-height: 1.5; color: var(--text-2); }
  .heading summary { padding: 14px 0; min-height: 44px; }
  dialog { background: var(--surface); color: var(--text); width: min(420px, 92vw); margin: auto; border: 1px solid var(--border-strong); border-radius: 20px; padding: 20px; }
  dialog p { margin: 16px 0; }
  dialog::backdrop { background: rgb(0 0 0 / .55); }
  @media(min-width: 700px) { .heading { grid-template-columns: minmax(0, 1fr) minmax(180px, 30%); } }
  @media(min-width: 901px) { .panes { grid-template-columns: minmax(0, 1.25fr) minmax(0, 1fr); } }
</style>
