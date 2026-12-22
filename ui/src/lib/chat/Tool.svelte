<script lang="ts">
  import type { Snippet } from 'svelte';
  import Icon from '../Icon.svelte';
  import { durationLabel, isFileChange, type ActivityRow } from '../session-activity.ts';
  import { replacementDiff } from '../diff.ts';
  import { fileChangeDetail, needsAttention, toolSummary, type FileChangeDetail } from './conversation.ts';

  let { row, children, oninspect }: { row: ActivityRow; children: Snippet; oninspect: (detail: FileChangeDetail) => void } = $props();
  const entry = $derived(row.entry);
  const tool = $derived(toolSummary(entry));
  const lines = $derived(tool.result.split('\n').length);
  const patches = $derived(tool.replacements.map(replacement => replacementDiff(replacement.before, replacement.after)));
  const failed = $derived(row.children.filter(child => child.entry.status === 'error').length);
</script>

{#snippet content()}
  {#each patches as patch, index}
    <p>{#if entry.title.toLowerCase() === 'write'}Written content · previous file not captured{:else}Edit {index + 1} · captured lines{/if}</p>
    {#if patch.length}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex (keyboard scrolling) -->
      <pre class="patch" role="region" aria-label="Captured lines {index + 1}" tabindex="0">{#each patch as line}<span class={line.kind}>{line.marker} {line.text}</span>{/each}</pre>
    {:else}<p>No text changes in the captured lines.</p>{/if}
  {:else}<p>No file content was captured for this operation.</p>{/each}
{/snippet}

<div class="label"><strong title={tool.command}>{tool.title}</strong>
  {#if entry.durationMs !== undefined}<span>{durationLabel(entry.durationMs)}</span>{/if}
  {#if entry.status === 'running'}<b class="running">Running</b>
  {:else if entry.status === 'ok'}<span>OK</span>
  {:else if entry.status === 'error'}<b>Failed</b>{/if}
</div>
{#if tool.snippet}<code>{tool.snippet}</code> {tool.range}{/if}
{#each tool.questions as question}<p>{question}</p>{/each}
{#if entry.progress}<pre>{entry.progress}</pre>{/if}
{#if row.children.length}
  <details open={entry.status !== 'ok' || row.children.some(needsAttention)}>
    <summary>{row.children.length} nested {#if row.children.length === 1}call{:else}calls{/if}{#if failed} · {failed} failed{/if}</summary>
    <ol>{@render children()}</ol>
  </details>
{/if}
{#if isFileChange(entry)}
  {#if tool.replacements.length}<details><summary>Preview change{#if tool.replacements.length > 1} · {tool.replacements.length} edits{/if}</summary>{@render content()}</details>{/if}
  <button class="btn btn-ghost" aria-haspopup="dialog" aria-label="Open details for {tool.snippet}" onclick={() => oninspect(fileChangeDetail(entry))}><Icon name="maximize" size={14} />Details</button>
{/if}
{#if tool.result && (!isFileChange(entry) || entry.status === 'error')}
  <details open={entry.status === 'error'}>
    <summary>Full output · {lines} {#if lines === 1}line{:else}lines{/if}</summary>
    <!-- svelte-ignore a11y_no_noninteractive_tabindex (keyboard scrolling) -->
    <pre role="region" aria-label="Tool output" tabindex="0" class:error={entry.status === 'error'}>{tool.result}</pre>
  </details>
{/if}

<style>
  .label { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; font-size: .83rem; }
  strong { color: var(--text); }
  b, .error { color: var(--danger); }
  .running, summary:hover { color: var(--accent-text); }
  summary { cursor: pointer; padding-block: 10px; min-height: 44px; }
  code, pre { white-space: pre-wrap; font-size: .82rem; overflow-wrap: anywhere; }
  pre { background: var(--code-bg); padding: 10px; border-radius: 10px; overflow: auto; max-height: 45dvh; }
  .patch { white-space: pre; }
  .patch span { display: block; width: max-content; min-width: 100%; }
  .patch :global(.add) { background: var(--diff-add); }
  .patch :global(.del) { background: var(--diff-del); }
  ol { list-style: none; margin: 0; padding-left: 3%; border-left: 2px solid var(--border-strong); }
</style>
