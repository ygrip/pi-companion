<script lang="ts">
  import Icon from '../Icon.svelte';
  import PendingMessages from '../PendingMessages.svelte';
  import { companion } from '../companion.svelte.ts';
  import type { Workspace } from './workspace.svelte.ts';
  import { autosize } from './viewport.svelte.ts';
  import AttachmentRail from './AttachmentRail.svelte';
  import SlashPicker from './SlashPicker.svelte';

  let { chat }: { chat: Workspace } = $props();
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
        placeholder={chat.action.placeholder}></textarea>
      <button class="btn btn-primary send" title={chat.action.label} aria-label={chat.action.label} disabled={chat.disabled}>
        <Icon name="send" size={18} />
        <span>{#if chat.submitting}Sending…{:else if chat.mode === 'plan'}Plan{:else if chat.active && chat.steer}Steer{:else if chat.active}Queue{:else}Send{/if}</span>
      </button>
    </div>
    <div class="bar">
      <div class="segmented" role="group" aria-label="Message mode">
        <button type="button" aria-pressed={chat.mode === 'auto'} title="Send a normal prompt; does not change Pi permissions" onclick={() => chat.mode = 'auto'}>Auto</button>
        <button type="button" aria-pressed={chat.mode === 'plan'} title="Run /plan; leave the message empty to use the current conversation" onclick={() => chat.mode = 'plan'}>Plan</button>
      </div>
      {#if chat.active && chat.mode === 'auto'}
        <button type="button" class="delivery" aria-pressed={chat.steer} aria-label="Steer current turn instead of queueing a follow-up" title="Toggle between queueing a follow-up and steering the current turn" onclick={() => chat.steer = !chat.steer}>
          {#if chat.steer}Steer{:else}Queue{/if}<Icon name="chevron" size={12} />
        </button>
      {/if}
      <div class="tools">
        {#if chat.chosen && !chat.matches.length}<code title={chat.chosen.description}>/{chat.chosen.name}</code>{/if}
        <button type="button" class="btn btn-ghost btn-icon" title="Browse Pi commands" aria-label="Browse Pi slash commands" disabled={!chat.canBrowse} onclick={() => chat.browse()}>/</button>
        <button type="button" class="btn btn-ghost btn-icon" aria-label="Attach files" title="Attach files" disabled={chat.reconnecting || chat.uploads.busy || chat.uploads.blocked} onclick={() => chat.uploads.picker?.click()}><Icon name="attach" size={20} /></button>
      </div>
    </div>
  </form>
{/if}

<style>
  form { flex: none; width: min(calc(100% - 16px), 50rem); margin: 4px auto 8px; padding: 6px; border: 1px solid var(--border-strong); border-radius: 18px; background: var(--surface-2); box-shadow: var(--clay-soft); }
  form:focus-within { border-color: var(--accent-text); }
  p { margin: 0; padding: 4px 8px; font-size: .82rem; color: var(--text-2); overflow-wrap: anywhere; }
  .ended { text-align: center; padding: 12px; }
  .ended-pending { flex: none; width: min(calc(100% - 16px), 50rem); margin: 4px auto 0; max-height: min(24cqh, 178px); }
  .ended-pending :global(.pending) { max-height: none; margin: 0; }
  .extras { max-height: min(24cqh, 178px); }
  .extras :global(.pending) { max-height: none; }
  .editor, .bar, .tools, .delivery { display: flex; align-items: center; gap: 4px; min-width: 0; }
  .editor { position: relative; align-items: flex-end; }
  textarea { flex: 1; min-width: 0; resize: none; min-height: 44px; max-height: clamp(44px,21cqh,180px); border: 0; border-radius: 12px; background: transparent; color: var(--text); padding: 10px; font: 1rem/1.45 var(--font); }
  textarea::placeholder { color: var(--text-2); }
  .bar { margin-top: 4px; }
  .tools { margin-left: auto; min-width: 92px; justify-content: flex-end; }
  .tools .btn { flex: none; width: 44px; font-size: 1.2rem; }
  code { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; color: var(--accent-text); font-size: .78rem; }
  .delivery, .segmented button { font-size: .82rem; padding: 0 8px; }
  .delivery { background: var(--surface); border-radius: 12px; border: 1px solid var(--border); color: var(--text); justify-content: center; }
  .delivery[aria-pressed=true] { background: var(--accent-soft); color: var(--accent-text); border-color: var(--accent-line); }
  @container (width < 410px) {
    form { width: calc(100% - 8px); margin: 2px auto 4px; padding: 4px; }
    .ended-pending { width: calc(100% - 8px); }
    .send { padding: 0; width: 44px; }
    .send span, code { display: none; }
    .segmented { padding: 2px; gap: 0; }
    .delivery, .segmented button { padding: 0 4px; }
    .tools, .bar { gap: 1px; }
    .tools { min-width: 89px; }
  }
  @container (width < 275px) { .bar { overflow-x: auto; } }
  @container (height < 300px) {
    form { margin-block: 0; padding: 2px; }
    .bar { margin-top: 0; }
    .extras, .ended-pending { max-height: 44px; }
    textarea { max-height: 44px; }
  }
  @container (height < 190px) {
    form { display: flex; flex-direction: column; max-height: 100cqh; overflow: auto; }
    .editor { flex: none; position: sticky; top: 0; background: var(--surface-2); z-index: 1; }
    .extras { order: 1; flex: none; }
    .bar { order: 2; flex: none; }
    .editor :global(#slash-suggestions) { inset: 100% 0 auto; }
  }
</style>
