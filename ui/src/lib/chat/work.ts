import type { BackgroundWorkItem, Session, SessionTask } from '../types.ts';
import { plainTerminal } from '../terminal-output.ts';

export function backgroundItems(work: Session['backgroundWork']) {
  return [
    ...(work?.shells ?? []).map(item => ({ ...item, kind: 'Shell' as const, icon: 'sessions' as const })),
    ...(work?.agents ?? []).map(item => ({ ...item, kind: 'Subagent' as const, icon: 'brain' as const }))
  ];
}
export type WorkItem = ReturnType<typeof backgroundItems>[number];

export function isActive(item: BackgroundWorkItem) {
  return item.state === undefined || ['running', 'working', 'queued'].includes(item.state);
}

export type WorkTone = 'active' | 'ok' | 'failed' | 'quiet';
export type WorkStatus = { label: string; tone: WorkTone };

const AGENT_STATES: Record<string, WorkStatus> = {
  idle: { label: 'Done', tone: 'ok' },
  done: { label: 'Done', tone: 'ok' },
  completed: { label: 'Done', tone: 'ok' },
  failed: { label: 'Failed', tone: 'failed' },
  stopped: { label: 'Stopped', tone: 'quiet' },
  paused: { label: 'Paused', tone: 'quiet' },
  hibernated: { label: 'Paused', tone: 'quiet' }
};

/** One plain word for how the work is going, with the exit code when it explains a failure. */
export function workStatus(item: WorkItem): WorkStatus {
  if (item.state === 'queued') return { label: 'Queued', tone: 'active' };
  if (isActive(item)) {
    if (item.kind === 'Shell') return { label: 'Running', tone: 'active' };
    return { label: 'Working', tone: 'active' };
  }
  const state = item.state ?? '';
  if (item.kind === 'Subagent') return AGENT_STATES[state] ?? { label: state, tone: 'quiet' };
  if (item.exitCode) return { label: `Failed · exit ${item.exitCode}`, tone: 'failed' };
  if (state === 'failed') return { label: 'Failed', tone: 'failed' };
  if (item.exitCode === 0 || state === 'completed') return { label: 'Finished', tone: 'ok' };
  if (state === 'exited') return { label: 'Finished', tone: 'quiet' };
  return { label: 'Stopped', tone: 'quiet' };
}

const STREAM_LABEL = /^(stdout|stderr):\s*$/i;

/** A shell's newest line, or how an agent's report begins, as plain text. */
export function workPreview(item: WorkItem) {
  if (item.kind === 'Subagent') {
    if (isActive(item) && item.activity) return item.activity;
    const body = agentReport(item.output ?? '').body;
    const line = body.split('\n').find(text => text.trim() && !/^\s*(```|[-*_]{3,}\s*$)/.test(text));
    return line?.replace(/^\s*(?:#+|[-*>]|\d+\.)\s+/, '').replace(/[*_`]{1,3}/g, '').trim() || undefined;
  }
  const lines = plainTerminal(item.output ?? '').split('\n').filter(line => line.trim() && !STREAM_LABEL.test(line.trim()));
  return lines.at(-1)?.trim();
}

export type AgentReport = { facts: { label: string; value: string }[]; files: string[]; body: string };

const FACT = /^(?:- )?(took|never started|mode|files edited|applied to parent|workspace|workspace kept|files read|tasks|failed tool calls|changed|remaining|error)\b:?\s*(.*)$/i;
const FILES = new Set(['files edited', 'changed']);

function capitalised(text: string) {
  return text[0].toUpperCase() + text.slice(1);
}

function fact(line: string) {
  const match = FACT.exec(line);
  if (!match) return undefined;
  const label = match[1].toLowerCase();
  if (label === 'took') return { label: 'Run', value: line.replace(/^- /, '') };
  return { label: capitalised(label), value: match[2] };
}

/**
 * Pi Jar puts facts around an agent's own words: a "## [0] name — state" list above a full
 * report, or "changed: …" lines under a summary. Separate them, so the report reads as written.
 */
export function agentReport(text: string): AgentReport {
  const lines = text.replaceAll('\r\n', '\n').trim().split('\n');
  const facts: AgentReport['facts'] = [];
  const files: string[] = [];
  const add = (line: string) => {
    const found = fact(line);
    if (!found) return;
    // "a.ts, b.ts (+2 more) · applied: none"
    const isFiles = FILES.has(found.label.toLowerCase());
    const list = found.value.replace(/ · applied: .*$/, '').replace(/ \(\+\d+ more\)$/, '');
    if (isFiles) files.push(...list.split(', ').filter(path => path && !/^none/.test(path)));
    else facts.push(found);
  };
  if (/^## \[\d+\] /.test(lines[0] ?? '')) {
    let end = lines.indexOf('');
    if (end < 0) end = lines.length;
    // Task lines are indented under "tasks:"; its count says enough here.
    for (const line of lines.slice(1, end)) add(line);
    const body = lines.slice(end + 1).join('\n').trim();
    return { facts, files, body: body === '(no report)' ? '' : body };
  }
  let end = lines.length;
  while (end > 1 && /^(changed|workspace kept|remaining|error): /.test(lines[end - 1])) end--;
  for (const line of lines.slice(end)) add(line);
  return { facts, files, body: lines.slice(0, end).join('\n').trim() };
}

export function leafTasks(tasks: SessionTask[]) {
  const parents = new Set(tasks.map(task => task.parentId));
  return tasks.filter(task => !parents.has(task.id));
}

export const taskLabels = { pending: 'Pending', in_progress: 'In progress', completed: 'Done' } as const;
export const taskIcons = { pending: 'clock', in_progress: 'activity', completed: 'check' } as const;
