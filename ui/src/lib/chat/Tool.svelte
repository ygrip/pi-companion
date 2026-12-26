<script lang="ts">
  import type { Snippet } from 'svelte';
  import Icon from '../Icon.svelte';
  import { durationLabel, isFileChange, type ActivityRow } from '../session-activity.ts';
  import TerminalOutput from '../TerminalOutput.svelte';
  import { isShellTool } from '../shell-activity.ts';
  import { replacementDiff } from '../diff.ts';
  import { fileChangeDetail, needsAttention, toolSummary, type FileChangeDetail } from './conversation.ts';

  /** Longer failures start collapsed, so one failed command never fills the screen. */
  const SHORT_OUTPUT = 6;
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

<div class="label">
  <span class="mark {entry.status}" aria-hidden="true"></span>
  <strong title={tool.command || tool.title}>{tool.title}</strong>
  {#if entry.status === 'running'}<b class="running">Running</b>
  {:else if entry.status === 'ok'}<span class="sr-only">OK</span>
  {:else if entry.status === 'error'}<b>Failed</b>{/if}
  {#if entry.durationMs !== undefined}<span class="duration">{durationLabel(entry.durationMs)}</span>{/if}
</div>
{#if tool.snippet}<div class="snippet"><code>{tool.snippet}</code> {tool.range}</div>{/if}
{#each tool.questions as question}<p>{question}</p>{/each}
{#if entry.progress}<TerminalOutput text={entry.progress} label="Live output" live />{/if}
{#if row.children.length}
  <details open={entry.status !== 'ok' || row.children.some(needsAttention)}>
    <summary>{row.children.length} nested {#if row.children.length === 1}call{:else}calls{/if}{#if failed} · {failed} failed{/if}</summary>
    <ol>{@render children()}</ol>
  </details>
{/if}
{#if isFileChange(entry)}
  <div class="file-actions">
    {#if tool.replacements.length}<details><summary>Preview change{#if tool.replacements.length > 1} · {tool.replacements.length} edits{/if}</summary>{@render content()}</details>{/if}
    <button class="btn btn-ghost" aria-haspopup="dialog" aria-label="Open details for {tool.snippet}" onclick={() => oninspect(fileChangeDetail(entry))}><Icon name="maximize" size={14} />Details</button>
  </div>
{/if}
{#if tool.result && (!isFileChange(entry) || entry.status === 'error')}
  <details open={entry.status === 'error' && lines <= SHORT_OUTPUT}>
    <summary>Full output · {lines} {#if lines === 1}line{:else}lines{/if}</summary>
    {#if isShellTool(entry.title)}<TerminalOutput text={tool.result} label="Tool output" failed={entry.status === 'error'} />
    {:else}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex (keyboard scrolling) -->
      <pre role="region" aria-label="Tool output" tabindex="0" class:error={entry.status === 'error'}>{tool.result}</pre>
    {/if}
  </details>
{/if}

<style>
  .label { display: flex; align-items: center; gap: 8px; min-width: 0; min-height: 24px; white-space: nowrap; font-size: .83rem; }
  strong { min-width: 0; overflow: hidden; text-overflow: ellipsis; color: var(--text); font-weight: 600; }
  b { color: var(--danger); }
  pre.error { border-left: 3px solid var(--danger); }
  .duration { flex: none; font-size: .72rem; color: var(--text-3); }
  .mark { width: 7px; height: 7px; flex: none; border-radius: 50%; background: var(--text-3); }
  .mark.ok { background: var(--ok); }
  .mark.error { background: var(--danger); }
  .mark.running { background: var(--accent); animation: breathe 1.4s ease-in-out infinite alternate; }
  @keyframes breathe { to { opacity: .3; } }
  @media (prefers-reduced-motion: reduce) { .mark.running { animation: none; } }
  .running, summary:hover { color: var(--accent-text); }
  .snippet { max-height: 6em; overflow: auto; }
  summary { cursor: pointer; padding-block: 10px; min-height: 44px; }
  /* One line: the preview spans the row, so it opens at full width, and Details sits at its end. */
  .file-actions { display: grid; grid-template-columns: minmax(0,1fr) auto; margin-block: -6px; font-size: .8rem; }
  .file-actions details { grid-area: 1 / 1 / auto / -1; min-width: 0; }
  .file-actions summary { padding-block: 12px; }
  .file-actions button { grid-area: 1 / 2; align-self: start; padding-inline: 8px; font-size: .8rem; font-weight: 500; }
  .file-actions button:only-child { grid-column: 1; justify-self: start; padding-inline: 0; }
  code, pre { white-space: pre-wrap; font-size: .82rem; overflow-wrap: anywhere; }
  pre { background: var(--code-bg); padding: 10px; border-radius: var(--radius); overflow: auto; max-height: 45dvh; }
  .patch { white-space: pre; }
  .patch span { display: block; width: max-content; min-width: 100%; }
  .patch :global(.add) { background: var(--diff-add); }
  .patch :global(.del) { background: var(--diff-del); }
  ol { list-style: none; margin: 0; padding-left: 3%; border-left: 2px solid var(--border); }
</style>
