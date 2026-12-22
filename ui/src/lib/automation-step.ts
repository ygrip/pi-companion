import type { AutomationAction } from './types.ts';

/** The draft's JSON is authoritative, including incomplete or unsupported steps. */
export function editableStep(text: string): AutomationAction | undefined {
  let value: unknown;
  try { value = JSON.parse(text); }
  catch (cause) {
    if (cause instanceof SyntaxError) return undefined;
    throw cause;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const step = value as Record<string, unknown>;
  if (step.cwd !== undefined && typeof step.cwd !== 'string') return undefined;
  if (step.timeoutSeconds !== undefined && typeof step.timeoutSeconds !== 'number') return undefined;
  if (step.type === 'command') {
    if (typeof step.command !== 'string' || !Array.isArray(step.args)) return undefined;
    if (!step.args.every(arg => typeof arg === 'string')) return undefined;
  } else if (step.type !== 'pi' || typeof step.prompt !== 'string' || typeof step.cwd !== 'string') {
    return undefined;
  }
  return value as AutomationAction;
}

export function stepPatch(step: AutomationAction, patch: Partial<AutomationAction>) {
  if (step.type === 'command' && patch.cwd === '') {
    return JSON.stringify({ ...step, ...patch, cwd: undefined }, null, 2);
  }
  return JSON.stringify({ ...step, ...patch }, null, 2);
}

export function timeoutValue(input: string) {
  if (!input) return undefined;
  return Number(input);
}
