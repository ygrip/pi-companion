<script lang="ts">
  import Icon from '../Icon.svelte';
  import type { Review } from './review.svelte.ts';

  let { review, ended }: { review: Review; ended: boolean } = $props();
  const latest = $derived(review.summary.latest);
  const baseline = $derived(latest?.baseline);
  const tree = $derived(review.trees.find(item => item.path === review.worktree));
</script>

<header>
  <div class="toolbar">
    <label for="changes-worktree">Worktree</label>
    <select id="changes-worktree" class="input" title={review.worktree} value={review.worktree ?? ''}
      disabled={!review.online || !review.trees.length}
      onchange={event => review.change(review.scope, event.currentTarget.value, review.committed)}>
      {#if !review.trees.length}<option value="">{review.worktree ?? 'Session directory'}</option>{/if}
      {#each review.trees as item (item.path)}
        <option value={item.path} disabled={Boolean(item.error)}>{item.branch} · {item.path}{#if item.error} · Not checked{/if}</option>
      {/each}
    </select>
    <button class="btn btn-ghost btn-icon" aria-label="Refresh changes" title="Refresh changes"
      disabled={!review.online || review.busy} onclick={() => review.refresh()}><Icon name="refresh" size={17} /></button>
  </div>
  <div class="controls">
    <div class="segmented" role="group" aria-label="Change scope">
      <button aria-pressed={review.scope === 'worktree'} disabled={!review.online} onclick={() => review.change('worktree', review.worktree, review.committed)}>Actual Git</button>
      <button aria-pressed={review.scope === 'session'} disabled={!review.online} onclick={() => review.change('session', review.worktree, review.committed)}>Agent history</button>
    </div>
    <div class="segmented" role="group" aria-label="Comparison">
      <button aria-pressed={!review.committed} disabled={!review.online} onclick={() => review.change(review.scope, review.worktree, false)}>All changes</button>
      <button aria-pressed={review.committed} disabled={!review.online} onclick={() => review.change(review.scope, review.worktree, true)}>Committed{#if baseline && 'ahead' in baseline} · {baseline.ahead}{/if}</button>
    </div>
  </div>
  <div class="counts">
    {#each Object.entries(review.summary.counts) as [status, count]}
      <span>{status} <b>{count}</b></span>
    {/each}
    <span role="status" class="freshness">
      {#if ended}Session ended · stale
      {:else if !review.online}Offline · stale
      {:else if review.busy}Refreshing…
      {:else if review.summary.errors.length}Refresh incomplete
      {:else if review.summary.stale || review.dirty}Stale · refresh needed
      {:else if latest}Checked {new Date(latest.at).toLocaleTimeString()}
      {:else}Not checked{/if}
    </span>
  </div>
</header>

<!-- svelte-ignore a11y_no_noninteractive_tabindex (long notices and commit lists scroll independently) -->
<div class="notice" role="region" aria-label="Worktree details and warnings" aria-live="polite" tabindex="0">
  {#if review.worktree}<div class="location">{latest?.branch ?? tree?.branch} · {review.worktree}</div>{/if}
  {#if review.scope === 'session'}<div>Git changes in files with recorded session edits. Other edits may be mixed in.</div>{/if}
  {#each review.summary.errors as error}<div class="error">{error}</div>{/each}
  {#each review.summary.warnings as warning}<div class="warning">{warning}</div>{/each}
  {#each review.trees as item (item.path)}
    {#if item.error}<div class="warning">{item.path} · Not checked: {item.error}</div>{/if}
  {/each}
  {#if baseline && 'missing' in baseline}
    <div>Committed comparison unavailable: {baseline.missing}</div>
  {:else if baseline}
    <details>
      <summary>{baseline.ahead} commits ahead of {baseline.ref}</summary>
      <div>Base <code>{baseline.base}</code></div>
      {#each baseline.commits as commit}<div><code>{commit.oid.slice(0, 8)}</code> {commit.subject}</div>{/each}
    </details>
  {/if}
</div>

<style>
  header, .notice { flex: none; background: var(--surface); border-bottom: 1px solid var(--border); color: var(--text-2); font-size: .78rem; }
  header { position: sticky; top: 0; z-index: 2; padding: 8px 12px; display: grid; gap: 6px 14px; align-items: center; grid-template-columns: minmax(0,1fr); }
  .toolbar, .controls, .counts { display: flex; align-items: center; gap: 8px; min-width: 0; }
  .toolbar select { min-width: 0; flex: 1; width: 0; min-height: 44px; text-overflow: ellipsis; }
  .toolbar button { min-width: 44px; min-height: 44px; }
  .controls { flex-wrap: wrap; }
  .segmented { flex: 1 1 13rem; min-width: 0; }
  .segmented button { flex: 1; min-width: 0; padding: 4px; justify-content: center; min-height: 38px; white-space: normal; color: var(--text-2); font-size: .8rem; }
  .segmented button[aria-pressed='true'] { color: var(--accent-text); }
  .counts { grid-column: 1 / -1; flex-wrap: wrap; gap: 4px 12px; font-variant-numeric: tabular-nums; }
  b { color: var(--text); }
  .freshness { margin-left: auto; }
  .notice { max-height: min(17dvh, 10rem); overflow: auto; line-height: 1.5; background: var(--surface-2); overflow-wrap: anywhere; }
  .notice > * { padding: 3px 12px; }
  .notice:focus-visible { outline-offset: -3px; }
  .location { white-space: pre-wrap; }
  summary { cursor: pointer; }
  .warning { color: var(--accent-text); }
  .error { color: var(--danger); }
  @container (min-width: 850px) { header { grid-template-columns: minmax(0,1fr) minmax(450px,1fr); } }
  @container (max-width: 480px) {
    header { padding: 6px 8px; }
    .controls { gap: 4px; }
    .counts { font-size: .75rem; gap: 4px 9px; }
    .segmented button { min-height: 44px; }
  }
</style>
