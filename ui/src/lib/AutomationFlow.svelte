<script lang="ts">
  import { automationPhases, automationStepLabel, automationStepText } from './automation-flow.ts';
  import type { Automation } from './types.ts';
  let { automation }: { automation: Automation } = $props();
  const phases = $derived(automationPhases(automation));
  function initialPhase(node: HTMLDetailsElement, id: string) {
    node.open = id === 'actions';
  }
</script>

<div class="timeline">
  {#each phases as phase, position (phase.id)}
    <details class="phase" use:initialPhase={phase.id}>
      <summary><span class="step-dot">{position + 1}</span>{phase.label} <span class="total">{phase.steps.length}</span></summary>
      <p>{phase.note}</p>
      <ol aria-label={phase.label + ' in execution order'}>
        {#each phase.steps as step, index}
          <li>
            <details>
              <summary><strong>{index + 1} · {#if step.type === 'command'}Command{:else}Pi task{/if}</strong><span class="preview">{automationStepLabel(step)}</span></summary>
              <pre>{automationStepText(step)}</pre>
              {#if step.type === 'command'}<p>Arguments: <code>{JSON.stringify(step.args)}</code></p>{/if}
              <p>Directory: {step.cwd ?? 'Daemon working directory'}</p>
              <p>Timeout: {#if step.timeoutSeconds}{step.timeoutSeconds} seconds{:else}Default{/if}</p>
            </details>
          </li>
        {:else}<li>No steps configured</li>{/each}
      </ol>
      {#if phase.steps.length}
        <details class="branch">
          <summary>On failure{#if phase.retry} · retries{/if}</summary>
          {#if phase.retry}
            <p>{phase.retry} Completed actions do not repeat. The retried action may repeat side effects.</p>
            <strong>If retries fail</strong>
          {:else if phase.id === 'actions'}<p>No automatic retries.</p>{/if}
          <p>{phase.failure}</p>
        </details>
      {/if}
      <p>↓ {phase.end}</p>
    </details>
  {/each}
</div>
<p>Finalizers run after success, failure or a failed precondition. Cancellation stops all remaining steps, including finalizers.</p>
<style>
  .timeline { margin: 14px 0; border-block: 1px solid var(--border); }
  .phase + .phase { border-top: 1px solid var(--border); }
  .timeline summary { min-height: 44px; padding: 12px 0; line-height: 1.6; }
  .timeline summary .step-dot { display: inline-grid; margin: 0 10px 0 4px; vertical-align: middle; }
  .total { float: right; color: var(--text-2); padding: 5px; }
  p, li, .branch { font-size: .8rem; color: var(--text-2); line-height: 1.6; }
  p { margin: 0 0 10px; }
  ol { margin: 0 0 6px 12px; padding: 0 0 0 14px; border-left: 2px solid var(--accent-line); list-style: none; }
  li { position: relative; }
  li::before { content: ''; position: absolute; top: 17px; left: -19px; width: 8px; height: 8px; border-radius: 50%; background: var(--accent-text); }
  summary { color: var(--text); }
  .preview { display: block; font: .76rem/1.6 var(--mono); color: var(--text-2); margin-top: 4px; }
  pre { white-space: pre-wrap; overflow-wrap: anywhere; background: var(--code-bg); padding: 12px; border-radius: 12px; }
  .branch { background: var(--surface-2); padding: 0 12px; border-radius: 12px; margin-bottom: 12px; display: flow-root; }
</style>
