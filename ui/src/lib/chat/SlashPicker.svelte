<script lang="ts">
  import Icon from '../Icon.svelte';
  import type { Workspace } from './workspace.svelte.ts';
  let { chat }: { chat: Workspace } = $props();
  const icons = { native: 'lightning', extension: 'lightning', prompt: 'file', skill: 'brain' } as const;
  const labels = { native: 'Native', extension: 'Extension', prompt: 'Template', skill: 'Skill' };
</script>

<div id="slash-suggestions" class="scroll" role="listbox" aria-label="Available slash commands">
  {#each chat.matches as command, index (command.name)}
    <div id={'slash-option-' + index} role="option" aria-selected={index === chat.index}>
      <button type="button" tabindex="-1" onpointerdown={event => event.preventDefault()} onclick={() => chat.choose(command.name)}>
        <Icon name={icons[command.source]} size={16} /> <strong>/{command.name}</strong> · {labels[command.source]}
        {#if command.description}<small>{command.description}</small>{/if}
      </button>
    </div>
  {/each}
</div>

<style>
  .scroll { position: absolute; z-index: 2; inset: auto 0 calc(100% + 4px); max-height: min(35cqh, 320px); border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); box-shadow: var(--clay-raised); }
  button { width: 100%; padding: 8px 12px; color: var(--text); background: transparent; border: 0; text-align: left; overflow-wrap: anywhere; }
  small { display: block; color: var(--text-2); margin-top: 4px; }
  [aria-selected=true], button:hover { background: var(--accent-soft); }
</style>
