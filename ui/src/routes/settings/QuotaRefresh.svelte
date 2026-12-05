<script lang="ts">
  import { onDestroy } from 'svelte';
  import { companion } from '#lib/companion.svelte.ts';

  const eligible = $derived(companion.sessions.filter(session =>
    session.remoteEnabled && session.status !== 'stopped' && !session.readOnly && !session.automationId));
  let selected = $state('');
  const sessionId = $derived(eligible.some(session => session.id === selected) ? selected : (eligible[0]?.id ?? ''));
  const canRefresh = $derived(companion.connection === 'online' && sessionId !== '');
  let pending = $state<{ sessionId: string; requestId: string }>();
  let message = $state('');
  let cooldown = $state<{ sessionId: string; until: number }>();
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let cooldownTimer: ReturnType<typeof setTimeout> | undefined;

  function clearRequest() {
    clearTimeout(deadline);
    pending = undefined;
  }

  onDestroy(() => {
    clearTimeout(deadline);
    clearTimeout(cooldownTimer);
  });

  $effect(() => {
    if (!pending) return;
    if (!canRefresh || !eligible.some(session => session.id === pending?.sessionId)) {
      clearRequest();
      message = 'The shared Pi session disconnected. Saved quota snapshots are unchanged.';
      return;
    }
    const result = companion.quotaRefreshResult(pending.sessionId, pending.requestId);
    if (!result) return;
    const requestedSession = pending.sessionId;
    clearRequest();
    switch (result.status) {
      case 'updated':
        message = 'Provider quota refreshed.';
        break;
      case 'cooldown': {
        const until = Date.parse(result.retryAt ?? '');
        if (Number.isFinite(until) && until > Date.now()) {
          cooldown = { sessionId: requestedSession, until };
          clearTimeout(cooldownTimer);
          cooldownTimer = setTimeout(() => { cooldown = undefined; }, Math.min(until - Date.now(), 30 * 60_000));
          message = 'Checked recently or waiting to retry. Try again after ' + new Date(until).toLocaleTimeString() + '.';
        } else message = 'Checked recently. Wait a moment before trying again.';
        break;
      }
      case 'unavailable':
        message = 'No supported OAuth provider quota was reported. Check the login in your shared Pi session.';
        break;
      case 'failed':
        message = 'Could not refresh provider quota. Saved snapshots are unchanged; try again later.';
        break;
    }
  });

  function refreshQuota() {
    if (!canRefresh || pending || cooldown?.sessionId === sessionId) return;
    const requestId = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
    if (!companion.send(sessionId, { type: 'quota_refresh', requestId })) {
      message = 'Could not reach the shared Pi session. Saved snapshots are unchanged.';
      return;
    }
    pending = { sessionId, requestId };
    message = 'Checking provider quota in Pi…';
    deadline = setTimeout(() => {
      clearRequest();
      message = 'The shared Pi session did not confirm a refresh. Check your connection and try again.';
    }, 12_000);
  }
</script>

<div class="quota-refresh">
  <div class="quota-actions">
    {#if eligible.length > 1}
      <label>
        Shared Pi session
        <select class="input" value={sessionId} onchange={(event) => { selected = event.currentTarget.value; message = ''; }} disabled={!!pending}>
          {#each eligible as session (session.id)}
            <option value={session.id}>{session.name || session.shortTitle || 'Pi session'}</option>
          {/each}
        </select>
      </label>
    {/if}
    <button type="button" class="btn" onclick={refreshQuota}
      disabled={!canRefresh || !!pending || cooldown?.sessionId === sessionId}>
      {pending ? 'Refreshing provider quota…' : 'Refresh provider quota'}
    </button>
  </div>
  {#if !canRefresh}<p class="subtle">Refresh requires an online shared Pi session. It checks account limits without sending a model prompt.</p>{/if}
  <p class="subtle" role="status">{message}</p>
</div>

<style>
  .quota-refresh { display: grid; gap: .45rem; }
  .quota-refresh p { margin: 0; }
  .quota-refresh p:empty { display: none; }
  .quota-actions { display: flex; align-items: end; gap: .65rem; flex-wrap: wrap; }
  .quota-actions label { display: grid; gap: .25rem; min-width: 0; }
  .quota-actions select { max-width: 100%; }
</style>
