import type { ActivityEntry } from './activity.ts';

const MAX_LINKS = 4;
/** Loopback HTTP URLs inside free text; quotes, brackets and whitespace end a URL. */
const LOCAL_URL = /http:\/\/(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1?\])(?::\d{1,5})?(?:[/?#][^\s"'`<>()\\\]]*)?/gi;
/** Entries the daemon accepts as something the agent or its tools mentioned. */
const AGENT_KINDS = new Set(['assistant', 'tool', 'thinking']);

export type LocalLink = { url: string; label: string };

function withoutTrailingPunctuation(url: string) {
  return url.replace(/[.,;:!?}*_]+$/, '');
}

function label(url: string) {
  const address = url.replace(/^http:\/\//i, '').replace(/\/$/, '');
  if (address.length <= 44) return address;
  return address.slice(0, 43) + '…';
}

/** Servers on the Pi computer that the session mentioned, newest first. */
export function localLinks(entries: readonly ActivityEntry[]): LocalLink[] {
  const found = new Map<string, LocalLink>();
  for (let index = entries.length - 1; index >= 0 && found.size < MAX_LINKS; index -= 1) {
    const entry = entries[index];
    if (!AGENT_KINDS.has(entry.kind)) continue;
    const matches = `${entry.title}\n${entry.body}`.match(LOCAL_URL) ?? [];
    for (const match of matches.reverse()) {
      const url = withoutTrailingPunctuation(match);
      if (found.size < MAX_LINKS && !found.has(url)) found.set(url, { url, label: label(url) });
    }
  }
  return [...found.values()];
}
