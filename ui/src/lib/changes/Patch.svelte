<script lang="ts">
  import { numberDiffLines } from '../diff.ts';
  import { changeKind, splitPath, type Row } from './review.ts';
  import type { Review } from './review.svelte.ts';
  import FileBadges from './FileBadges.svelte';

  let { review, file }: { review: Review; file: Row } = $props();
  const kind = $derived(changeKind(file));
  const where = $derived(splitPath(file.path));
  // Git's own header lines repeat what the heading already says.
  const lines = $derived(numberDiffLines(file, review.lineLimit).filter((line, index) => index >= firstHunk));
  const firstHunk = $derived(Math.max(0, file.lineClasses.indexOf('hunk')));
</script>

<!-- svelte-ignore a11y_no_noninteractive_tabindex (keyboard access to both scroll axes) -->
<div class="patch" tabindex="0" role="region" aria-label="Patch for {file.path}">
  <div class="heading">
    <div class="name"><strong>{where.name}</strong><FileBadges {file} /></div>
    <small class="facts">
      <span>{kind.label}</span>
      {#if where.directory}<code>{where.directory}</code>{/if}
      {#if file.entry?.attribution === 'session'}<span title="The file can include other people's changes too">Edited by Pi</span>{/if}
    </small>
    {#if file.oldPath && file.newPath && file.oldPath !== file.newPath}
      <small>{#if file.isCopy}Copied{:else}Renamed{/if} from <code>{file.oldPath}</code></small>
    {/if}
    {#if file.entry?.omitted === 'confirm'}
      <p>Preview hidden. This file may contain secrets.</p>
      <button class="btn" disabled={!review.online || review.busy} onclick={() => review.confirmPreview(file)}>Reveal this file…</button>
    {:else if file.entry?.omitted === 'blocked'}<p>Preview blocked to protect sensitive content.</p>
    {:else if file.binary}<p>Binary file · no text preview.</p>
    {:else if file.truncated}<p>Incomplete patch. Line totals are unavailable.</p>{/if}
  </div>
  {#if !file.entry?.omitted && !file.binary}
    <pre>{#each lines as line}<span class="line {line.lineClass}" class:add={line.lineClass === 'add'} class:del={line.lineClass === 'del'} class:hunk={line.lineClass === 'hunk'}><span class="number old">{line.oldLine ?? ''}</span><span class="number new">{line.newLine ?? ''}</span><span class="text">{line.text || ' '}</span></span>{/each}</pre>
    {#if file.lines.length > review.lineLimit}
      <button class="btn more" onclick={() => review.lineLimit += 500}>Show more · {file.lines.length - review.lineLimit} lines left</button>
    {/if}
  {/if}
</div>

<style>
  .patch { min-width: 0; min-height: 0; flex: 1; overflow: auto; background: var(--code-bg); overscroll-behavior: contain; }
  .patch:focus-visible { outline-offset: -3px; }
  .heading { position: sticky; left: 0; background: var(--surface); padding: 4px 14px 10px; border-bottom: 1px solid var(--border); font-size: .9rem; overflow-wrap: anywhere; display: grid; gap: 4px; }
  .name { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
  .name strong { min-width: 0; }
  small { color: var(--text-2); font-size: .76rem; }
  .facts { display: flex; flex-wrap: wrap; gap: 2px 12px; }
  .heading code { white-space: pre-wrap; }
  .heading p { margin: 0; color: var(--text-2); }
  button { justify-self: start; max-width: 100%; white-space: normal; }
  pre { margin: 0; width: max-content; min-width: 100%; padding: 10px 0; line-height: 1.6; font-size: .8rem; }
  .line { display: grid; grid-template-columns: 6ch 6ch minmax(0,1fr); min-height: 1.6em; white-space: pre; }
  .number { color: var(--text-3); text-align: right; padding-right: 1ch; user-select: none; }
  .text { padding: 0 10px; }
  .add { background: var(--diff-add); }
  .del { background: var(--diff-del); }
  .hunk { color: var(--accent-text); background: var(--surface-2); }
  /* Phones: one gutter, and long lines wrap instead of scrolling sideways. */
  @container (max-width: 610px) {
    pre { width: 100%; }
    .line { grid-template-columns: 5ch minmax(0,1fr); }
    .line:not(.del) .old, .line.del .new { display: none; }
    .text { white-space: pre-wrap; overflow-wrap: anywhere; padding: 0 10px 0 4px; }
  }
  .more { position: sticky; left: 8px; margin-bottom: 8px; }
</style>
