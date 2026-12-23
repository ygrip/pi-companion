<script lang="ts">
  import Icon from '../Icon.svelte';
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
              <summary><span class="mark" aria-hidden="true"></span>Agent activity · {group.rows.length} {#if group.rows.length === 1}event{:else}events{/if}<Icon name="chevron" size={12} /></summary>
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
  .history { --code-bg: var(--surface); flex: 1; min-height: 0; position: relative; display: flex; flex-direction: column; }
  .feed { flex: 1; }
  .stream { width: min(100%, 50rem); margin: auto; padding: 8px clamp(14px,4cqw,30px) 16px; overflow-wrap: anywhere; line-height: 1.6; }
  .welcome { display: grid; gap: 6px; text-align: center; justify-items: center; padding: 6cqh 12px; color: var(--text-2); }
  .welcome strong { color: var(--text); }
  ol { padding: 0; margin: 0; list-style: none; }
  .line { padding: 4px 0; display: flow-root; }
  .line.assistant { padding-block: 10px; }
  .speaker { color: var(--text-2); font-size: .78rem; font-weight: 700; margin-bottom: 4px; }
  .assistant .speaker { color: var(--accent-text); }
  .speaker span { font-weight: 500; }
  .line.user { width: fit-content; min-width: min(9rem,88%); max-width: 88%; margin: 14px 0 14px auto; padding: 8px 14px 10px; border-radius: var(--radius-lg) var(--radius-lg) 4px var(--radius-lg); background: var(--accent-soft); box-shadow: var(--clay-soft); }
  .user-message, .note { white-space: pre-wrap; }
  .note, .thought-body, .tool { font-size: .86rem; color: var(--text-2); }
  .error, .error .note { color: var(--danger); }
  time { float: right; font-size: .68rem; color: var(--text-3); font-variant-numeric: tabular-nums; margin-left: 8px; }
  .thinking time { margin-top: 13px; }
  details summary { width: 100%; min-height: 44px; padding: 10px 0; font-size: .83rem; cursor: pointer; color: var(--text-2); }
  /* A flat disclosure row, in line with the tool rows around it. */
  .routine summary { display: flex; align-items: center; gap: 8px; }
  .routine summary::-webkit-details-marker { display: none; }
  .routine details[open] > summary :global(svg) { transform: rotate(90deg); }
  .routine ol { padding-left: 15px; }
  .mark { width: 7px; height: 7px; flex: none; border-radius: 50%; background: var(--text-3); }
  summary:hover, .shimmer, .user-message code { color: var(--accent-text); }
  .shimmer { animation: shimmer 1.6s ease-in-out infinite alternate; }
  @keyframes shimmer { to { color: var(--text); } }
  .working { display: flex; align-items: center; gap: 8px; margin-top: 8px; font-size: .8rem; color: var(--text-2); }
  .working::before { content: ''; width: 6px; height: 6px; border-radius: 50%; background: var(--accent); animation: breathe 1.4s ease-in-out infinite alternate; }
  @keyframes breathe { to { opacity: .3; } }
  @media (prefers-reduced-motion: reduce) { .shimmer, .working::before { animation: none; } }
  .jump { position: absolute; bottom: 6px; inset-inline: 0; margin: auto; width: fit-content; box-shadow: var(--clay-raised); border-radius: 999px; }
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
  .md :global(pre) { background: var(--code-bg); border-radius: var(--radius); padding: 12px; white-space: pre; }
  .md :global(:is(th,td)) { padding: 6px 10px; border: 1px solid var(--border-strong); min-width: 6em; }
  .md :global(:is(img,svg,video)) { max-width: 100%; height: auto; }
</style>
