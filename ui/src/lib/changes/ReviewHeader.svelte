<script lang="ts">
  import Icon from '../Icon.svelte';
  import { prettyPath } from '../format.ts';
  import type { Review } from './review.svelte.ts';

  let { review, ended }: { review: Review; ended: boolean } = $props();
  const latest = $derived(review.summary.latest);
  const baseline = $derived(latest?.baseline);
  const tree = $derived(review.trees.find(item => item.path === review.worktree));
  const branch = $derived(latest?.branch ?? tree?.branch);
  const views = [
    { id: 'all', label: 'All', title: 'Every uncommitted change in this folder' },
    { id: 'session', label: 'By Pi', title: 'Uncommitted changes in files Pi edited in this session' },
    { id: 'committed', label: 'Committed', title: 'Commits on this branch that are not on its base' }
  ] as const;
</script>

<header>
  <div class="place">
    {#if review.trees.length > 1}
      <select id="changes-worktree" class="input" aria-label="Worktree" title={review.worktree} value={review.worktree ?? ''}
        disabled={!review.online} onchange={event => review.change(review.scope, event.currentTarget.value, review.committed)}>
        {#each review.trees as item (item.path)}
          <option value={item.path} disabled={Boolean(item.error)}>{item.branch} · {prettyPath(item.path)}{#if item.error} · unavailable{/if}</option>
        {/each}
      </select>
    {:else if branch}
      <strong><Icon name="diff" size={15} /><span>{branch}</span></strong>
      <span class="path" title={review.worktree}>{prettyPath(review.worktree ?? '')}</span>
    {:else}<span class="path">Reading Git…</span>{/if}
    <button class="btn btn-ghost btn-icon" class:busy={review.busy} aria-label="Refresh changes" title="Refresh changes"
      disabled={!review.online || review.busy} onclick={() => review.refresh()}><Icon name="refresh" size={17} /></button>
  </div>
  <div class="segmented" role="group" aria-label="Which changes to show">
    {#each views as view (view.id)}
      <button aria-pressed={review.view === view.id} disabled={!review.online} title={view.title} onclick={() => review.show(view.id)}>{view.label}</button>
    {/each}
  </div>
  <div class="summary">
    {#if latest}
      <span><b>{review.totals.files}</b> {#if review.totals.files === 1}file{:else}files{/if}</span>
      {#if review.totals.additions}<b class="add">+{review.totals.additions}</b>{/if}
      {#if review.totals.deletions}<b class="del">−{review.totals.deletions}</b>{/if}
    {/if}
    <span role="status" class="freshness">
      {#if ended}Session ended
      {:else if !review.online}Offline
      {:else if review.busy}Updating…
      {:else if review.summary.errors.length}Not fully loaded
      {:else if review.summary.stale || review.dirty}Out of date
      {:else if latest}Updated {new Date(latest.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}{/if}
    </span>
  </div>
</header>

{#if review.summary.errors.length || review.summary.warnings.length || (review.committed && baseline)}
  <!-- svelte-ignore a11y_no_noninteractive_tabindex (long notices and commit lists scroll independently) -->
  <div class="notice" role="region" aria-label="Notes about these changes" aria-live="polite" tabindex="0">
    {#each review.summary.errors as error}<p class="error">{error}</p>{/each}
    {#each review.summary.warnings as warning}<p>{warning}</p>{/each}
    {#if review.committed && baseline}
      {#if 'missing' in baseline}<p>Cannot compare commits: {baseline.missing}</p>
      {:else}
        <details>
          <summary>{baseline.ahead} {#if baseline.ahead === 1}commit{:else}commits{/if} ahead of {baseline.ref}</summary>
          {#each baseline.commits as commit (commit.oid)}<p><code>{commit.oid.slice(0, 8)}</code> {commit.subject}</p>{/each}
        </details>
      {/if}
    {/if}
  </div>
{/if}

<style>
  header { flex: none; display: grid; grid-template-columns: minmax(0,1fr); gap: 8px; padding: 8px 14px 10px; color: var(--text-2); font-size: .82rem; }
  .place, .summary { display: flex; align-items: center; gap: 10px; min-width: 0; }
  .place strong { display: flex; align-items: center; gap: 6px; flex: 0 1 auto; min-width: 5ch; max-width: 60%; color: var(--text); }
  .place strong span, .path { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .path { flex: 1; min-width: 0; font-size: .76rem; }
  select { flex: 1; width: 0; min-width: 0; min-height: 44px; text-overflow: ellipsis; border-color: transparent; border-radius: var(--clay-radius-sm); }
  .place button { flex: none; min-width: 44px; min-height: 44px; }
  .busy :global(.icon) { animation: spin 1s linear infinite; }
  @keyframes spin { to { transform: rotate(1turn); } }
  @media (prefers-reduced-motion: reduce) { .busy :global(.icon) { animation: none; } }
  .segmented button { flex: 1; min-width: 0; min-height: 38px; padding: 0 6px; justify-content: center; font-size: .82rem; }
  .segmented button[aria-pressed='true'] { color: var(--accent-text); font-weight: 650; }
  .summary { flex-wrap: wrap; gap: 2px 10px; padding-inline: 4px; font-variant-numeric: tabular-nums; }
  b { color: var(--text); }
  b.add { color: var(--ok); }
  b.del { color: var(--danger); }
  .freshness { margin-left: auto; font-size: .76rem; }
  .notice { flex: none; max-height: min(20dvh, 9rem); overflow: auto; margin: 0 14px 10px; padding: 8px 12px; border-radius: var(--clay-radius-sm); background: var(--surface-2); color: var(--text-2); font-size: .78rem; line-height: 1.5; overflow-wrap: anywhere; }
  .notice p + p { margin-top: 4px; }
  .notice:focus-visible { outline-offset: -3px; }
  summary { cursor: pointer; }
  .error { color: var(--danger); }
</style>
