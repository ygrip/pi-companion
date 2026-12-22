import { tick } from 'svelte';
import { MediaQuery } from 'svelte/reactivity';
import { goto } from '$app/navigation';
import { companion } from './companion.svelte.ts';
import { automationResource } from './automation-resource.svelte.ts';
import { automationDrafts, automationWriteHeaders } from './automation-drafts.ts';
import { automationDraft } from './automations.ts';
import { orderedRuns } from './automation-history.ts';
import { errorMessage } from './toast.svelte.ts';
import { ApiError } from './workspace-connection.ts';
import type { Automation, AutomationDraft, AutomationRun } from './types.ts';

export function automationWorkspace(getId: () => string) {
  const desktop = new MediaQuery('(min-width: 901px)');
  const canEdit = $derived(companion.isAdmin && desktop.current);
  const automationId = $derived(getId());
  const base = $derived('/api/automations/' + encodeURIComponent(automationId));
  const definition = automationResource<Automation>(() => base);
  const history = automationResource<{ runs: AutomationRun[] }>(() => base + '/runs');
  const runs = $derived(orderedRuns(history.value?.runs ?? []));
  const running = $derived(runs.some(run => run.status === 'running'));
  const view = $state({ editing: false, busy: false, actionError: '' });
  $effect(() => {
    view.editing = automationDrafts.has(automationId);
    view.actionError = '';
  });

  async function showEditor(editing: boolean) {
    view.editing = editing;
    await tick();
    if (editing) document.querySelector<HTMLInputElement>('#automation-editor input')?.focus();
    else document.getElementById('definition-menu')?.focus();
  }

  async function write(draft: AutomationDraft, revision: number | null) {
    if (!canEdit) throw new Error('Editing requires the desktop host dashboard.');
    const url = base;
    try {
      const saved = await companion.request<Automation>(url, {
        method: 'PUT', headers: automationWriteHeaders(revision), body: JSON.stringify(draft)
      });
      if (url === base) definition.replace(saved);
    } catch (cause) {
      if (url === base && cause instanceof ApiError && cause.status === 412) await definition.refresh();
      throw cause;
    }
  }

  async function save(draft: AutomationDraft, revision: number | null) {
    const url = base;
    view.busy = true;
    try {
      await write(draft, revision);
      if (url === base) await showEditor(false);
    } finally { view.busy = false; }
  }

  async function act(action: 'start' | 'stop' | 'toggle' | 'delete') {
    if (view.busy) return;
    const url = base;
    const id = getId();
    const saved = definition.value;
    view.busy = true;
    view.actionError = '';
    try {
      if (action === 'delete') {
        if (!canEdit || !saved || running || !history.value || history.error) return;
        await companion.request(url, { method: 'DELETE' });
        automationDrafts.discard(id);
        if (url === base) await goto('/automations');
      } else if (action === 'toggle') {
        if (saved?.schedule) await write({ ...automationDraft(saved), enabled: !saved.enabled }, saved.updatedAt);
      } else {
        await companion.request(url + '/' + action, { method: 'POST' });
        if (url === base) await history.refresh();
      }
    } catch (cause) {
      if (url === base) view.actionError = errorMessage(cause);
    } finally { view.busy = false; }
  }
  return { definition, history, view, save, act, showEditor,
    get canEdit() { return canEdit; }, get runs() { return runs; }, get running() { return running; }
  };
}
