import { pageItems, runLabels } from './automations.ts';
import type { AutomationRun } from './types.ts';

export function historySelection(params: Pick<URLSearchParams, 'get'>) {
  let status = params.get('status') ?? 'all';
  if (!Object.keys(runLabels).includes(status)) status = 'all';
  let page = Number(params.get('page'));
  if (!Number.isSafeInteger(page) || page < 1) page = 1;
  return { status, page, selected: params.get('selected') ?? '' };
}

export function historyQuery(status: string, page: number, selected = '') {
  const params = new URLSearchParams();
  if (status !== 'all') params.set('status', status);
  if (page > 1) params.set('page', String(page));
  if (selected) params.set('selected', selected);
  if (!params.size) return '';
  return '?' + params.toString();
}

export function orderedRuns(runs: AutomationRun[]) {
  return [...runs].sort((a, b) => b.startedAt - a.startedAt);
}

export function previousRun(ordered: AutomationRun[], id: string) {
  const index = ordered.findIndex(run => run.id === id);
  if (index < 0) return undefined;
  return ordered[index + 1];
}

export function runHistory(ordered: AutomationRun[], selection: ReturnType<typeof historySelection>) {
  const filtered = ordered.filter(run => selection.status === 'all' || run.status === selection.status);
  const index = filtered.findIndex(run => run.id === selection.selected);
  const size = 10;
  let page = selection.page;
  if (index >= 0) page = Math.floor(index / size) + 1;
  return pageItems(filtered, page, size);
}
