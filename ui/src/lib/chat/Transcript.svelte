<script lang="ts">
  import Icon from '../Icon.svelte';
  import { previewLinks } from '../artifact-links.ts';
  import { prettify, renderMarkdown } from '../markdown.ts';
  import { activityLabel, groupActivity, groupImages, type ActivityRow } from '../session-activity.ts';
  import { slashToken } from '../slash-commands.ts';
  import { toasts } from '../toast.svelte.ts';
  import { thoughtLabel, userTag } from './conversation.ts';
  import type { Workspace } from './workspace.svelte.ts';
  import { keyboardBlocks, type TranscriptScroll } from './viewport.svelte.ts';
  import { filePreviewKind, type PreviewTarget } from '../artifact-preview.ts';
  import { splitAttachments } from '../attachments.ts';
  import ImageStrip from '../ImageStrip.svelte';
  import type { ViewerImage } from '../ImageViewer.svelte';
  import { inlineImages, turnImages } from '../inline-images.ts';
  import SessionImage from '../SessionImage.svelte';
  import Tool from './Tool.svelte';

  let { chat, scroll }: { chat: Workspace; scroll: TranscriptScroll } = $props();
  const groups = $derived(groupActivity(chat.feed, chat.active));
  /** Open a picture together with every other one from the same turn, in reading order. */
  function openImage(image: ViewerImage, source: HTMLElement) {
    const turn: ViewerImage[] = [];
    let index = 0;
    for (const found of turnImages(source)) {
      const { sessionImage: id = '', imageName: name = '' } = found.dataset;
      if (found === source) index = turn.length;
      // A picture can appear both in a tool call and in the reply that explains it.
      const seen = turn.findIndex(item => item.id === id);
      if (seen < 0) turn.push({ id, name });
      else if (found === source) index = seen;
    }
    if (!turn.length) turn.push(image);
    chat.images = { items: turn, index };
  }
  const track = (node: HTMLElement) => scroll.track(node);
</script>

{#snippet stamp(at: number)}
  <time datetime={new Date(at).toISOString()} title={new Date(at).toLocaleString()}>{new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time>
{/snippet}

{#snippet pictures(rows: ActivityRow[])}
  <ImageStrip sessionId={chat.id} images={groupImages(rows)} onopen={openImage} />
{/snippet}

{#snippet event(row: ActivityRow)}
  {@const entry = row.entry}
  {@const live = row.index === chat.feed.length - 1 && chat.active}
  <li class="line {entry.kind}" data-event={entry.id}>
    {#if entry.kind === 'tool'}
      {@render stamp(entry.at)}
      <Tool {row} oninspect={detail => chat.fileChange = detail}>
        {#each row.children as child (child.entry.id)}{@render event(child)}{/each}
      </Tool>
    {:else if entry.kind === 'thinking'}
      <details class="thought">
        <summary><Icon name="brain" size={15} />{#if live}<span class="thought-label shimmer">Thinking…</span>{:else}<span>{thoughtLabel(entry, chat.feed[row.index + 1])}</span>{/if}<Icon name="chevron" size={12} class="turn" /></summary>
        <div class="md thought-body" use:keyboardBlocks={entry.body} use:prettify={{ text: entry.body, final: !live }}>{@html renderMarkdown(entry.body)}</div>
      </details>
    {:else if entry.kind === 'assistant'}
      <div class="speaker">Pi{@render stamp(entry.at)}</div>
      <div class="md" use:keyboardBlocks={entry.body} use:prettify={{ text: entry.body, final: !live }}>{@html renderMarkdown(entry.body)}</div>
    {:else if entry.kind === 'user'}
      {@const tag = userTag(entry.title)}
      <div class="speaker">You{#if tag}<span class="tag">{tag}</span>{/if}{@render stamp(entry.at)}</div>
      {@const sent = splitAttachments(entry.body)}
      {@const command = slashToken(sent.text)}
      {#if sent.text}<div class="user-message">{#if command}<code>{command.token}</code>{command.rest}{:else}{sent.text}{/if}</div>{/if}
      {#if sent.files.length}<ul class="sent" aria-label="Attached files">
        {#each sent.files as item (item.path)}
          {@const file = chat.files.find(shared => shared.path === item.path)}
          <li>
            {#if file && filePreviewKind(file) === 'image'}<SessionImage thumbnail sessionId={chat.id} {file} onopen={source => openImage(file, source)} />
            {:else if file}<button type="button" class="btn" onclick={() => chat.open({ kind: 'file', sessionId: chat.id, file })}><Icon name="file" size={15} />{item.name}</button>
            {:else}<span><Icon name="file" size={15} />{item.name}</span>{/if}
          </li>
        {/each}
      </ul>{/if}
    {:else}
      <div class="note"><strong>{entry.title}</strong>{#if entry.body} · {entry.body}{/if}</div>
    {/if}
  </li>
{/snippet}

<div class="history">
  <!-- svelte-ignore a11y_no_noninteractive_tabindex (keyboard scrolling) -->
  <div class="feed scroll" role="region" aria-label="Session activity" tabindex="0" use:track onscroll={scroll.scroll}
    use:inlineImages={{ sessionId: chat.id, files: chat.files, onopen: openImage }}
    use:previewLinks={{ sessionId: chat.id, files: chat.files, loadFiles: chat.previewFiles, onpreview: (target: PreviewTarget) => chat.open(target), onerror: (message: string) => toasts.show(message, 'error', 7000) }}>
    <div class="stream">
      {#if chat.loading}<p role="status">Loading conversation…</p>
      {:else if chat.historyError}
        <div class="error" role="alert">History may be incomplete. {chat.historyError} <button class="btn" onclick={() => chat.load()}>Retry</button></div>
      {:else if !groups.length}
        <div class="welcome"><Icon name="chat" /><strong>No activity yet</strong>{#if !chat.ended}<span>Replies, tool calls and questions will appear here.</span>{/if}</div>
      {/if}
      <ol aria-live="polite" aria-relevant="additions">
        {#each groups as group (group.id)}
          {#if group.routine && (group.rows.length > 1 || group.rows[0].entry.kind === 'tool')}
            <li class="routine" data-event={group.id}><details>
              <summary><Icon name="activity" size={15} /><span>{activityLabel(group.rows)}</span><Icon name="chevron" size={12} class="turn" /></summary>
              <ol>{#each group.rows as row (row.entry.id)}{@render event(row)}{/each}</ol>
            </details>{@render pictures(group.rows)}</li>
          {:else}
            {@render event(group.rows[0])}
            {#if groupImages(group.rows).length}<li>{@render pictures(group.rows)}</li>{/if}
          {/if}
        {/each}
      </ol>
      {#if chat.active}<p role="status" class="working">{#if chat.stopping}Stopping…{:else}Pi is working…{/if}</p>{/if}
    </div>
  </div>
  {#if !scroll.following}<button class="btn jump" aria-label="Jump to latest" onclick={scroll.latest}>Latest<Icon name="chevron" size={14} /></button>{/if}
</div>

<style>
  .history { --code-bg: var(--surface); flex: 1; min-height: 0; position: relative; display: flex; flex-direction: column; }
  .feed { flex: 1; }
  .stream { width: min(100%, 50rem); margin: auto; padding: 8px clamp(14px,4cqw,30px) 16px; overflow-wrap: anywhere; line-height: 1.6; }
  .welcome { display: grid; gap: 6px; text-align: center; justify-items: center; padding: 6cqh 12px; color: var(--text-2); }
  .welcome strong { color: var(--text); }
  ol { padding: 0; margin: 0; list-style: none; }
  .stream > ol { display: grid; grid-template-columns: minmax(0,1fr); gap: 4px; }
  .line { padding: 4px 0; display: flow-root; min-width: 0; }
  .line.assistant { padding-block: 10px; }
  .speaker { display: flex; align-items: center; gap: 8px; margin-bottom: 4px; color: var(--text-2); font-size: .78rem; font-weight: 700; white-space: nowrap; }
  .speaker time { margin-left: auto; padding-left: 12px; font-weight: 400; }
  .assistant .speaker { color: var(--accent-text); }
  .tag { padding: 1px 8px; border-radius: 999px; background: var(--surface); box-shadow: var(--clay-soft); color: var(--accent-text); font-size: .68rem; font-weight: 650; }
  .line.user { width: fit-content; min-width: min(9rem,88%); max-width: 88%; margin: 14px 0 14px auto; padding: 10px 16px 12px; border-radius: var(--clay-radius) var(--clay-radius) 6px var(--clay-radius); background: var(--accent-soft); box-shadow: var(--clay-soft); }
  .user-message, .note { white-space: pre-wrap; }
  .sent { display: flex; flex-wrap: wrap; gap: 8px; margin: 8px 0 0; padding: 0; list-style: none; font-size: .82rem; }
  .sent span { display: flex; align-items: center; gap: 6px; }
  .note, .thought-body, .tool { font-size: .86rem; color: var(--text-2); }
  .lifecycle > .note { text-align: center; font-size: .75rem; }
  .lifecycle > .note strong { font-weight: 550; }
  .error, .error .note { color: var(--danger); }
  /* File edits, running and failed tools are clay cards; everything routine stays a quiet row. */
  .stream > ol > .line.tool, .stream > ol > .line.error { margin-block: 4px; padding: 12px 14px; border: 1px solid var(--border); border-radius: var(--clay-radius-sm); background: var(--clay-surface); box-shadow: var(--clay-soft); --code-bg: var(--surface-2); }
  time { color: var(--text-3); font-size: .68rem; font-variant-numeric: tabular-nums; }
  .tool > time { float: right; margin-left: 8px; line-height: 24px; }
  details summary { width: 100%; min-height: 44px; padding: 10px 0; font-size: .83rem; cursor: pointer; color: var(--text-2); }
  .routine summary, .thought summary { display: flex; align-items: center; gap: 8px; list-style: none; }
  .routine summary::-webkit-details-marker, .thought summary::-webkit-details-marker { display: none; }
  .routine summary > span, .thought summary > span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  summary :global(.icon) { flex: none; color: var(--text-3); }
  details :global(.turn) { transition: transform 150ms var(--ease); }
  details[open] > summary :global(.turn) { transform: rotate(90deg); }
  .routine ol, .thought-body { margin: 0 0 8px 7px; padding-left: 15px; border-left: 2px solid var(--border); }
  summary:hover, .shimmer, .user-message code { color: var(--accent-text); }
  .shimmer { animation: shimmer 1.6s ease-in-out infinite alternate; }
  @keyframes shimmer { to { color: var(--text); } }
  .working { display: flex; align-items: center; gap: 8px; margin-top: 8px; font-size: .8rem; color: var(--text-2); }
  .working::before { content: ''; width: 7px; height: 7px; margin-inline: 4px; border-radius: 50%; background: var(--ok); animation: breathe 1.4s ease-in-out infinite alternate; }
  @keyframes breathe { to { opacity: .3; } }
  @media (prefers-reduced-motion: reduce) { .shimmer, .working::before { animation: none; } }
  .jump { position: absolute; bottom: 8px; inset-inline: 0; margin: auto; width: fit-content; padding-inline: 16px; box-shadow: var(--clay-raised); border-radius: 999px; font-size: .82rem; }
  .jump :global(.icon) { transform: rotate(90deg); }
</style>
