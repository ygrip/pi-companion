/** The native model list as the companion needs it: identity, ordering hints and valid effort. */
import type { SessionModel, ThinkingLevel } from './protocol.js';

const MAX_MODELS = 500;
const THINKING_LEVELS: ThinkingLevel[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
/** Offered only when a model maps them explicitly, as Pi does. */
const OPT_IN_LEVELS = new Set<ThinkingLevel>(['xhigh', 'max']);

/** Mirrors Pi's supported thinking levels; undefined when the model does not describe itself. */
export function effortLevels(model: any): ThinkingLevel[] | undefined {
  if (typeof model?.reasoning !== 'boolean') return undefined;
  if (!model.reasoning) return ['off'];
  return THINKING_LEVELS.filter(level => {
    const mapped = model.thinkingLevelMap?.[level];
    if (mapped === null) return false;
    if (OPT_IN_LEVELS.has(level)) return mapped !== undefined;
    return true;
  });
}

const modelKey = (model: any) => `${model?.provider}/${model?.id}`;

/** Scope marks the preferred subset (`/scoped-models`); it does not limit what may be selected. */
export function sessionModels(available: readonly any[], scoped: readonly any[] = []): SessionModel[] {
  const preferred = new Set(scoped.map(entry => modelKey(entry?.model)));
  return available.slice(0, MAX_MODELS).map(model => {
    const item: SessionModel = { id: model.id, provider: model.provider, name: model.name };
    if (typeof model.label === 'string' && model.label) item.label = model.label.slice(0, 60);
    if (typeof model.rank === 'number' && model.rank !== 0) item.rank = model.rank;
    if (preferred.has(modelKey(model))) item.scoped = true;
    const efforts = effortLevels(model);
    if (efforts) item.efforts = efforts;
    return item;
  });
}
