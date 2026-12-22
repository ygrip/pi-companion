<script lang="ts">
  import { onMount } from 'svelte';
  import ReviewHeader from './ReviewHeader.svelte';
  import FileBadges from './FileBadges.svelte';
  import Patch from './Patch.svelte';
  import { Review } from './review.svelte.ts';
  import { tabIndex } from './review.ts';

  let { id, ended, readOnly, reconnecting }: { id: string; ended: boolean; readOnly: boolean; reconnecting: boolean } = $props();
  const review = new Review(() => id, () => !ended && !readOnly && !reconnecting);
  let root: HTMLDivElement;
  onMount(() => root.focus());
</script>

<div class="changes" role="region" aria-label="Worktree review" tabindex="-1" bind:this={root}>
  <ReviewHeader {review} {ended} />
  {#if review.summary.rows.length}
    <div class="panes" class:detail={review.detail && Boolean(review.current)}>
      <nav aria-label="Changed file navigation">
        <label>
          <span class="sr-only">Filter changed files</span>
          <input class="input" type="search" placeholder="Filter changed files…" bind:value={review.query} />
        </label>
        <div class="files">
          {#each review.rows as file, index (file.id)}
            {#if review.rows[index - 1]?.status !== file.status}<h3>{file.status}</h3>{/if}
            <button class="file" data-file aria-current={review.current?.id === file.id} tabindex={tabIndex(review.current, file)}
              onclick={() => review.open(file, root)} onkeydown={event => review.navigate(event, file, root)}>
              <span class="sr-only">{file.status}</span><code>{file.path}</code>
              <FileBadges {file} />
            </button>
          {:else}
            <div class="empty"><p>No matching files.</p><button class="btn" onclick={() => review.query = ''}>Clear filter</button></div>
          {/each}
        </div>
      </nav>
      {#if review.current}
        <div class="viewer">
          <button data-back class="btn btn-ghost" onclick={() => review.back(root)}>← Back to files</button>
          {#key review.current.id}<Patch {review} file={review.current} />{/key}
        </div>
      {/if}
    </div>
  {:else}
    <div class="empty" role="status">
      {#if ended}Changes are unavailable after the session ends.
      {:else if !review.online}Reconnect to load changes.
      {:else if review.busy}Loading changes…
      {:else if review.summary.errors.length}Changes unavailable. Refresh to retry.
      {:else if review.committed && review.summary.latest?.baseline && 'missing' in review.summary.latest.baseline}No comparison baseline available.
      {:else if review.summary.stale}Changes may be out of date. Refresh to check again.
      {:else if review.scope === 'session'}No matching changes in files with recorded session edits.
        <button class="btn" onclick={() => review.change('worktree', review.worktree, review.committed)}>Review entire worktree</button>
      {:else if review.committed}No changed files since the baseline.
      {:else}No uncommitted changes.{/if}
    </div>
  {/if}
</div>

<style>
  .changes { container-type: inline-size; flex: 1 1 0; min-width: 0; min-height: 0; display: flex; flex-direction: column; overflow: auto; }
  .changes:focus-visible { outline-offset: -3px; }
  .changes:focus-visible, .changes :global(:focus-visible) { outline-color: var(--accent-text); }
  .panes { display: grid; flex: 1; min-height: 10rem; grid-template-columns: clamp(15rem,31%,23rem) minmax(0,1fr); grid-template-rows: minmax(0,1fr); }
  nav, .viewer { min-width: 0; min-height: 0; display: flex; flex-direction: column; }
  nav { border-right: 1px solid var(--border); }
  label { padding: 8px; }
  input { min-width: 0; width: 100%; min-height: 44px; }
  .files { flex: 1; overflow: auto; overscroll-behavior: contain; }
  h3 { margin: 0; background: var(--surface-2); font-size: .78rem; color: var(--text-2); padding: 7px 12px; }
  .file { width: 100%; display: grid; gap: 7px; text-align: left; color: var(--text); background: transparent; border: 0; border-bottom: 1px solid var(--border); padding: 12px; }
  .file:hover { background: var(--surface-2); }
  .file[aria-current='true'] { background: var(--accent-soft); box-shadow: inset 3px 0 var(--accent-text); }
  .file:focus-visible { outline-offset: -3px; }
  .file code { white-space: pre-wrap; overflow-wrap: anywhere; font-size: .83rem; }
  [data-back] { display: none; }
  .empty { display: grid; justify-items: center; gap: 10px; text-align: center; padding: 24px 12px; color: var(--text-2); font-size: .9rem; }
  @container (max-width: 610px) {
    .panes { grid-template-columns: minmax(0,1fr); }
    nav { border: none; }
    .panes:not(.detail) .viewer, .detail nav { display: none; }
    [data-back] { display: inline-flex; align-self: flex-start; min-height: 44px; }
  }
</style>
