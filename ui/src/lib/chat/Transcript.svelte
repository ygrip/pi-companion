<script lang="ts">
  import Icon from '../Icon.svelte';
  import LocalLinks from '../LocalLinks.svelte';
  import { localLinks } from '../local-links.ts';
  import { previewLinks } from '../artifact-links.ts';
  import { prettify, renderMarkdown } from '../markdown.ts';
  import { groupActivity, type ActivityRow } from '../session-activity.ts';
  import { slashToken } from '../slash-commands.ts';
  import { toasts } from '../toast.svelte.ts';
  import { thoughtLabel } from './conversation.ts';
  import type { Workspace } from './workspace.svelte.ts';
  import { keyboardBlocks, type TranscriptScroll } from './viewport.svelte.ts';
  import type { PreviewTarget } from '../artifact-preview.ts';
  import Tool from './Tool.svelte';

  let { chat, scroll }: { chat: Workspace; scroll: TranscriptScroll } = $props();
  const groups = $derived(groupActivity(chat.feed));
  const links = $derived(localLinks(chat.feed));
  const track = (node: HTMLElement) => scroll.track(node);
</script>

{#snippet event(row: ActivityRow)}
  {@const entry = row.entry}
  {@const live = row.index === chat.feed.length - 1 && chat.active}
  <li class="line {entry.kind}" data-event={entry.id}>
    <time datetime={new Date(entry.at).toISOString()} title={new Date(entry.at).toLocaleString()}>{new Date(entry.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time>
    {#if entry.kind === 'tool'}
      <Tool {row} oninspect={detail => chat.fileChange = detail}>
        {#each row.children as child (child.entry.id)}{@render event(child)}{/each}
      </Tool>
    {:else if entry.kind === 'thinking'}
      <details>
        <summary>{#if live}<span class="thought-label shimmer">Thinking…</span>{:else}{thoughtLabel(entry, chat.feed[row.index + 1])}{/if}</summary>
        <div class="md thought-body" use:keyboardBlocks={entry.body} use:prettify={{ text: entry.body, final: !live }}>{@html renderMarkdown(entry.body)}</div>
      </details>
    {:else if entry.kind === 'assistant'}
      <div class="speaker">Pi</div>
      <div class="md" use:keyboardBlocks={entry.body} use:prettify={{ text: entry.body, final: !live }}>{@html renderMarkdown(entry.body)}</div>
    {:else if entry.kind === 'user'}
      <div class="speaker">You{#if entry.title !== 'You'} <span>{entry.title.replace('You · ', '')}</span>{/if}</div>
      {@const command = slashToken(entry.body)}
      <div class="user-message">{#if command}<code>{command.token}</code>{command.rest}{:else}{entry.body}{/if}</div>
    {:else}
      <div class="note"><strong>{entry.title}</strong>{#if entry.body} · {entry.body}{/if}</div>
    {/if}
  </li>
{/snippet}

<div class="history">
  <LocalLinks {links} onopen={url => chat.preview = { kind: 'bridge-endpoint', sessionId: chat.id, url }} />
  <!-- svelte-ignore a11y_no_noninteractive_tabindex (keyboard scrolling) -->
  <div class="feed scroll" role="region" aria-label="Session activity" tabindex="0" use:track onscroll={scroll.scroll}
    use:previewLinks={{ sessionId: chat.id, files: chat.files, loadFiles: chat.previewFiles, onpreview: (target: PreviewTarget) => chat.preview = target, onerror: (message: string) => toasts.show(message, 'error', 7000) }}>
    <div class="stream">
      {#if chat.loading}<p role="status">Loading conversation…</p>
      {:else if chat.historyError}
        <div class="error" role="alert">History may be incomplete. {chat.historyError} <button class="btn" onclick={() => chat.load()}>Retry</button></div>
      {:else if !groups.length}
        <div class="welcome"><Icon name="chat" /><strong>No activity yet</strong>{#if !chat.ended}<span>Replies, tool calls and questions will appear here.</span>{/if}</div>
      {/if}
      <ol aria-live="polite" aria-relevant="additions">
        {#each groups as group (group.id)}
          {#if group.routine}
            <li class="routine" data-event={group.id}><details>
              <summary>Agent activity · {group.rows.length} {#if group.rows.length === 1}event{:else}events{/if}</summary>
              <ol>{#each group.rows as row (row.entry.id)}{@render event(row)}{/each}</ol>
            </details></li>
          {:else}{@render event(group.rows[0])}{/if}
        {/each}
      </ol>
      {#if chat.active}<p role="status" class="working">Pi is working…</p>{/if}
    </div>
  </div>
  {#if !scroll.following}<button class="btn jump" onclick={scroll.latest}>Jump to latest<Icon name="chevron" size={14} /></button>{/if}
</div>

<style>
  .history { flex: 1; min-height: 0; position: relative; display: flex; flex-direction: column; }
  .feed { flex: 1; }
  .stream { width: min(100%, 50rem); margin: auto; padding: 10px clamp(12px,4cqw,30px) 18px; overflow-wrap: anywhere; line-height: 1.6; }
  .welcome { display: grid; gap: 6px; text-align: center; justify-items: center; padding: 6cqh 12px; color: var(--text-2); }
  .welcome strong { color: var(--text); }
  ol { padding: 0; margin: 0; list-style: none; }
  .line { padding: 6px 0; display: flow-root; }
  .speaker { color: var(--accent-text); font-size: .85rem; font-weight: 700; margin-bottom: 6px; }
  .speaker span { color: var(--text-2); font-weight: 500; }
  .line.user { margin: 12px 0 12px clamp(4px,5cqw,44px); padding: 12px 14px; border-left: 4px solid var(--accent); border-radius: 12px; background: var(--surface-2); box-shadow: var(--clay-soft); }
  .user-message, .note { white-space: pre-wrap; }
  .note, .thought-body, .tool { font-size: .9rem; color: var(--text-2); }
  .error, .error .note { color: var(--danger); }
  time { float: right; font-size: .75rem; color: var(--text-2); font-variant-numeric: tabular-nums; margin-left: 8px; }
  .thinking time { margin-top: 12px; }
  .routine { border-block: 1px solid var(--border); margin-block: 6px; }
  details summary { width: 100%; min-height: 44px; padding: 10px 0; font-size: .87rem; cursor: pointer; color: var(--text-2); }
  summary:hover, .working, .shimmer, .user-message code { color: var(--accent-text); }
  .shimmer { animation: shimmer 1.6s ease-in-out infinite alternate; }
  @keyframes shimmer { to { color: var(--text); } }
  @media (prefers-reduced-motion: reduce) { .shimmer { animation: none; } }
  .jump { position: absolute; bottom: 6px; inset-inline: 0; margin: auto; width: fit-content; box-shadow: var(--shadow); border-radius: 24px; }
  .md { max-width: 100%; clear: both; }
  .md :global(> :first-child) { margin-top: 0; }
  .md :global(> :last-child) { margin-bottom: 0; }
  .md :global(:is(h1,h2,h3,h4)) { font-size: 1.1em; line-height: 1.35; margin: 1em 0 .4em; }
  .md :global(:is(p,ul,ol,pre,figure,blockquote,table)) { margin: .7em 0; }
  .md :global(:is(ul,ol)) { padding-left: 1.4em; }
  .md :global(blockquote) { border-left: 3px solid var(--border-strong); padding-left: 12px; color: var(--text-2); }
  .md :global(code) { font-size: .9em; background: var(--code-bg); }
  .md :global(:is(a,code.bridge-ref)) { color: var(--accent-text); text-decoration: underline; cursor: pointer; }
  .md :global(:is(pre,table,figure)) { display: block; overflow: auto; max-width: 100%; }
  .md :global(pre) { background: var(--code-bg); border-radius: 12px; padding: 12px; white-space: pre; }
  .md :global(:is(th,td)) { padding: 6px 10px; border: 1px solid var(--border-strong); min-width: 6em; }
  .md :global(:is(img,svg,video)) { max-width: 100%; height: auto; }
  @container (height < 280px) { .history :global(.local-links) { max-height: 44px; overflow: auto; } }
</style>
