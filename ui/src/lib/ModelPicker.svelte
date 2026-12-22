<script lang="ts">
  import Icon from './Icon.svelte';
  import { groupModels, modelKey } from './model-picker.ts';
  import type { SessionModel } from './types.ts';

  let { models, currentKey, effort, canChange, changing, onselect, oneffort, onclose }: {
    models: SessionModel[];
    currentKey: string;
    effort?: string | null;
    canChange: boolean;
    changing: boolean;
    onselect: (modelId: string) => void;
    oneffort: (level: string) => void;
    onclose: () => void;
  } = $props();

  let dialog = $state<HTMLDialogElement | null>(null);
  let query = $state('');
  let preferredOnly = $state(false);
  const hasPreferred = $derived(models.some(model => model.scoped));
  const groups = $derived(groupModels(models, query, preferredOnly && hasPreferred));
  const efforts = $derived(models.find(model => modelKey(model) === currentKey)?.efforts ?? []);

  export function open() {
    query = '';
    dialog?.showModal();
    dialog?.querySelector('input')?.focus();
  }

  export function close() {
    dialog?.close();
  }
</script>

<dialog class="background-popup model-popup" bind:this={dialog} aria-labelledby="model-title" {onclose}>
  <header>
    <div><h2 id="model-title">Change model</h2><p>Choose the model Pi will use for this session.</p></div>
    <button type="button" class="btn btn-ghost btn-icon" aria-label="Close model picker" onclick={close}><Icon name="close" /></button>
  </header>
  {#if efforts.length > 1}
    <fieldset class="efforts" disabled={!canChange}>
      <legend>Thinking effort</legend>
      {#each efforts as level (level)}
        <button type="button" class="btn btn-sm" class:btn-primary={level === effort} class:btn-ghost={level !== effort} aria-pressed={level === effort} onclick={() => oneffort(level)}>{level}</button>
      {/each}
    </fieldset>
  {/if}
  <label class="model-search"><Icon name="search" size={16} /><span class="sr-only">Filter models</span><input class="input" type="search" placeholder="Search models or providers…" bind:value={query} /></label>
  {#if hasPreferred}
    <label class="preferred"><input type="checkbox" bind:checked={preferredOnly} /> Only scoped models</label>
  {/if}
  {#if changing}<p class="model-note" role="status">Changing…</p>
  {:else if !canChange}<p class="model-note" role="status">Pi must be connected and idle to change models.</p>{/if}
  {#if groups.length}
    <div class="model-list">
      {#each groups as group (group.provider)}
        <section aria-label="{group.provider} models">
          <h3>{group.provider}</h3>
          <ul>
            {#each group.models as model (modelKey(model))}
              {@const current = modelKey(model) === currentKey}
              <li><button type="button" class="model-item" disabled={current || !canChange} onclick={() => onselect(modelKey(model))}>
                <span><strong>{model.name || model.id}</strong><small>{modelKey(model)}{#if model.label} · {model.label}{/if}</small></span>
                {#if current}<span class="badge count quiet">Current</span>{:else if model.scoped}<span class="badge count quiet">Scoped</span>{/if}
              </button></li>
            {/each}
          </ul>
        </section>
      {/each}
    </div>
  {:else}<p class="model-note">{#if query}No models match your search.{:else}Pi has not reported any available models.{/if}</p>{/if}
</dialog>

<style>
  .model-popup { width: min(620px, calc(100vw - 24px)); }
  .model-popup[open] { display: flex; flex-direction: column; gap: 12px; overflow: hidden; }
  .efforts { display: flex; flex-wrap: wrap; gap: 6px; margin: 0; padding: 0; border: 0; }
  .efforts legend { margin-bottom: 6px; font-size: 12px; color: var(--text-2); }
  .model-search { display: flex; align-items: center; gap: 8px; }
  .model-search input { flex: 1; min-width: 0; }
  .preferred { display: flex; align-items: center; gap: 8px; font-size: .85rem; }
  .model-list { display: grid; gap: 10px; min-height: 0; padding: 2px; overflow: auto; }
  h3 { margin: 0 0 6px; font-size: 12px; color: var(--text-3); }
  ul { display: grid; gap: 6px; margin: 0; padding: 0; list-style: none; }
  .model-item { display: flex; align-items: center; justify-content: space-between; gap: 10px; width: 100%; min-height: 54px; padding: 9px 10px; border: 1px solid var(--border); border-radius: 10px; background: var(--surface-2); color: var(--text); text-align: start; }
  .model-item:not(:disabled) { cursor: pointer; }
  .model-item:not(:disabled):hover { background: var(--surface-3); }
  .model-item small { display: block; margin-top: 3px; color: var(--text-2); overflow-wrap: anywhere; }
  .model-note { margin: 0; color: var(--text-2); font-size: .85rem; }
</style>
