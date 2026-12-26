<script lang="ts">
  import { WorkDialogsState } from './work-dialogs.svelte.ts';
  import Icon from '../Icon.svelte';
  import { elapsedTime } from '../format.ts';
  import { companion } from '../companion.svelte.ts';
  import type { SessionTask } from '../types.ts';
  import { isActive, workPreview, workStatus, taskLabels, taskIcons, type WorkItem } from './work.ts';
  import WorkDetail from './WorkDetail.svelte';

  let { items, active, tasks, completed, total }: { items: WorkItem[]; active: WorkItem[]; tasks: SessionTask[]; completed: number; total: number } = $props();
  const state = new WorkDialogsState();
  const selected = $derived(state.selected);
  const backgroundTab = $derived(state.backgroundTab);
  const backgroundNow = $derived(state.backgroundNow);
  const selectedBackgroundItem = $derived(items.find(item => item.kind === selected?.kind && item.id === selected?.id));
  const stopped = $derived(items.filter(item => !isActive(item)));
  const shown = $derived.by(() => {
    if (backgroundTab === 'active') return active;
    return stopped;
  });
  export function openBackground() { state.openBackground(); }
  export function openTasks() { state.taskDialog?.showModal(); }
</script>

<dialog class="background-popup background-list" bind:this={state.backgroundDialog} aria-labelledby="background-title" onclose={state.closeBackground}>
  <header><h2 id="background-title">Background work</h2><button class="btn btn-ghost btn-icon" aria-label="Close background work" onclick={() => state.backgroundDialog?.close()}><Icon name="close" /></button></header>
  <p>Shells and subagents Pi started in this session.{#if companion.connection !== 'online'} Showing the last report.{/if}</p>
  <div class="segmented" role="group" aria-label="Filter background work by status">
    <button aria-pressed={backgroundTab === 'active'} onclick={() => state.backgroundTab = 'active'}>Active {active.length}</button>
    <button aria-pressed={backgroundTab === 'stopped'} onclick={() => state.backgroundTab = 'stopped'}>Finished {stopped.length}</button>
  </div>
  <ul>
    {#each shown as item (item.kind + item.id)}
      {@const status = workStatus(item)}
      <li><button class="job" onclick={() => state.openBackgroundDetail(item)} aria-haspopup="dialog">
        <Icon name={item.icon} size={18} />
        <span class="about">
          <strong>{item.name}</strong>
          <small class="facts"><b class={status.tone}>{status.label}</b>{#if isActive(item) && item.startedAt !== undefined}<span>{elapsedTime(item.startedAt, backgroundNow)}</span>{/if}{#if item.role}<span>{item.role}</span>{/if}</small>
          <span class="preview" class:mono={item.kind === 'Shell'}>{workPreview(item) ?? 'No output yet'}</span>
        </span>
        <Icon name="chevron" size={14} />
      </button></li>
    {:else}<li class="none">{#if backgroundTab === 'active'}Nothing is running right now.{:else}Nothing has finished yet.{/if}</li>{/each}
  </ul>
</dialog>
<dialog class="background-popup background-detail" bind:this={state.backgroundDetailDialog} aria-labelledby="background-detail-title" onclose={() => state.selected = undefined}>
  <header><h2 id="background-detail-title">{selectedBackgroundItem?.name ?? 'Task details'}</h2><button class="btn btn-ghost btn-icon" aria-label="Back to background work" onclick={() => state.backgroundDetailDialog?.close()}><Icon name="close" /></button></header>
  {#if selectedBackgroundItem}<WorkDetail item={selectedBackgroundItem} now={backgroundNow} />
  {:else}<p>This task is no longer in the latest report.</p>{/if}
</dialog>
<dialog bind:this={state.taskDialog} aria-labelledby="tasks-title">
  <header><h2 id="tasks-title">Tracked tasks</h2><button class="btn btn-ghost btn-icon" aria-label="Close tracked tasks" onclick={() => state.taskDialog?.close()}><Icon name="close" /></button></header>
  <p>{completed} of {total} complete{#if companion.connection !== 'online'} · last reported{/if}</p>
  {#if tasks.length}
    <progress max={Math.max(total, 1)} value={completed} aria-label="Tracked tasks completed"></progress>
    <ol class="task-list" aria-label="Task list">
      {#each tasks as task (task.id)}
        <li class:subtask={Boolean(task.parentId)}><Icon name={taskIcons[task.status]} size={16} /> <strong>{task.title}</strong>
          <small>{taskLabels[task.status]}{#if task.status === 'in_progress' && task.activeForm} · {task.activeForm}{/if}</small>
          {#if task.details}<p>{task.details}</p>{/if}
        </li>
      {/each}
    </ol>
  {:else}<p>No tracked tasks in this session. Pi Jar tasks appear automatically; other extensions can publish compatible task snapshots.</p>{/if}
</dialog>

<style>
  dialog { width: min(560px,94vw); max-height: 92dvh; padding: 16px; margin: auto; border-radius: var(--clay-radius); box-shadow: var(--clay-raised); background: var(--surface); color: var(--text); border: 1px solid var(--border); overflow-wrap: anywhere; }
  dialog::backdrop { background: var(--overlay); }
  header { display: flex; justify-content: space-between; align-items: center; }
  h2 { font-size: 1.1rem; margin: 0; }
  p, small, .preview { color: var(--text-2); font-size: .82rem; margin: 4px 0 10px; display: block; }
  .about { min-width: 0; }
  .about .facts { display: flex; gap: 10px; }
  .about small, .preview { margin: 2px 0 0; }
  .about strong, .preview { display: block; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .mono { font-family: var(--mono); font-size: .76rem; }
  b { font-weight: 650; } .active { color: var(--accent-text); } .ok { color: var(--ok); } .failed { color: var(--danger); }
  .none { padding: 24px 12px; text-align: center; color: var(--text-2); }
  .task-list { overflow: auto; }
  ul, ol { display: grid; gap: 8px; list-style: none; padding: 0; font-size: .9rem; }
  .job, ol li { border: 1px solid var(--border); border-radius: 12px; padding: 12px; background: var(--surface-2); color: inherit; }
  .job { display: grid; grid-template-columns: auto minmax(0,1fr) auto; align-items: center; gap: 12px; text-align: left; width: 100%; border-radius: var(--clay-radius-sm); box-shadow: var(--clay-soft); }
  .job:hover { background: var(--surface-3); }
  .subtask { margin-left: 16px; }
  progress { width: 100%; accent-color: var(--accent); }
  .background-detail { width: min(760px,94vw); }
</style>
