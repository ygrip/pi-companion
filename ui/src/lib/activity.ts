export type ActivityKind = 'assistant' | 'thinking' | 'tool' | 'lifecycle' | 'notice' | 'error' | 'user';

export type ActivityEntry = {
  id: number;
  kind: ActivityKind;
  title: string;
  body: string;
  status?: 'running' | 'ok' | 'error';
  toolCallId?: string;
  input?: Record<string, unknown>;
  at: number;
};

const MAX_ENTRIES = 300;
let nextId = 1;

/** Daemon timestamp of the message being reduced (replays keep their original times). */
let stamp: number | undefined;

function entry(kind: ActivityKind, title: string, body = '', extra: Partial<ActivityEntry> = {}): ActivityEntry {
  return { id: nextId++, kind, title, body, at: stamp ?? Date.now(), ...extra };
}

function cap(entries: ActivityEntry[]) {
  return entries.length > MAX_ENTRIES ? entries.slice(-MAX_ENTRIES) : entries;
}

export function pushUser(entries: ActivityEntry[], title: string, body: string) {
  return cap([...entries, entry('user', title, body)]);
}

/** Rebuild a feed from the daemon's activity log (see server/src/activity.rs). */
export function replayActivity(messages: unknown[]): ActivityEntry[] {
  let entries: ActivityEntry[] = [];
  for (const message of messages) entries = reduceBridgeMessage(entries, message);
  return entries;
}

/** Reduce one bridge message into the activity feed. Returns the same array when nothing changes. */
export function reduceBridgeMessage(entries: ActivityEntry[], message: any): ActivityEntry[] {
  stamp = typeof message?.at === 'number' ? message.at : undefined;
  try {
    return reduce(entries, message);
  } finally {
    stamp = undefined;
  }
}

const COMPACTION_TITLES: Record<string, string> = {
  running: 'Compacting session…',
  completed: 'Session compacted · earlier messages are now a summary',
  failed: 'Session compaction did not finish',
  aborted: 'Session compaction cancelled'
};
const COMPACTION_REASONS: Record<string, string> = {
  threshold: 'Context was nearly full.',
  overflow: 'Context overflowed.'
};

function compactionEntry(payload: any): ActivityEntry | undefined {
  const state = String(payload.state ?? '');
  const title = COMPACTION_TITLES[state];
  if (!title) return undefined;
  const lines: string[] = [];
  if (state === 'running' && COMPACTION_REASONS[payload.reason]) lines.push(COMPACTION_REASONS[payload.reason]);
  if (typeof payload.message === 'string') lines.push(payload.message);
  if (typeof payload.summary === 'string') lines.push(payload.summary);
  if (payload.willRetry === true) lines.push('Pi retries the interrupted turn.');
  let kind: ActivityKind = 'notice';
  if (state === 'failed') kind = 'error';
  return entry(kind, title, lines.join('\n'));
}

function reduce(entries: ActivityEntry[], message: any): ActivityEntry[] {
  if (message?.type === 'error') return cap([...entries, entry('error', 'Something went wrong', String(message.message ?? ''))]);
  if (message?.type !== 'event') return entries;

  const payload = message.payload ?? {};
  switch (message.event) {
    case 'assistant.delta': {
      const kind: ActivityKind = payload.kind === 'thinking' ? 'thinking' : 'assistant';
      const last = entries[entries.length - 1];
      if (last && last.kind === kind) {
        const updated = { ...last, body: last.body + String(payload.delta ?? '') };
        return [...entries.slice(0, -1), updated];
      }
      return cap([...entries, entry(kind, kind === 'thinking' ? 'Thinking' : 'Pi', String(payload.delta ?? ''))]);
    }
    case 'tool.start': {
      const input = payload.input && typeof payload.input === 'object' && !Array.isArray(payload.input)
        ? payload.input as Record<string, unknown>
        : undefined;
      return cap([
        ...entries,
        entry('tool', String(payload.toolName ?? 'tool'), String(payload.args ?? ''), {
          status: 'running',
          toolCallId: payload.toolCallId,
          input
        })
      ]);
    }
    case 'tool.end': {
      let index = -1;
      for (let i = entries.length - 1; i >= 0; i--) {
        if (entries[i].kind === 'tool' && entries[i].toolCallId === payload.toolCallId) { index = i; break; }
      }
      const status = payload.isError ? 'error' : 'ok';
      const result = String(payload.result ?? '');
      if (index === -1) {
        return cap([...entries, entry('tool', String(payload.toolName ?? 'tool'), result, { status })]);
      }
      const next = [...entries];
      const current = next[index];
      next[index] = { ...current, status, body: result ? current.body + (current.body ? '\n→ ' : '') + result : current.body };
      return next;
    }
    case 'command.notice':
      return typeof payload.text === 'string' && payload.text.trim()
        ? cap([...entries, entry('notice', 'Pi command', payload.text.slice(0, 2048))]) : entries;
    case 'session.compaction': {
      const compaction = compactionEntry(payload);
      if (!compaction) return entries;
      return cap([...entries, compaction]);
    }
    case 'goal.status':
      return typeof payload.text === 'string' && payload.text.trim()
        ? cap([...entries, entry('notice', 'Pi Jar goal', payload.text.slice(0, 2048))]) : entries;
    case 'provider.error':
      return cap([...entries, entry('error', String(payload.title ?? 'Provider error') + ' · ' + String(payload.provider ?? 'unknown'), String(payload.message ?? 'The provider could not complete this request.'))]);
    case 'user.message':
      return cap([...entries, entry('user', String(payload.title ?? 'You'), String(payload.text ?? ''))]);
    case 'agent.start':
      return cap([...entries, entry('lifecycle', 'Pi started working')]);
    case 'agent.end':
      return cap([...entries, entry('lifecycle', 'Pi run ended')]);
    case 'agent.settled':
      if (payload.aborted) return cap([...entries, entry('lifecycle', 'Pi stopped and is waiting')]);
      return cap([...entries, entry('lifecycle', 'Pi finished and is waiting')]);
    case 'session.start':
      return cap([...entries, entry('lifecycle', 'Session started', String(payload.cwd ?? ''))]);
    case 'session.shutdown':
      return cap([...entries, entry('lifecycle', 'Session ended')]);
    default:
      return entries;
  }
}
