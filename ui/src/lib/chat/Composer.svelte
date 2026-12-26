<script lang="ts">
  import Icon from '../Icon.svelte';
  import PendingMessages from '../PendingMessages.svelte';
  import { companion } from '../companion.svelte.ts';
  import type { Workspace } from './workspace.svelte.ts';
  import { autosize } from './viewport.svelte.ts';
  import AttachmentRail from './AttachmentRail.svelte';
  import SlashPicker from './SlashPicker.svelte';

  let { chat }: { chat: Workspace } = $props();
  const nextMode = $derived.by(() => {
    if (chat.mode === 'plan') return 'auto';
    return 'plan';
  });
  const steerHint = $derived.by(() => {
    if (chat.steer) return 'On: Pi reads your message during this turn';
    return 'Off: Pi reads your message when this turn ends';
  });
  const placeholder = $derived.by(() => {
    if (chat.session?.compacting) return 'Compacting the session…';
    if (chat.reconnecting) return 'Reconnecting to Pi…';
    return chat.action.placeholder;
  });
</script>

{#if chat.ended}
  {#if chat.pending.length}
    <div class="ended-pending scroll">
      <PendingMessages items={chat.pending} ondismiss={item => companion.dismissMessage(item.id)} />
    </div>
  {/if}
  <p class="ended">Session ended. History is read-only.</p>
{:else if !chat.readOnly}
  <form class="composer" onsubmit={event => { event.preventDefault(); void chat.submit(); }}>
    {#if chat.pending.length || chat.uploads.items.length}
      <div class="extras scroll">
        <PendingMessages items={chat.pending} onedit={item => chat.edit(item)} ondismiss={item => companion.dismissMessage(item.id)} />
        {#if chat.uploads.items.length}<AttachmentRail uploads={chat.uploads} />{/if}
        {#if chat.uploads.busy}<p role="status">Wait for uploads before sending.</p>
        {:else if chat.uploads.invalid}<p role="status">Remove invalid attachments before sending.</p>{/if}
      </div>
    {/if}
    <div class="editor">
      {#if chat.matches.length}<SlashPicker {chat} />{/if}
      <label class="sr-only" for="prompt">{#if chat.mode === 'plan'}Plan request for Pi{:else}Message Pi{/if}</label>
      <textarea id="prompt" rows="1" bind:this={chat.input} bind:value={chat.prompt} use:autosize={chat.prompt}
        oninput={() => chat.resetSlash()} onkeydown={event => chat.key(event)}
        aria-controls={chat.suggestions} aria-activedescendant={chat.option}
        title="Enter sends on desktop; Shift+Enter adds a line. On touch keyboards, Enter adds a line."
        placeholder={placeholder}></textarea>
    </div>
    <div class="bar">
      <button type="button" class="btn btn-ghost btn-icon" aria-label="Attach files" title="Attach files" disabled={chat.reconnecting || chat.uploads.busy || chat.uploads.blocked} onclick={() => chat.uploads.picker?.click()}><Icon name="attach" size={20} /></button>
      <button type="button" class="btn btn-ghost btn-icon slash" title="Browse Pi commands" aria-label="Browse Pi slash commands" disabled={!chat.canBrowse} onclick={() => chat.browse()}>/</button>
      <button type="button" class="btn btn-ghost plan" aria-pressed={chat.mode === 'plan'} title="Ask Pi for a plan first; leave the message empty to plan from the conversation" onclick={() => chat.mode = nextMode}><Icon name="plan" size={16} />Plan</button>
      {#if chat.active && chat.mode === 'auto'}
        <button type="button" class="btn btn-ghost plan" aria-pressed={chat.steer} aria-label="Steer the current turn" title={steerHint} onclick={() => chat.steer = !chat.steer}><Icon name="lightning" size={16} />Steer</button>
      {/if}
      <span class="command">
        {#if chat.chosen && !chat.matches.length}<code title={chat.chosen.description}>/{chat.chosen.name}</code>{/if}
      </span>
      {#if chat.active}
        <button type="button" class="btn btn-icon stop" aria-label="Stop Pi" aria-busy={chat.stopping} title="Stop the current turn" onclick={() => chat.stop()}><Icon name="stop" size={18} /></button>
      {/if}
      <button class="btn btn-primary btn-icon send" title={chat.action.label} aria-label={chat.action.label} aria-busy={chat.submitting} disabled={chat.disabled}>
        <Icon name="send" size={18} />
      </button>
    </div>
    {#if chat.submitting}<span class="sr-only" role="status">Sending…</span>{/if}
  </form>
{/if}

<style>
  form { flex: none; width: min(calc(100% - 16px), 50rem); margin: 4px auto 10px; padding: 6px 8px 8px; border: 1px solid var(--border); border-radius: var(--clay-radius); background: var(--clay-surface); box-shadow: var(--clay-raised); }
  form:focus-within { border-color: var(--accent-text); }
  /* The surface carries the text field's focus ring, so there is no second ring inside it. */
  .composer:has(textarea:focus) { box-shadow: 0 0 0 2px var(--accent-text), var(--clay-raised); }
  .composer textarea:focus-visible { outline-color: transparent; }
  p { margin: 0; padding: 4px 8px; font-size: .82rem; color: var(--text-2); overflow-wrap: anywhere; }
  .ended { text-align: center; padding: 12px; }
  .ended-pending { --pending-surface: var(--surface); flex: none; width: min(calc(100% - 16px), 50rem); margin: 4px auto 0; max-height: min(24cqh, 178px); }
  .ended-pending :global(.pending) { max-height: none; margin: 0; }
  .extras { max-height: min(24cqh, 178px); }
  .extras :global(.pending) { max-height: none; }
  .editor, .bar { display: flex; align-items: center; gap: 4px; min-width: 0; }
  .editor { position: relative; }
  textarea { flex: 1; min-width: 0; resize: none; min-height: 44px; max-height: clamp(44px,21cqh,180px); border: 0; background: transparent; color: var(--text); padding: 10px; font: 16px/1.45 var(--font); }
  textarea::placeholder { color: var(--text-2); }
  .bar > .btn { flex: none; }
  .slash { font-size: 1.2rem; }
  .stop { border-radius: 50%; border-color: transparent; background: var(--danger-soft); color: var(--danger); }
  .stop:hover { border-color: var(--danger); background: var(--danger-soft); }
  .plan { padding-inline: 12px; border-radius: 999px; font-size: .85rem; }
  .plan[aria-pressed=true] { background: var(--accent-soft); color: var(--accent-text); box-shadow: var(--clay-pressed); }
  .command { flex: 1; min-width: 0; }
  code { display: block; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; color: var(--accent-text); font-size: .78rem; }
  .send { border-radius: 50%; }
  @container (width < 410px) {
    form { width: calc(100% - 20px); margin: 4px auto 10px; padding: 4px 6px 6px; }
    .ended-pending { width: calc(100% - 20px); }
    code { display: none; }
    .bar { gap: 1px; }
    .plan { padding-inline: 8px; gap: 4px; }
  }
  @container (width < 372px) {
    .plan :global(.icon) { display: none; }
  }
  @container (width < 340px) {
    form { width: calc(100% - 8px); padding-inline: 4px; }
    .ended-pending { width: calc(100% - 8px); }
  }
  @container (width < 275px) {
    .bar { overflow-x: auto; }
    .send { position: sticky; right: 0; }
  }
  @container (height < 300px) {
    form { margin-block: 2px; padding: 2px; }
    .extras, .ended-pending { max-height: 44px; }
    textarea { max-height: 44px; }
  }
  @container (height < 190px) {
    form { display: flex; flex-direction: column; max-height: 100cqh; overflow: auto; }
    .editor { flex: none; position: sticky; top: 0; background: var(--clay-surface); z-index: 1; }
    .bar { order: 1; flex: none; }
    .extras { order: 2; flex: none; }
    .editor :global(#slash-suggestions) { inset: 100% 0 auto; }
  }
</style>
