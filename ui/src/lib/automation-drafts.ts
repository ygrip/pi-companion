/**
 * Unsaved automation edits. They live outside the page markup so they survive tab switches,
 * layout changes, navigation, reconnects and reloads, and remember which saved revision
 * they started from so a newer definition is never silently overwritten.
 */
import { automationDraft } from './automations.ts';
import type { Automation, AutomationDraft } from './types.ts';

export type AutomationStage = 'preconditions' | 'actions' | 'postActions';
export type AutomationFormStep = { id: number; text: string };
export type AutomationForm = {
  name: string;
  enabled: boolean;
  scheduled: boolean;
  cron: string;
  timezone: string;
  historyLimit?: number | null;
  retries?: number | null;
  interval?: number | null;
  stages: Record<AutomationStage, AutomationFormStep[]>;
};
/** `baseRevision` is the saved definition's `updatedAt`, or null for a new automation. */
export type AutomationEdit = { baseRevision: number | null; base: AutomationForm; form: AutomationForm };
export type AutomationSync = { edit: AutomationEdit; conflict: boolean };
export type DraftStorage = Pick<Storage, 'getItem' | 'setItem'>;

export const automationStages: AutomationStage[] = ['preconditions', 'actions', 'postActions'];
const NEW_DRAFT_KEY = 'new';
const STORAGE_KEY = 'pi-companion.automation-drafts';

export function automationDraftKey(automation?: Automation): string {
  return automation?.id ?? NEW_DRAFT_KEY;
}

/** The daemon reports unset optional step fields as null; the editor treats them as absent. */
function stepText(step: object): string {
  const present = Object.entries(step).filter(([, value]) => value !== null);
  return JSON.stringify(Object.fromEntries(present), null, 2);
}

export function automationForm(definition: AutomationDraft): AutomationForm {
  let nextId = 0;
  const steps = (stage: AutomationStage) => definition[stage].map((step) => ({ id: nextId++, text: stepText(step) }));
  return {
    name: definition.name,
    enabled: definition.enabled,
    scheduled: definition.schedule !== null,
    cron: definition.schedule ?? '0 9 * * 1-5',
    timezone: definition.timezone ?? 'UTC',
    historyLimit: definition.historyLimit ?? 30,
    retries: definition.maxRetries,
    interval: definition.retryIntervalSeconds,
    stages: { preconditions: steps('preconditions'), actions: steps('actions'), postActions: steps('postActions') }
  };
}

export function nextStepId(form: AutomationForm): number {
  const ids = automationStages.flatMap((stage) => form.stages[stage].map((step) => step.id));
  return Math.max(-1, ...ids) + 1;
}

/** The request body for a form whose step texts were already parsed. Still needs validation. */
export function automationFormInput(form: AutomationForm, steps: Record<AutomationStage, unknown[]>): Record<string, unknown> {
  let schedule: string | null = null;
  if (form.scheduled) schedule = form.cron;
  const input: Record<string, unknown> = { name: form.name, enabled: form.enabled, schedule, timezone: form.timezone, ...steps };
  if (typeof form.historyLimit === 'number') input.historyLimit = form.historyLimit;
  if (typeof form.retries === 'number') input.maxRetries = form.retries;
  if (typeof form.interval === 'number') input.retryIntervalSeconds = form.interval;
  return input;
}

/** Ignores formatting and key order, so only real differences count. Malformed text stays literal. */
function comparableStep(text: string): string {
  try {
    const step: unknown = JSON.parse(text);
    if (!step || typeof step !== 'object' || Array.isArray(step)) return text;
    const present = Object.entries(step).filter(([, value]) => value !== null);
    present.sort(([a], [b]) => a.localeCompare(b));
    return JSON.stringify(present);
  } catch {
    return text;
  }
}

const sections: { label: string; value: (form: AutomationForm) => unknown }[] = [
  { label: 'Name', value: (form) => form.name },
  { label: 'Scheduled triggers', value: (form) => form.enabled },
  { label: 'Schedule', value: (form) => [form.scheduled && form.cron, form.timezone] },
  { label: 'Retry policy', value: (form) => [form.retries ?? null, form.interval ?? null] },
  { label: 'Run history limit', value: (form) => form.historyLimit ?? null },
  { label: 'Preconditions', value: (form) => form.stages.preconditions.map((step) => comparableStep(step.text)) },
  { label: 'Actions', value: (form) => form.stages.actions.map((step) => comparableStep(step.text)) },
  { label: 'Post-actions', value: (form) => form.stages.postActions.map((step) => comparableStep(step.text)) }
];

export function changedSections(before: AutomationForm, after: AutomationForm): string[] {
  return sections
    .filter((section) => JSON.stringify(section.value(before)) !== JSON.stringify(section.value(after)))
    .map((section) => section.label);
}

export function isAutomationEditDirty(edit: AutomationEdit): boolean {
  return changedSections(edit.base, edit.form).length > 0;
}

export function startAutomationEdit(automation?: Automation): AutomationEdit {
  const definition = automationDraft(automation);
  return { baseRevision: automation?.updatedAt ?? null, base: automationForm(definition), form: automationForm(definition) };
}

/** Explicit choice to keep the draft over a newer saved definition; saving then replaces it. */
export function keepAutomationEdit(edit: AutomationEdit, latest: Automation): AutomationEdit {
  const saved = startAutomationEdit(latest);
  return { baseRevision: saved.baseRevision, base: saved.base, form: edit.form };
}

/** The schedule switch is toggled outside the editor, so an untouched draft simply follows it. */
function onlyScheduleSwitchChanged(edit: AutomationEdit, serverChanges: string[]): boolean {
  return serverChanges.length === 1 && serverChanges[0] === 'Scheduled triggers' && edit.form.enabled === edit.base.enabled;
}

/** Reconcile an edit with the latest saved definition without ever discarding typed changes. */
export function syncAutomationEdit(edit: AutomationEdit, latest: Automation): AutomationSync {
  if (edit.baseRevision === latest.updatedAt) return { edit, conflict: false };
  const saved = startAutomationEdit(latest);
  if (!isAutomationEditDirty(edit) || !changedSections(edit.form, saved.form).length) return { edit: saved, conflict: false };
  const serverChanges = changedSections(edit.base, saved.form);
  if (!serverChanges.length) return { edit: keepAutomationEdit(edit, latest), conflict: false };
  if (onlyScheduleSwitchChanged(edit, serverChanges)) {
    const kept = keepAutomationEdit(edit, latest);
    return { edit: { ...kept, form: { ...kept.form, enabled: latest.enabled } }, conflict: false };
  }
  return { edit, conflict: true };
}

function isStoredForm(form: AutomationForm | undefined): boolean {
  return automationStages.every((stage) => Array.isArray(form?.stages?.[stage]));
}

function restoreDrafts(storage?: DraftStorage): [string, AutomationEdit][] {
  try {
    const entries: unknown = JSON.parse(storage?.getItem(STORAGE_KEY) ?? '[]');
    if (!Array.isArray(entries)) return [];
    return (entries as [string, AutomationEdit][]).filter(([, edit]) => isStoredForm(edit?.base) && isStoredForm(edit?.form));
  } catch (cause) {
    console.warn('Could not restore unsaved automation drafts.', cause);
    return [];
  }
}

/** Only dirty edits are kept. Memory is authoritative; storage lets drafts survive a reload. */
export function createAutomationDraftStore(storage?: DraftStorage) {
  const drafts = new Map<string, AutomationEdit>(restoreDrafts(storage));
  function persist() {
    try {
      storage?.setItem(STORAGE_KEY, JSON.stringify([...drafts]));
    } catch (cause) {
      console.warn('Unsaved automation drafts will not survive a reload.', cause);
    }
  }
  function discard(key: string) {
    if (drafts.delete(key)) persist();
  }
  return {
    read(key: string): AutomationEdit | undefined {
      const edit = drafts.get(key);
      if (!edit) return undefined;
      return structuredClone(edit);
    },
    save(key: string, edit: AutomationEdit) {
      if (!isAutomationEditDirty(edit)) {
        discard(key);
        return;
      }
      drafts.set(key, structuredClone(edit));
      persist();
    },
    discard,
    has: (key: string) => drafts.has(key),
    hasAny: () => drafts.size > 0
  };
}

function browserStorage(): DraftStorage | undefined {
  try {
    return globalThis.sessionStorage;
  } catch (cause) {
    console.warn('Session storage is unavailable.', cause);
    return undefined;
  }
}

export const automationDrafts = createAutomationDraftStore(browserStorage());

/** Closing the tab would lose session storage, so ask the browser to confirm. */
export function warnAboutUnsavedDrafts(event: Pick<Event, 'preventDefault'>) {
  if (automationDrafts.hasAny()) event.preventDefault();
}

/** `If-Match` makes the daemon reject a write based on an outdated definition. */
export function automationWriteHeaders(baseRevision: number | null): Record<string, string> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (baseRevision !== null) headers['if-match'] = `"${baseRevision}"`;
  return headers;
}

/** Drops responses that arrive after a newer request or a write already updated the page. */
export function createRequestFence() {
  let issued = 0;
  let accepted = 0;
  return {
    begin: () => ++issued,
    accept(ticket: number): boolean {
      if (ticket <= accepted) return false;
      accepted = ticket;
      return true;
    },
    supersede() {
      accepted = issued;
    }
  };
}
