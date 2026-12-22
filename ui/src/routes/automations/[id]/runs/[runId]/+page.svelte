<script lang="ts">
  import { page } from '$app/state';
  import Icon from '#lib/Icon.svelte';
  import AutomationBadge from '#lib/AutomationBadge.svelte';
  import AutomationResult from '#lib/AutomationResult.svelte';
  import { automationTime, automationRunTiming, runOutcomeDescriptions } from '#lib/automations.ts';
  import { historyQuery, historySelection, orderedRuns, previousRun } from '#lib/automation-history.ts';
  import { automationResource } from '#lib/automation-resource.svelte.ts';
  import type { Automation, AutomationRun } from '#lib/types.ts';
  import '#lib/automation.css';

  const base = $derived('/automations/' + encodeURIComponent(page.params.id ?? ''));
  const runId = $derived(page.params.runId ?? '');
  const selection = $derived(historySelection(page.url.searchParams));
  const back = $derived(base + historyQuery(selection.status, selection.page, runId) + '#history');
  const definition = automationResource<Automation>(() => '/api' + base, 5000, () => true);
  const history = automationResource<{ runs: AutomationRun[] }>(() => '/api' + base + '/runs', 5000, () => true);
  const report = automationResource<AutomationRun>(() => '/api' + base + '/runs/' + encodeURIComponent(runId), 3000, item => item.status !== 'running');
  const previous = $derived(previousRun(orderedRuns(history.value?.runs ?? []), runId));
  const run = $derived(report.value);
</script>
<svelte:head><title>Run {runId} · {definition.value?.name ?? 'Automation'} · Pi Companion</title></svelte:head>
<div class="page automation-workspace run-report">
  <nav aria-label="Run navigation">
    <a class="btn btn-ghost" href={back}><Icon name="back" size={16} />Back to history</a>
    {#if previous}<a class="btn" href={base + '/runs/' + encodeURIComponent(previous.id) + historyQuery(selection.status, selection.page)}>Previous run</a>{/if}
  </nav>
  <header class="bento-card">
    <a class="name" href={base + historyQuery(selection.status, selection.page)}>{definition.value?.name ?? page.params.id}</a>
    <h1>Run {runId}</h1>
    {#if run}
      {@const timing = automationRunTiming(run)}
      <div class="chips" role="status" aria-atomic="true">
        <AutomationBadge status={run.status} />
        <span>Started · {automationTime(run.startedAt)}</span>
        {#if timing.endedAt}<span>Ended · {timing.endedAt}</span>{/if}
        <span>Duration · {timing.duration}</span>
      </div>
      <p>{runOutcomeDescriptions[run.status]}</p>
      {#if run.sessionId}<a class="btn" href={'/sessions/' + encodeURIComponent(run.sessionId)}><Icon name="sessions" />View read-only Pi session</a>{/if}
    {/if}
  </header>
  {#if definition.error}<p class="error" role="status">Automation name unavailable: {definition.error}</p>{/if}
  {#if history.error}<p class="error" role="status">Run navigation unavailable: {history.error}</p>{/if}
  {#if report.error}<p class="error" role="alert">Report refresh failed: {report.error} {#if run}Showing the last received report.{/if}</p>{/if}
  {#if run}
    <div class="bento-card">{#key run.id}<AutomationResult text={run.result} running={run.status === 'running'} />{/key}</div>
  {:else if !report.error}<p role="status">Loading run details…</p>{/if}
</div>
<style>
  nav, .chips { display: flex; align-items: center; flex-wrap: wrap; gap: 10px; }
  nav { justify-content: space-between; }
  header { display: grid; grid-template-columns: minmax(0, 1fr); justify-items: start; gap: 12px; font-size: .85rem; line-height: 1.55; }
  .name { color: var(--accent-text); text-underline-offset: 4px; }
  .chips span { background: var(--surface-2); color: var(--text-2); font-size: .76rem; border: 1px solid var(--border); border-radius: 14px; padding: 5px 10px; }
</style>
