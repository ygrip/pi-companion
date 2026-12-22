<script lang="ts">
  import { page } from '$app/state';
  import { goto } from '$app/navigation';
  import AutomationBadge from './AutomationBadge.svelte';
  import AutomationPagination from './AutomationPagination.svelte';
  import { automationTime, automationRunTiming, runLabels, runOutcomeDescriptions } from './automations.ts';
  import { historySelection, historyQuery, runHistory } from './automation-history.ts';
  import type { AutomationRun } from './types.ts';
  let { runs, limit, error, loaded }: { runs: AutomationRun[]; limit?: number; error: string; loaded: boolean } = $props();
  // A shallow navigation leaves `page.url` alone and reports the new address separately.
  const selection = $derived(historySelection((page.shallow?.url ?? page.url).searchParams));
  const history = $derived(runHistory(runs, selection));
  const latest = $derived(runs[0]);
  const base = $derived('/automations/' + encodeURIComponent(page.params.id ?? ''));
  const report = (id: string) => base + '/runs/' + encodeURIComponent(id) + historyQuery(selection.status, history.page);
  function select(status: string, number: number) {
    void goto(base + historyQuery(status, number) + '#history', { shallow: true, replace: true, state: page.state });
  }
  let restored = '';
  $effect(() => {
    if (!loaded || page.url.hash !== '#history') return;
    const key = base + '#' + selection.selected;
    if (restored === key) return;
    restored = key;
    const active = document.getElementById('run-' + selection.selected);
    if (active) active.focus();
    else document.getElementById('history')?.scrollIntoView();
  });
</script>
<section class="bento-card collection" id="history" aria-label="Recorded runs">
  {#if error}<p role="alert" class="error">History unavailable: {error} {#if loaded}Showing the last received runs.{/if}</p>{/if}
  {#if !loaded}
    {#if !error}<p role="status">Loading history…</p>{/if}
  {:else if !latest}
    <h2>No runs recorded</h2><p class="automation-note">Run now starts the saved steps on the host.</p>
  {:else}
    <div class="latest">
      <div class="line"><h2>Latest run</h2><AutomationBadge status={latest.status} /></div>
      <p>{automationTime(latest.startedAt)} · {automationRunTiming(latest).duration}</p>
      <p>{runOutcomeDescriptions[latest.status]}</p>
      <a class="btn" href={report(latest.id)}>Open run report</a>
    </div>
    <div class="collection-toolbar">
      <h2>Run history</h2>
      <label class="filter-field">Run status<select value={selection.status} onchange={event => select(event.currentTarget.value, 1)}>
        <option value="all">All statuses</option>
        {#each Object.entries(runLabels) as [value, label]}<option {value}>{label}</option>{/each}
      </select></label>
    </div>
    <p class="automation-note">Newest first{#if limit} · Up to {limit} finished runs plus any active run{/if}</p>
    <div class="rows">
      {#each history.items as run (run.id)}
        <a class="line" href={report(run.id)} id={'run-' + run.id} class:selected={selection.selected === run.id}>
          <span>{automationTime(run.startedAt)}<small>{automationRunTiming(run).duration} · {run.id}</small></span>
          <AutomationBadge status={run.status} />
        </a>
      {:else}<p role="status">No runs with this status. Choose another filter.</p>{/each}
    </div>
    <AutomationPagination page={history.page} pages={history.pages} total={history.total} onchange={number => select(selection.status, number)} />
  {/if}
</section>
<style>
  #history { scroll-margin-top: 12px; gap: 12px; }
  .latest { display: grid; gap: 10px; padding-bottom: 16px; border-bottom: 1px solid var(--border); }
  .latest p, .rows { font-size: .82rem; line-height: 1.55; }
  .line { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }
  a.line { border-top: 1px solid var(--border); padding: 11px 6px; color: var(--text); text-decoration: none; }
  a.line:hover, a.selected { background: var(--accent-soft); color: var(--accent-text); }
  .line > span { min-width: 0; flex: 1 1 148px; }
  small { display: block; color: var(--text-2); font-size: .72rem; }
</style>
