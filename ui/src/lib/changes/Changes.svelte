<script lang="ts">
  import { onMount } from 'svelte';
  import ReviewHeader from './ReviewHeader.svelte';
  import FileBadges from './FileBadges.svelte';
  import Patch from './Patch.svelte';
  import { Review } from './review.svelte.ts';
  import Icon from '../Icon.svelte';
  import { changeKind, splitPath, statusTitles, tabIndex } from './review.ts';

  let { id, ended, readOnly, reconnecting }: { id: string; ended: boolean; readOnly: boolean; reconnecting: boolean } = $props();
  const review = new Review(() => id, () => !ended && !readOnly && !reconnecting);
  let root: HTMLDivElement;
  onMount(() => root.focus());
</script>

<div class="changes" class:reading={review.detail && Boolean(review.current)} role="region" aria-label="Worktree review" tabindex="-1" bind:this={root}>
  <ReviewHeader {review} {ended} />
  {#if review.summary.rows.length}
    <div class="panes" class:detail={review.detail && Boolean(review.current)}>
      <nav aria-label="Changed file navigation">
        <label>
          <span class="sr-only">Filter changed files</span>
          <input class="input" type="search" placeholder="Find a file…" bind:value={review.query} />
        </label>
        <div class="files">
          {#each review.rows as file, index (file.id)}
            {@const kind = changeKind(file)}
            {@const path = splitPath(file.path)}
            {#if review.rows[index - 1]?.status !== file.status}
              <h3>{statusTitles[file.status]} <span>{review.rows.filter(row => row.status === file.status).length}</span></h3>
            {/if}
            <button class="file" data-file aria-current={review.current?.id === file.id} tabindex={tabIndex(review.current, file)} title={file.path}
              onclick={() => review.open(file, root)} onkeydown={event => review.navigate(event, file, root)}>
              <span class="mark {kind.tone}" title={kind.label} aria-hidden="true">{kind.mark}</span>
              <span class="where"><span class="sr-only">{kind.label}: {file.path}</span>
                <strong aria-hidden="true">{path.name}</strong>
                {#if path.directory}<small aria-hidden="true"><bdi>{path.directory}</bdi></small>{/if}
              </span>
              <FileBadges {file} />
            </button>
          {:else}
            <div class="empty"><p>No matching files.</p><button class="btn" onclick={() => review.query = ''}>Clear filter</button></div>
          {/each}
        </div>
      </nav>
      {#if review.current}
        <div class="viewer">
          <div class="walk">
            <button data-back class="btn btn-ghost" aria-label="Back to files" onclick={() => review.back(root)}><Icon name="back" size={16} />Files</button>
            <span>{review.position + 1} of {review.rows.length}</span>
            <button class="btn btn-ghost btn-icon previous" aria-label="Previous file" disabled={review.position <= 0} onclick={() => review.step(-1)}><Icon name="chevron" size={16} /></button>
            <button class="btn btn-ghost btn-icon" aria-label="Next file" disabled={review.position >= review.rows.length - 1} onclick={() => review.step(1)}><Icon name="chevron" size={16} /></button>
          </div>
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
      {:else if review.committed && review.summary.latest?.baseline && 'missing' in review.summary.latest.baseline}There is no base branch to compare with.
      {:else if review.summary.stale}Changes may be out of date. Refresh to check again.
      {:else if review.scope === 'session'}No uncommitted changes in files Pi edited.
        <button class="btn" onclick={() => review.show('all')}>Show all changes</button>
      {:else if review.committed}No commits ahead of the base branch.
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
  label { padding: 0 14px 8px; }
  input { min-width: 0; width: 100%; min-height: 44px; border-color: transparent; border-radius: var(--clay-radius-sm); }
  .files { flex: 1; overflow: auto; overscroll-behavior: contain; padding: 0 14px 14px; }
  h3 { display: flex; gap: 6px; margin: 0; padding: 12px 4px 6px; font-size: .78rem; font-weight: 650; color: var(--text-2); }
  h3 span { color: var(--text-3); font-weight: 500; }
  .file { width: 100%; min-height: 56px; display: grid; grid-template-columns: auto minmax(0,1fr) auto; align-items: center; gap: 12px; margin-bottom: 6px; padding: 8px 12px; border: 1px solid var(--border); border-radius: var(--clay-radius-sm); background: var(--clay-surface); box-shadow: var(--clay-soft); color: var(--text); text-align: left; }
  .file:hover { background: var(--surface-2); }
  .file:focus-visible { outline-offset: -3px; }
  .mark { display: grid; place-items: center; width: 28px; height: 28px; border-radius: 9px; background: var(--accent-soft); color: var(--accent-text); font: 700 .75rem/1 var(--mono); }
  .mark.add { background: var(--ok-soft); color: var(--ok); }
  .mark.del { background: var(--danger-soft); color: var(--danger); }
  .mark.move { background: var(--surface-3); color: var(--text-2); }
  .where { display: grid; min-width: 0; line-height: 1.35; }
  .where strong, .where small { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .where strong { font-size: .88rem; font-weight: 600; }
  /* Long folders lose their beginning: the end says where the file is. */
  .where small { direction: rtl; text-align: left; font-size: .74rem; color: var(--text-3); }
  .walk { flex: none; display: flex; align-items: center; padding: 0 6px; font-size: .78rem; color: var(--text-2); font-variant-numeric: tabular-nums; }
  .walk span { margin-left: auto; padding-inline: 8px; }
  .previous { transform: rotate(180deg); }
  [data-back] { display: none; }
  @container (min-width: 611px) {
    .file[aria-current='true'] { border-color: var(--accent-line); background: var(--accent-soft); box-shadow: var(--clay-pressed); }
  }
  .empty { display: grid; justify-items: center; gap: 10px; text-align: center; padding: 24px 12px; color: var(--text-2); font-size: .9rem; }
  @container (max-width: 610px) {
    .panes { grid-template-columns: minmax(0,1fr); }
    nav { border: none; }
    .panes:not(.detail) .viewer, .detail nav { display: none; }
    /* An open file gets the whole screen; "Files" brings the controls back. */
    .reading > :global(:not(.panes)) { display: none; }
    [data-back] { display: inline-flex; }
  }
</style>
