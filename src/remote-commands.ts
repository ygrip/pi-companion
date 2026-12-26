/** Built-ins with an equivalent public Pi extension API. Terminal-only built-ins
 * are intentionally not forwarded as model prompts. */
export const nativeCommands = [
  { name: "compact", description: "Compact this session’s context", source: "native" },
  { name: "reload", description: "Reload extensions, skills, prompts and settings", source: "native" },
  { name: "model", description: "Choose the model for this session", source: "native" },
  { name: "name", description: "Rename this session", source: "native" },
  { name: "session", description: "Show the current session’s model and context", source: "native" }
] as const;

/**
 * Pi only lets a command handler reload, so the bridge runs this registered command.
 * It is an implementation detail: Companion lists `/reload` instead.
 */
export const RELOAD_COMMAND = "companion-reload";

export function splitSlash(text: string): { name: string; args: string } | undefined {
  const match = /^\/([a-zA-Z0-9:_-]+)(?:\s+([\s\S]*))?$/.exec(text.trim());
  return match ? { name: match[1], args: match[2]?.trim() ?? "" } : undefined;
}
