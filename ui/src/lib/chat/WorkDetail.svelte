<script lang="ts">
  import Icon from '../Icon.svelte';
  import TerminalOutput from '../TerminalOutput.svelte';
  import { elapsedTime } from '../format.ts';
  import { prettify, renderOutputMarkdown } from '../markdown.ts';
  import { agentReport, isActive, workStatus, type WorkItem } from './work.ts';

  let { item, now }: { item: WorkItem; now: number } = $props();
  const status = $derived(workStatus(item));
  const active = $derived(isActive(item));
  const report = $derived(agentReport(item.output ?? ''));
  const files = $derived.by(() => {
    if (item.changed?.length) return item.changed;
    return report.files;
  });
  const time = $derived.by(() => {
    if (item.startedAt === undefined) return '';
    if (active) return elapsedTime(item.startedAt, now);
    if (item.endedAt !== undefined) return elapsedTime(item.startedAt, item.endedAt);
    return '';
  });
  const about = $derived([item.kind, item.role, item.model].filter(Boolean).join(' · '));
</script>

<div class="facts">
  <span class="status {status.tone}">{status.label}</span>
  <span>{about}</span>
  {#if time}<span>{time}</span>{/if}
  {#if item.startedAt !== undefined}<span>Started {new Date(item.startedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>{/if}
</div>

{#if active && item.activity}<p class="now"><Icon name="activity" size={15} />{item.activity}</p>{/if}
{#if item.error}<p class="error" role="alert"><Icon name="alert" size={15} />{item.error}</p>{/if}

{#if item.kind === 'Shell'}
  {#if item.output?.trim()}
    <TerminalOutput text={item.output} label="Shell output" live={active} failed={status.tone === 'failed'} />
    <p class="hint">What Pi last read from this shell{#if active}; it updates when Pi reads it again{/if}.</p>
  {:else}<p class="empty">Pi hasn’t read any output from this shell yet.</p>{/if}
{:else}
  {#if report.body}
    <div class="md report" use:prettify={{ text: report.body, final: !active }}>{@html renderOutputMarkdown(report.body)}</div>
  {:else if active}<p class="empty">The report appears here when this agent finishes its turn.</p>
  {:else}<p class="empty">This agent did not leave a report.</p>{/if}
  {#if files.length}
    <h3>Edited {files.length} {#if files.length === 1}file{:else}files{/if}</h3>
    <ul class="files">{#each files as path (path)}<li><Icon name="file" size={14} /><code>{path}</code></li>{/each}</ul>
  {/if}
  {#if report.facts.length}
    <details>
      <summary>Run details</summary>
      <dl>{#each report.facts as item}<div><dt>{item.label}</dt><dd>{item.value}</dd></div>{/each}</dl>
    </details>
  {/if}
{/if}

<style>
  .facts { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 12px; margin-bottom: 12px; font-size: .8rem; color: var(--text-2); }
  .status { padding: 2px 10px; border-radius: 999px; background: var(--surface-3); color: var(--text-2); font-weight: 650; }
  .status.active { background: var(--accent-soft); color: var(--accent-text); }
  .status.ok { background: var(--ok-soft); color: var(--ok); }
  .status.failed { background: var(--danger-soft); color: var(--danger); }
  p { margin: 8px 0; font-size: .84rem; color: var(--text-2); overflow-wrap: anywhere; }
  .now, .error { display: flex; gap: 8px; align-items: flex-start; }
  .now :global(.icon), .error :global(.icon) { flex: none; margin-top: 3px; }
  .now { color: var(--accent-text); }
  .error { padding: 10px 12px; border-radius: var(--clay-radius-sm); background: var(--danger-soft); color: var(--danger); }
  .hint { font-size: .76rem; }
  .empty { padding: 24px 12px; text-align: center; border-radius: var(--clay-radius-sm); background: var(--surface-2); }
  .report { padding: 14px 16px; border: 1px solid var(--border); border-radius: var(--clay-radius-sm); background: var(--surface-2); --code-bg: var(--surface-3); font-size: .9rem; line-height: 1.6; overflow-wrap: anywhere; }
  h3 { margin: 16px 0 6px; font-size: .86rem; }
  .files { display: grid; gap: 2px; margin: 0; padding: 0; list-style: none; }
  .files li { display: flex; gap: 8px; align-items: center; min-width: 0; padding: 4px 0; color: var(--text-2); }
  .files :global(.icon) { flex: none; }
  .files code { min-width: 0; font-size: .8rem; overflow-wrap: anywhere; color: var(--text); }
  details { margin-top: 8px; font-size: .82rem; }
  summary { min-height: 44px; padding: 12px 0; cursor: pointer; color: var(--text-2); }
  dl { display: grid; gap: 8px; margin: 0; }
  dt { font-size: .74rem; color: var(--text-3); }
  dd { margin: 0; overflow-wrap: anywhere; }
</style>
