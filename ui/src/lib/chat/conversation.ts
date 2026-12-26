import type { ActivityEntry } from '../activity.ts';
import { replacementDiff } from '../diff.ts';
import { fileReplacements, isFileChange, type ActivityRow } from '../session-activity.ts';
import { isShellTool, shellLabel } from '../shell-activity.ts';

export type FileChangeDetail = {
  title: string;
  snippet: string;
  result: string;
  isWrite: boolean;
  patches: ReturnType<typeof replacementDiff>[];
};

export function atBottom(view: Pick<HTMLElement, 'scrollHeight' | 'scrollTop' | 'clientHeight'>) {
  return view.scrollHeight - view.clientHeight - view.scrollTop <= 2;
}

export function delivery(mode: 'plan' | 'auto', active: boolean, steer: boolean) {
  if (mode === 'plan') return { label: 'Send plan request', placeholder: 'Plan current conversation…', as: 'plan' } as const;
  if (!active) return { label: 'Send message', placeholder: 'Message Pi…', as: 'followUp' } as const;
  if (steer) return { label: 'Steer current turn', placeholder: 'Steer Pi now…', as: 'steer' } as const;
  return { label: 'Queue message', placeholder: 'Send when this turn ends…', as: 'followUp' } as const;
}

/** The daemon titles a steer or an answer "You · steer"; the feed shows that part as a tag. */
export function userTag(title: string) {
  const [, tag = ''] = title.split(' · ');
  if (!tag) return '';
  return tag[0].toUpperCase() + tag.slice(1);
}

export function thoughtLabel(entry: ActivityEntry, next?: ActivityEntry) {
  if (!next) return 'Thought';
  const seconds = Math.round((next.at - entry.at) / 1000);
  if (seconds < 1) return 'Thought';
  if (seconds < 60) return `Thought for ${seconds}s`;
  return `Thought for ${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

export function needsAttention(row: ActivityRow): boolean {
  return row.entry.status === 'running' || row.entry.status === 'error' || row.children.some(needsAttention);
}

function parseInput(args: string): Record<string, unknown> {
  if (!args.trim().startsWith('{')) return {};
  try {
    const value: unknown = JSON.parse(args);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch (error) {
    // Partial tool calls can end in the middle of a JSON string.
    if (!(error instanceof SyntaxError)) throw error;
  }
  return {};
}

function text(value: unknown): string {
  if (value == null) return '';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function parts(entry: ActivityEntry) {
  const split = entry.body.indexOf('\n→ ');
  if (split >= 0) return { args: entry.body.slice(0, split), result: entry.body.slice(split + 3) };
  if (entry.toolCallId) return { args: entry.body, result: '' };
  return { args: '', result: entry.body };
}

function filePath(input: Record<string, unknown>) {
  return text(input.path ?? input.file_path ?? input.filePath);
}

export function editedPaths(feed: ActivityEntry[]) {
  const paths = new Set<string>();
  for (const entry of feed) {
    if (!isFileChange(entry) || entry.status !== 'ok') continue;
    const path = filePath(entry.input ?? parseInput(parts(entry).args));
    if (path) paths.add(path);
  }
  return paths.size;
}

function fileAction(entry: ActivityEntry) {
  const write = entry.title.toLowerCase() === 'write';
  if (write) {
    if (entry.status === 'error') return 'Write failed';
    if (entry.status === 'running') return 'Writing file';
    return 'Wrote file';
  }
  if (entry.status === 'error') return 'Edit failed';
  if (entry.status === 'running') return 'Editing file';
  return 'Edited file';
}

function fileRange(input: Record<string, unknown>) {
  const lines = input.line_range ?? input.lineRange ?? input.lines;
  const limit = input.limit ?? input.length ?? input.num_lines ?? input.numLines;
  const labels = [];
  if (lines != null) labels.push(`lines ${text(lines)}`);
  else if (input.offset != null) labels.push(`offset ${text(input.offset)}`);
  if (limit != null) labels.push(`limit ${text(limit)}`);
  return labels.join(' · ');
}

function questionLabel(value: unknown) {
  if (value && typeof value === 'object' && 'question' in value) return text(value.question);
  return text(value);
}

export function toolSummary(entry: ActivityEntry) {
  const { args, result } = parts(entry);
  const input = entry.input ?? parseInput(args);
  const tool = entry.title.toLowerCase();
  const summary = { title: entry.title, result, command: '', snippet: '', range: '', questions: [] as string[], replacements: [] as ReturnType<typeof fileReplacements> };
  if (isShellTool(tool)) {
    summary.title = shellLabel(input, entry.status);
    summary.command = text(input.command ?? input.cmd ?? args);
  } else if (isFileChange(entry) || tool === 'read') {
    summary.snippet = filePath(input) || 'unknown path';
    summary.range = fileRange(input);
    if (isFileChange(entry)) {
      summary.title = fileAction(entry);
      summary.replacements = fileReplacements(input);
    }
  } else if (/^(grep|find|ls|glob)$/.test(tool)) {
    summary.snippet = [text(input.pattern ?? input.query ?? input.name), filePath(input) || text(input.directory ?? input.cwd)].filter(Boolean).join(' · ');
  } else if (/^(companion_ask_user|jar_ask)$/.test(tool)) {
    const raw = input.questions ?? input.question ?? input.prompt;
    if (Array.isArray(raw)) summary.questions = raw.map(questionLabel);
    else if (raw != null) summary.questions = [questionLabel(raw)];
  } else {
    summary.snippet = Object.entries(input).slice(0, 8).map(([key, value]) => `${key}: ${text(value).slice(0, 120)}`).join('\n') || args.slice(0, 160);
  }
  return summary;
}

export function fileChangeDetail(entry: ActivityEntry): FileChangeDetail {
  const summary = toolSummary(entry);
  return {
    title: summary.title,
    snippet: summary.snippet,
    result: summary.result,
    isWrite: entry.title.toLowerCase() === 'write',
    patches: summary.replacements.map(replacement => replacementDiff(replacement.before, replacement.after))
  };
}
