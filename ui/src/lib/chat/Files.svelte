<script lang="ts">
  import Icon from '../Icon.svelte';
  import SessionImage from '../SessionImage.svelte';
  import { filePreviewKind } from '../artifact-preview.ts';
  import { formatBytes, relativeTime } from '../format.ts';
  import { SharedFiles } from './files.svelte.ts';
  import type { TempFile } from '../types.ts';
  import type { Workspace } from './workspace.svelte.ts';

  let { chat }: { chat: Workspace } = $props();
  const list = new SharedFiles(() => chat);
  const files = $derived(list.visible);
  const pictures = $derived(files.filter(file => filePreviewKind(file) === 'image'));
  function open(file: TempFile) {
    const index = pictures.indexOf(file);
    if (index < 0) chat.open({ kind: 'file', sessionId: chat.id, file });
    else chat.images = { items: pictures, index };
  }
</script>

<!-- svelte-ignore a11y_no_noninteractive_tabindex (keyboard scrolling) -->
<div class="pane scroll" tabindex="0" role="region" aria-label="Session files">
  <div class="drop" class:dragging={list.dragging} data-dropzone role="group" aria-label="Upload files" ondragenter={list.drag} ondragover={list.drag}
    ondragleave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node)) list.dragging = false; }} ondrop={list.drop}>
    <Icon name="upload" /><strong>{#if chat.uploads.busy}Uploading…{:else}Share files with Pi{/if}</strong>
    <p>Private to this session and deleted when it ends.</p>
    <button class="btn btn-primary" disabled={list.blocked} onclick={() => chat.uploads.picker?.click()}><Icon name="plus" size={16} />Choose files</button>
  </div>
  {#each chat.uploads.items as item (item.key)}
    {#if item.status === 'error'}<p role="alert">{item.file.name}: {item.error} <button class="btn" onclick={() => chat.uploads.remove([item])}>Dismiss</button></p>{/if}
  {/each}
  {#if chat.filesLoading}<p role="status">Loading shared files…</p>
  {:else if chat.filesError}<p role="alert">File list may be incomplete. {chat.filesError} <button class="btn" onclick={() => chat.refreshFiles()}>Retry</button></p>
  {:else if !chat.files.length}<p>No shared files.</p>{/if}
  {#if chat.files.length}
    <div class="segmented" role="group" aria-label="Shared file source">
      <button aria-pressed={list.source === 'all'} onclick={() => list.source = 'all'}>All files</button>
      <button aria-pressed={list.source === 'agent'} onclick={() => list.source = 'agent'}>Agent</button>
      <button aria-pressed={list.source === 'user'} onclick={() => list.source = 'user'}>You</button>
    </div>
    <label>Filter by filename<input class="input" type="search" placeholder="Search shared files…" bind:value={list.filter} /></label>
    <p role="status">{#if files.length}{files.length} of {chat.files.length} files{:else}No files match these filters.{/if}</p>
    <ul>
      {#each files as file (file.id)}
        <li>
          <div class="title">{#if filePreviewKind(file) === 'image'}<SessionImage thumbnail sessionId={chat.id} {file} onopen={() => open(file)} />{/if}<strong>{file.name}</strong></div>
          <p>{#if file.source}{list.sources[file.source]}{:else}Unknown{/if} · {formatBytes(file.size)} · {relativeTime(file.createdAt)}</p>
          <div class="buttons">
            <button class="btn" aria-label="Preview {file.name}" onclick={() => open(file)}>Preview</button>
            <button class="btn" aria-label="Download {file.name}" disabled={list.downloading.includes(file.id)} onclick={() => list.download(file)}>{#if list.downloading.includes(file.id)}Downloading…{:else}Download{/if}</button>
            <button class="btn btn-ghost btn-icon" aria-label="Remove {file.name}" onclick={() => list.remove(file)}><Icon name="trash" size={16} /></button>
          </div>
        </li>
      {/each}
    </ul>
  {/if}
</div>

<style>
  .pane { flex: 1; padding: 12px; overflow-wrap: anywhere; font-size: .9rem; }
  .drop, li { padding: 12px; background: var(--surface-2); border: 1px solid var(--border); border-radius: 14px; }
  .drop { display: grid; justify-items: center; text-align: center; gap: 6px; margin-bottom: 12px; border-style: dashed; }
  .dragging { background: var(--accent-soft); border-color: var(--accent-text); }
  p { margin: 6px 0; color: var(--text-2); font-size: .83rem; }
  [role=alert] { color: var(--danger); }
  label { display: grid; margin-top: 12px; gap: 6px; }
  input { width: 100%; min-height: 44px; font-size: 1rem; }
  ul { display: grid; grid-template-columns: minmax(0,1fr); gap: 8px; padding: 0; list-style: none; }
  .title { display: flex; align-items: center; gap: 12px; min-width: 0; }
  .title strong { min-width: 0; }
  .buttons { display: flex; flex-wrap: wrap; gap: 4px; }
  .buttons .btn, .segmented button { padding-inline: 8px; }
</style>
