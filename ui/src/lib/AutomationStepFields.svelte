<script lang="ts">
  import { editableStep, stepPatch, timeoutValue } from './automation-step.ts';
  import type { AutomationAction } from './types.ts';
  let { text = $bindable() }: { text: string } = $props();
  const step = $derived(editableStep(text));
  function update(patch: Partial<AutomationAction>) {
    if (step) text = stepPatch(step, patch);
  }
  function argument(index: number, value?: string) {
    if (step?.type !== 'command') return;
    const args = [...step.args];
    if (value === undefined) args.splice(index, 1);
    else args[index] = value;
    update({ args });
  }
</script>
{#if step}
  <div class="typed">
    {#if step.type === 'command'}
      <label>Executable<input value={step.command} oninput={event => update({ command: event.currentTarget.value })} /></label>
      {#each step.args as arg, index}
        <div class="argument">
          <label>Argument {index + 1}<textarea rows="2" value={arg} oninput={event => argument(index, event.currentTarget.value)}></textarea></label>
          <button class="btn btn-sm" type="button" aria-label={'Remove argument ' + (index + 1)} onclick={() => argument(index)}>Remove</button>
        </div>
      {/each}
      <button class="btn btn-sm" type="button" disabled={step.args.length >= 100} onclick={() => { if (step?.type === 'command') argument(step.args.length, ''); }}>Add argument</button>
    {:else}
      <label>Pi prompt<textarea rows="4" value={step.prompt} oninput={event => update({ prompt: event.currentTarget.value })}></textarea></label>
    {/if}
    <label>Absolute working directory {#if step.type === 'command'}· optional{/if}<input value={step.cwd ?? ''} oninput={event => update({ cwd: event.currentTarget.value })} /></label>
    <label>Timeout · seconds<input type="number" min="1" max="86400" placeholder="Default" value={step.timeoutSeconds} oninput={event => update({ timeoutSeconds: timeoutValue(event.currentTarget.value) })} /></label>
  </div>
{:else}<p>Complete the step in advanced JSON to use the typed fields.</p>{/if}
<style>
  .typed, label { display: grid; gap: 8px; grid-template-columns: minmax(0, 1fr); font-size: .8rem; }
  .typed { gap: 12px; margin-bottom: 12px; }
  .argument { display: flex; flex-wrap: wrap; align-items: end; gap: 10px; }
  label { min-width: 0; flex: 1 1 200px; }
  textarea { resize: vertical; padding: 10px; border-radius: 12px; color: var(--text); background: var(--code-bg); border: 1px solid var(--border-strong); }
</style>
