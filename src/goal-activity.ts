/** Only forward the bounded, explicitly remote-safe payload on Companion's goal event. */
export function goalEvent(value: unknown): { text: string } | undefined {
  const text = (value as { text?: unknown } | undefined)?.text;
  return typeof text === "string" && text.trim() ? { text: text.slice(0, 2048) } : undefined;
}

/** Only forward Pi Jar's explicitly shareable recovery notice, not arbitrary session context. */
export function goalNotice(message: unknown): { text: string } | undefined {
  const value = message as { customType?: unknown; display?: unknown; details?: { remote?: unknown } } | undefined;
  const text = value?.details?.remote;
  if (value?.customType !== "pi-jar.goal-status" || value.display !== true || typeof text !== "string" || !text.trim()) return undefined;
  return { text: text.slice(0, 2048) };
}

export function goalToolFailed(toolName: string, details: unknown): boolean {
  return toolName === "jar_goal" && (details as { ok?: unknown } | undefined)?.ok === false;
}
