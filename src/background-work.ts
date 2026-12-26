import type { BackgroundWork, BackgroundWorkItem } from './protocol.js';

const MAX_OUTPUT_LENGTH = 12_000;
const MAX_CHANGED_FILES = 50;
type Item = BackgroundWorkItem & { state: string };
type OutputRequest = { kind: 'start' } | { kind: 'shell' | 'agent'; id: string; append: boolean };
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};

const boundedText = (value: unknown, max: number) => typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : undefined;
const timestamp = (value: unknown) => {
  let time = NaN;
  if (typeof value === 'string') time = Date.parse(value);
  else if (typeof value === 'number') time = value < 1e12 ? value * 1000 : value;
  return Number.isFinite(time) && time > 0 ? time : undefined;
};

/** Facts a report states about the work itself, bounded. Absent ones are left out. */
function reportedFacts(value: Record<string, unknown>): Partial<Item> {
  const facts: Partial<Item> = {};
  if (typeof value.exitCode === 'number' && Number.isInteger(value.exitCode)) facts.exitCode = value.exitCode;
  const endedAt = timestamp(value.endedAt);
  if (endedAt !== undefined) facts.endedAt = endedAt;
  for (const [key, max] of [['role', 40], ['model', 80], ['activity', 160], ['error', 300]] as const) {
    const text = boundedText(value[key], max);
    if (text) facts[key] = text;
  }
  const changed = Array.isArray(value.filesEdited) ? value.filesEdited : value.changed;
  if (Array.isArray(changed)) {
    const paths = changed.filter((path): path is string => typeof path === 'string' && path.length > 0 && path.length <= 1024);
    if (paths.length) facts.changed = paths.slice(0, MAX_CHANGED_FILES);
  }
  return facts;
}

/** Observe structured Jar results, never infer process liveness from transcript text. */
export class BackgroundWorkTracker {
  private shells = new Map<string, Item>();
  private agents = new Map<string, Item>();
  private pendingOutput = new Map<string, OutputRequest>();

  constructor(private readonly now: () => number = Date.now) {}

  beginOutputRequest(callId: string, tool: string, args: unknown) {
    const action = object(args);
    const toolName = tool.split(/[._]/).slice(-2).join('_');
    if (toolName === 'jar_shell' && action.action === 'output') {
      const id = typeof action.id === 'string' ? action.id
        : typeof action.jobId === 'string' ? action.jobId
        : Array.isArray(action.ids) && action.ids.length === 1 && typeof action.ids[0] === 'string' ? action.ids[0] : undefined;
      if (id && this.shells.has(id)) {
        this.pendingOutput.set(callId, { kind: 'shell', id, append: action.all !== true });
      }
    } else if (toolName === 'jar_subagent' && action.action === 'report' && typeof action.agent === 'string' && this.agents.has(action.agent)) {
      this.pendingOutput.set(callId, { kind: 'agent', id: action.agent, append: false });
    } else if (toolName === 'jar_shell' && action.action === 'start') {
      // The start reply names the job; verify its ID against the returned job snapshot.
      this.pendingOutput.set(callId, { kind: 'start' });
    }
  }

  finishOutputRequest(callId: string, result: unknown, isError: boolean) {
    const request = this.pendingOutput.get(callId);
    this.pendingOutput.delete(callId);
    if (!request || isError) return;
    const resultValue = object(result);
    const content = resultValue.content;
    if (!Array.isArray(content)) return;
    const text = content.flatMap(part => {
      const value = object(part);
      if (value.type === 'text' && typeof value.text === 'string') return [value.text];
      return [];
    }).join('\n');
    if (!text.trim()) return;
    if (request.kind === 'start') {
      this.captureShellStart(text, object(resultValue.details));
      return;
    }
    if (request.kind === 'agent') {
      const agent = this.agents.get(request.id);
      // A report opens with its facts and conclusion, so keep its start; a log matters at its end.
      if (agent) agent.output = text.slice(0, MAX_OUTPUT_LENGTH);
      return;
    }
    const shell = this.shells.get(request.id);
    if (!shell) return;
    let output = text;
    if (text.startsWith(`${request.id} · `)) output = this.afterHeader(text);
    if (!output.trim()) return;
    if (request.append && shell.output) {
      const previous = shell.output.replace(/\n$/, '');
      shell.output = `${previous}\n${output}`.slice(-MAX_OUTPUT_LENGTH);
    } else {
      shell.output = output.slice(-MAX_OUTPUT_LENGTH);
    }
  }

  private afterHeader(text: string) {
    const newline = text.indexOf('\n');
    if (newline < 0) return '';
    return text.slice(newline + 1);
  }

  private captureShellStart(text: string, details: Record<string, unknown>) {
    const id = text.match(/^(?:Started )?(\S+) · /)?.[1];
    if (!id || !Array.isArray(details.jobs)) return;
    const job = details.jobs.map(object).find(item => item.id === id);
    if (!job) return;
    this.upsert(this.shells, job, 'status');
    const shell = this.shells.get(id);
    const output = this.readOutput(job) ?? this.afterHeader(text);
    if (shell && output.trim()) shell.output = output.slice(-MAX_OUTPUT_LENGTH);
  }

  ingest(tool: string, value: unknown) {
    const details = object(value);
    const name = tool.split(/[._]/).slice(-2).join('_');
    if ((name === 'jar_shell' || tool === 'pi-jar.shell') && Array.isArray(details.jobs)) {
      const ids = new Set(details.jobs.map(job => object(job).id));
      for (const job of details.jobs) this.upsert(this.shells, job, 'status');
      for (const [id, item] of this.shells) if (!ids.has(id) && item.state === 'running') this.update(this.shells, id, 'stopped');
    }
    if (name === 'jar_delegate' && Array.isArray(details.runs)) {
      for (const raw of details.runs) {
        const run = object(raw);
        this.upsert(this.agents, { ...run, id: run.key ?? `delegate-${details.batch}-${run.index}` }, 'state');
      }
    }
    if (name === 'jar_subagent' && typeof details.key === 'string') {
      if (details.state) this.upsert(this.agents, details, 'state');
      else if (details.status === 'accepted' && details.action === 'resume') this.update(this.agents, details.key, 'working');
    }
    if (tool === 'pi-jar.shell' && Array.isArray(details.events)) {
      for (const event of details.events) this.upsert(this.shells, event, 'status');
    }
    if (tool === 'pi-jar.subagent' && Array.isArray(details.events)) {
      const summarized = new Set<string>();
      for (const raw of details.events) {
        const event = object(raw);
        if (typeof event.key !== 'string') continue;
        const report = object(event.report);
        if (report.state) this.upsert(this.agents, { ...report, key: event.key }, 'state');
        else if (typeof event.turn === 'number') this.update(this.agents, event.key, 'idle');
        else if (event.status === 'completed') {
          const state = event.action === 'resume' ? 'working' : event.action === 'stop' ? 'stopped' : event.action === 'pause' ? 'paused' : undefined;
          if (state) this.update(this.agents, event.key, state);
        }
        const agent = this.agents.get(event.key);
        const output = this.readOutput(report) ?? (typeof event.summary === 'string' ? event.summary : undefined);
        if (agent && output?.trim()) agent.output = output.slice(-MAX_OUTPUT_LENGTH);
        else if (typeof event.turn === 'number') summarized.add(event.key);
      }
      if (summarized.size) this.captureSubagentMessage(details.messageContent, summarized);
    }
  }

  private captureSubagentMessage(value: unknown, summarized: ReadonlySet<string>) {
    const message = typeof value === 'string' ? value
      : Array.isArray(value) ? value.flatMap(part => {
        const block = object(part);
        return block.type === 'text' && typeof block.text === 'string' ? [block.text] : [];
      }).join('\n') : '';
    for (const block of message.split(/\n\s*\n/)) {
      const separator = block.indexOf(' · ');
      if (separator < 1) continue;
      const id = block.slice(0, separator);
      if (!summarized.has(id)) continue;
      const agent = this.agents.get(id);
      const output = this.afterHeader(block);
      if (!agent || !output.startsWith('summary: ')) continue;
      const report = output.slice('summary: '.length);
      if (report.trim() && !report.startsWith('(no report)')) agent.output = report.slice(-MAX_OUTPUT_LENGTH);
    }
  }

  private upsert(items: Map<string, Item>, raw: unknown, field: string) {
    const value = object(raw);
    const id = value.key ?? value.id;
    if (typeof id !== 'string' || typeof value[field] !== 'string') return;
    const previous = items.get(id);
    const state = value[field] as string;
    const reported = timestamp(value.startedAt);
    // Without a source timestamp, measure from the first active report, not popup opening.
    const activeStates = ['running', 'working', 'queued'];
    let startedAt = previous?.startedAt;
    if (reported !== undefined) {
      startedAt = reported;
    } else if (activeStates.includes(state) && (!previous || !activeStates.includes(previous.state))) {
      startedAt = this.now();
    }
    const output = this.readOutput(value) ?? previous?.output;
    const active = activeStates.includes(state);
    const item: Item = {
      ...previous,
      ...reportedFacts(value),
      id,
      name: typeof value.name === 'string' ? value.name.slice(0, 120) : previous?.name ?? id,
      state
    };
    if (active) {
      // A resumed task has no outcome yet.
      delete item.endedAt;
      delete item.exitCode;
      delete item.error;
    } else {
      delete item.activity;
      if (previous && activeStates.includes(previous.state)) item.endedAt ??= this.now();
    }
    if (startedAt !== undefined) item.startedAt = startedAt;
    if (output !== undefined) item.output = output.slice(-MAX_OUTPUT_LENGTH);
    items.set(id, item);
  }

  private readOutput(value: Record<string, unknown>): string | undefined {
    const output = typeof value.output === 'string' ? value.output
      : typeof value.summary === 'string' ? value.summary : undefined;
    const stdout = typeof value.stdout === 'string' ? value.stdout : undefined;
    const stderr = typeof value.stderr === 'string' ? value.stderr : undefined;
    if (output !== undefined) return output;
    if (stdout === undefined && stderr === undefined) return undefined;
    const streams: string[] = [];
    if (stdout !== undefined) streams.push(`stdout:\n${stdout}`);
    if (stderr !== undefined) streams.push(`stderr:\n${stderr}`);
    return streams.join('\n');
  }

  private update(items: Map<string, Item>, id: string, state: string) {
    this.upsert(items, { id, state }, 'state');
  }

  snapshot(): BackgroundWork {
    return {
      shells: [...this.shells.values()].map(item => ({ ...item })),
      agents: [...this.agents.values()].map(item => ({ ...item }))
    };
  }
}
