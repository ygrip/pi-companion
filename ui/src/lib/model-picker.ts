import type { SessionModel } from './types.ts';

export type ModelGroup = { provider: string; models: SessionModel[] };

export const modelKey = (model: SessionModel) => `${model.provider}/${model.id}`;

function matches(model: SessionModel, query: string) {
  return `${modelKey(model)} ${model.name} ${model.label ?? ''}`.toLowerCase().includes(query);
}

/** Lower rank sorts first, as in Pi's own lists; names settle ties. */
function byRank(first: SessionModel, second: SessionModel) {
  return (first.rank ?? 0) - (second.rank ?? 0) || (first.name || first.id).localeCompare(second.name || second.id);
}

export function groupModels(models: readonly SessionModel[], query: string, preferredOnly: boolean): ModelGroup[] {
  const needle = query.trim().toLowerCase();
  const groups = new Map<string, SessionModel[]>();
  for (const model of models) {
    if (preferredOnly && !model.scoped) continue;
    if (!matches(model, needle)) continue;
    const group = groups.get(model.provider) ?? [];
    group.push(model);
    groups.set(model.provider, group);
  }
  return [...groups].sort(([first], [second]) => first.localeCompare(second))
    .map(([provider, list]) => ({ provider, models: list.sort(byRank) }));
}
