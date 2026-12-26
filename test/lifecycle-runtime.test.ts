import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import ts from 'typescript';

// Execute the real extension and bridge with an in-memory transport and daemon spy.
const dataModule = (source: string) => 'data:text/javascript;base64,' + Buffer.from(source).toString('base64');
const state = { probes: 0, sockets: [] as any[], deferProbe: false, resolveProbe: undefined as (() => void) | undefined };
(globalThis as any).__companionLifecycleTest = state;
const daemon = dataModule(`
  export function adminHttpUrl() { return 'http://localhost:43721'; }
  export async function ensureDaemon() {
    const state = globalThis.__companionLifecycleTest;
    state.probes++;
    if (state.deferProbe) return new Promise(resolve => { state.resolveProbe = () => resolve(true); });
    return true;
  }
`);
const socket = dataModule(`
  import { EventEmitter } from 'node:events';
  export default class Socket extends EventEmitter {
    static OPEN = 1;
    readyState = 0;
    frames = [];
    constructor(url) { super(); this.url = url; globalThis.__companionLifecycleTest.sockets.push(this); }
    send(frame) { this.frames.push(JSON.parse(frame)); }
    close() { this.readyState = 3; this.emit('close'); }
  }
`);
const transpile = (path: string) => ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }
}).outputText;
const ask = new URL('../src/ask.ts', import.meta.url).href;
const bridge = dataModule(transpile('../src/bridge.ts')
  .replace('from "ws"', `from ${JSON.stringify(socket)}`)
  .replace('from "./ask.js"', `from ${JSON.stringify(ask)}`)
  .replace('from "./daemon.js"', `from ${JSON.stringify(daemon)}`)
  .replace('from "./telemetry.js"', `from ${JSON.stringify(new URL('../src/telemetry.ts', import.meta.url).href)}`)
  .replace('from "./popup.js"', `from ${JSON.stringify(new URL('../src/popup.ts', import.meta.url).href)}`)
  .replace('from "./background-work.js"', `from ${JSON.stringify(new URL('../src/background-work.ts', import.meta.url).href)}`)
  .replace('from "./git-changes.js"', `from ${JSON.stringify(new URL('../src/git-changes.ts', import.meta.url).href)}`)
  .replace('from "./session-changes.js"', `from ${JSON.stringify(new URL('../src/session-changes.ts', import.meta.url).href)}`)
  .replace('from "./session-tasks.js"', `from ${JSON.stringify(new URL('../src/session-tasks.ts', import.meta.url).href)}`)
  .replace('from "./submissions.ts"', `from ${JSON.stringify(new URL('../src/submissions.ts', import.meta.url).href)}`)
  .replace('from "./model-catalog.ts"', `from ${JSON.stringify(new URL('../src/model-catalog.ts', import.meta.url).href)}`)
  .replace('from "./remote-commands.ts"', `from ${JSON.stringify(new URL('../src/remote-commands.ts', import.meta.url).href)}`)
  .replace('from "./title.js"', `from ${JSON.stringify(new URL('../src/title.ts', import.meta.url).href)}`));
const extension = dataModule(transpile('../src/index.ts')
  .replace('from "typebox"', `from ${JSON.stringify(import.meta.resolve('typebox'))}`)
  .replace('from "./ask.js"', `from ${JSON.stringify(ask)}`)
  .replace('from "./bridge.js"', `from ${JSON.stringify(bridge)}`)
  .replace('from "./daemon.js"', `from ${JSON.stringify(daemon)}`)
  .replace('from "./remote-commands.ts"', `from ${JSON.stringify(new URL('../src/remote-commands.ts', import.meta.url).href)}`)
  .replace('from "./automation.ts"', `from ${JSON.stringify(new URL('../src/automation.ts', import.meta.url).href)}`)
  .replace('from "./compaction.ts"', `from ${JSON.stringify(new URL('../src/compaction.ts', import.meta.url).href)}`)
  .replace('from "./tool-images.ts"', `from ${JSON.stringify(new URL('../src/tool-images.ts', import.meta.url).href)}`)
  .replace('from "./tool-progress.ts"', `from ${JSON.stringify(new URL('../src/tool-progress.ts', import.meta.url).href)}`)
  .replace('from "./goal-activity.ts"', `from ${JSON.stringify(new URL('../src/goal-activity.ts', import.meta.url).href)}`)
  .replace('from "./provider-status.ts"', `from ${JSON.stringify(new URL('../src/provider-status.ts', import.meta.url).href)}`));

const nextTurn = () => new Promise(resolve => setImmediate(resolve));

test('task projection is cached by session and branch leaf, not replayed on idle refresh', async () => {
  const { CompanionBridge } = await import(bridge);
  const entries: any[] = [];
  let reads = 0, sessionId = 'first';
  let leafId: string | null = null;
  const instance = new CompanionBridge({ getSessionName: () => 'Task cache', getCommands: () => [] } as any);
  instance.setContext({ cwd: '/project', sessionManager: {
    getSessionId: () => sessionId, getLeafId: () => leafId,
    getBranch: () => { reads++; return entries; }
  } } as any);
  try {
    const initialReads = reads;
    instance.refreshMetadata();
    instance.refreshMetadata();
    assert.equal(reads, initialReads, 'unchanged leaf reuses the task projection');
    entries.push({ type: 'custom', customType: 'pi-jar.task', data: { v: 1, op: 'add', id: 'task', title: 'Review' } });
    leafId = 'new-leaf';
    instance.refreshMetadata();
    assert.equal(reads, initialReads + 1);
    assert.equal((instance as any).snapshot.tasks[0].title, 'Review');
    sessionId = 'second';
    entries.length = 0;
    instance.refreshMetadata();
    assert.equal(reads, initialReads + 2, 'same leaf in another session cannot reuse old tasks');
    assert.deepEqual((instance as any).snapshot.tasks, []);
  } finally { instance.close(); }
});

test('custom popup frames and input round-trip through the live bridge transport', async () => {
  const { CompanionBridge } = await import(bridge);
  const previousProbes = state.probes;
  const previousSockets = state.sockets.length;
  let component: any;
  let text = 'initial';
  const ui: any = {
    select: async () => undefined, confirm: async () => false, input: async () => undefined,
    custom: (factory: any) => new Promise(resolve => {
      Promise.resolve(factory({ requestRender() { component?.render(80); } }, {}, {}, resolve)).then(value => {
        component = value;
        component.render(80);
      });
    })
  };
  const instance = new CompanionBridge({ getSessionName: () => undefined, getCommands: () => [] } as any);
  instance.setContext({ cwd: '/project/demo', hasUI: true, isIdle: () => true, ui } as any);
  instance.setRemoteEnabled(true);
  instance.activate();
  await instance.connect();
  const socket = state.sockets.at(-1);
  socket.readyState = 1;
  socket.emit('open');
  try {
    const answer = ui.custom((_tui: any, _theme: any, _keys: any, done: any) => ({
      invalidate() {}, render: () => [text],
      handleInput(data: string) { if (data === '\x1b') done({ kind: 'cancel' }); else text = data; }
    }));
    await nextTurn();
    const frame = socket.frames.findLast((frame: any) => frame.session?.popups?.length)?.session.popups[0];
    assert.deepEqual(frame.lines, ['initial']);
    socket.emit('message', JSON.stringify({ type: 'command', command: { type: 'popup_input', popupId: frame.id, data: 'remote' } }));
    await nextTurn();
    assert.equal(text, 'remote');
    socket.emit('message', JSON.stringify({ type: 'command', command: { type: 'popup_close', popupId: frame.id } }));
    assert.deepEqual(await answer, { kind: 'cancel' });
    assert.deepEqual(socket.frames.at(-1).session.popups, []);
  } finally {
    instance.close();
    state.probes = previousProbes;
    state.sockets.splice(previousSockets);
  }
});

test('daemon-owned RPC automation can ask without activating a companion bridge', async () => {
  const { default: install } = await import(extension);
  const tools: Record<string, any> = {};
  install({ events: { on: () => {} }, on: () => {}, registerCommand: () => {}, registerTool: (tool: any) => { tools[tool.name] = tool; } });
  const original = process.env.PI_COMPANION_AUTOMATION_RUN_ID;
  const sockets = state.sockets.length, probes = state.probes;
  const dialogs: string[] = [];
  const ctx = { mode: 'rpc', ui: {
    select: async (title: string) => { dialogs.push(title); return 'Ship'; },
    confirm: async (_title: string, message: string) => message.includes('One'),
    input: async (title: string) => { dialogs.push(title); return 'Custom'; }
  } };
  try {
    process.env.PI_COMPANION_AUTOMATION_RUN_ID = 'run-123';
    const result = await tools.companion_ask_user.execute('tool', { questions: [
      { question: 'Release?', options: ['Ship', 'Wait'] },
      { question: 'Targets?', options: ['One', 'Two'], multiSelect: true, allowCustom: false },
      { question: 'Notes?' }
    ] }, undefined, undefined, ctx);
    assert.equal(Object.values(result.details.answers).flat().join(','), 'Ship,One,Custom');
    assert.equal(state.sockets.length, sockets);
    assert.equal(state.probes, probes);
    delete process.env.PI_COMPANION_AUTOMATION_RUN_ID;
    const inactive = await tools.companion_ask_user.execute('tool', { question: 'Release?' }, undefined, undefined, ctx);
    assert.match(inactive.content[0].text, /not enabled/);
  } finally {
    if (original === undefined) delete process.env.PI_COMPANION_AUTOMATION_RUN_ID; else process.env.PI_COMPANION_AUTOMATION_RUN_ID = original;
  }
});

async function sharedLifecycleSession() {
  const socketCount = state.sockets.length;
  const probeCount = state.probes;
  (globalThis as any).__companionLifecycleTest = state;
  const { default: install } = await import(extension);
  const events: Record<string, (event: any, ctx: any) => any> = {};
  const commands: Record<string, any> = {};
  const bus: Record<string, (value: unknown) => void> = {};
  const compactions: any[] = [];
  const submissions: Array<{ text: string; options: any }> = [];
  const modelChanges: any[] = [];
  const availableModels = [{ id: 'gpt-test', provider: 'openai-codex', name: 'GPT Test' }];
  let idle = true;
  const ctx: any = {
    cwd: '/project/demo', hasUI: true, isIdle: () => idle, compact: (options: any) => compactions.push(options),
    modelRegistry: { getAvailable: () => availableModels },
    ui: { notify() {}, select: async () => undefined, confirm: async () => false,
      input: async () => undefined, custom: async () => undefined, setStatus() {} }
  };
  install({
    getSessionName: () => undefined, getCommands: () => [{ name: "plan", source: "extension" }, { name: "goal", source: "extension" }], appendEntry() {},
    setModel: async (model: any) => { modelChanges.push(model); ctx.model = model; return true; },
    events: { on(name: string, fn: (value: unknown) => void) { bus[name] = fn; }, emit() {} },
    on: (name: string, handler: any) => { events[name] = handler; },
    registerCommand: (name: string, command: any) => { commands[name] = command; },
    registerTool() {},
    sendUserMessage: async (text: string, options: any) => {
      if (!idle && !options?.deliverAs) throw new Error('Busy submissions require deliverAs');
      submissions.push({ text, options });
    }
  });
  events.session_start({}, ctx);
  await commands.companion.handler('', ctx);
  await nextTurn();
  const socket = state.sockets.at(-1);
  socket.readyState = 1;
  socket.emit('open');
  return {
    events, ctx, socket, submissions, bus, compactions, modelChanges, availableModels,
    setIdle(value: boolean) { idle = value; },
    close() {
      events.session_shutdown({}, ctx);
      state.sockets.splice(socketCount);
      state.probes = probeCount;
    }
  };
}

test('session stays active through startup, retry and queued work until settlement', async () => {
  const app = await sharedLifecycleSession();
  try {
    app.setIdle(false);
    assert.ok(app.events.before_agent_start, 'startup has a busy-status handler');
    app.events.before_agent_start({ messageType: 'user', prompt: 'Review' }, app.ctx);
    assert.equal(app.socket.frames.at(-1).session.status, 'active');
    app.events.agent_start({}, app.ctx);
    app.events.agent_end({ messages: [] }, app.ctx);
    assert.equal(app.socket.frames.findLast((frame: any) => frame.session?.status).session.status, 'active');
    assert.equal(app.socket.frames.at(-1).event, 'agent.end', 'low-level activity remains visible');
    app.events.agent_start({}, app.ctx);
    app.events.agent_end({ messages: [] }, app.ctx);
    assert.equal(app.socket.frames.findLast((frame: any) => frame.session?.status).session.status, 'active');
    app.setIdle(true);
    app.events.agent_settled({ aborted: false }, app.ctx);
    assert.equal(app.socket.frames.findLast((frame: any) => frame.session?.status).session.status, 'idle');
    assert.deepEqual(app.socket.frames.at(-1), { type: 'event', event: 'agent.settled', payload: { aborted: false } });
    app.setIdle(false);
    app.events.before_agent_start({ messageType: 'custom', message: {} }, app.ctx);
    assert.equal(app.socket.frames.at(-1).session.status, 'active');
    app.setIdle(true);
    app.events.agent_settled({ aborted: true }, app.ctx);
    assert.equal(app.socket.frames.findLast((frame: any) => frame.session?.status).session.status, 'idle', 'aborted runs settle too');
    assert.deepEqual(app.socket.frames.at(-1).payload, { aborted: true });
  } finally { app.close(); }
});

for (const command of [
  { type: 'prompt', text: 'Review changes', expected: 'Review changes', delivery: 'followUp' },
  { type: 'plan', text: 'Review changes', expected: '/plan Review changes', delivery: 'followUp' },
  { type: 'plan', text: '  ', expected: '/plan', delivery: 'followUp' },
  { type: 'steer', text: 'Focus on auth', expected: 'Focus on auth', delivery: 'steer' }
]) {
  test(`remote ${command.type} (${JSON.stringify(command.text)}) submits safely while idle or starting`, async () => {
    const app = await sharedLifecycleSession();
    try {
      for (const idle of [true, false]) {
        app.setIdle(idle);
        app.socket.emit('message', JSON.stringify({ type: 'command', command }));
        await nextTurn();
      }
      if (command.type === "plan") assert.ok(app.submissions.every(submission => submission.options.expandPromptTemplates));
      assert.deepEqual(app.submissions.map(submission => ({ text: submission.text, delivery: submission.options?.deliverAs })), [
        { text: command.expected, delivery: command.delivery },
        { text: command.expected, delivery: command.delivery }
      ]);
      assert.equal(app.socket.frames.some((frame: any) => frame.type === 'error'), false);
    } finally { app.close(); }
  });
}

test('daemon starts privately and remote-control alone shares with safe session resets', async () => {
  const { default: install } = await import(extension);
  const events: Record<string, (event: any, ctx: any) => any> = {};
  const commands: Record<string, any> = {};
  const tools: Record<string, any> = {};
  const notices: string[] = [];
  let prompts = 0;
  let sessionName: string | undefined = 'Workspace polish';
  const bus: Record<string, (data: any) => void> = {};
  const branch: any[] = [];
  const ctx = {
    cwd: '/project/demo', hasUI: true, isIdle: () => true,
    sessionManager: { getBranch: () => branch, getEntries: () => branch },
    model: { id: 'initial-model' } as { id: string } | undefined, thinkingLevel: 'medium' as string | undefined,
    ui: {
      notify: (message: string) => notices.push(message),
      select: async () => undefined, confirm: async () => false,
      input: async () => undefined, custom: async () => undefined,
      setStatus: (_key: string, _value: string | undefined) => {}
    }
  };
  const originalSelect = ctx.ui.select;
  const originalStatus = ctx.ui.setStatus;
  install({
    getSessionName: () => sessionName,
    appendEntry: (customType: string, data: unknown) => { branch.push({ type: 'custom', customType, data }); },
    events: { on: (channel: string, fn: any) => { bus[channel] = fn; }, emit: () => {} },
    sendUserMessage: async () => { prompts++; },
    on: (name: string, fn: any) => { events[name] = fn; },
    registerCommand: (name: string, command: any) => { commands[name] = command; },
    registerTool: (tool: any) => { tools[tool.name] = tool; }
  });
  events.session_start({}, ctx);
  events.agent_start({}, ctx);
  events.agent_end({}, ctx);
  events.model_select({}, ctx);
  await commands.companion.handler('off', ctx);
  await nextTurn();
  assert.equal(state.probes, 1, 'session startup checks the daemon independently of sharing');
  assert.equal(state.sockets.length, 0);
  assert.equal(ctx.ui.select, originalSelect, 'dialog wrappers are deferred too');

  await commands['remote-control'].handler('', ctx);
  await nextTurn();
  assert.ok(state.probes > 1);
  assert.equal(state.sockets.length, 1);
  const live = state.sockets[0];
  live.readyState = 1;
  live.emit('open');
  assert.equal(live.frames[0].session.remoteEnabled, true);
  assert.equal(live.frames[0].session.shortTitle, 'Workspace polish', 'existing Pi names survive session startup');
  assert.equal(live.frames[0].session.name, 'Workspace polish');
  assert.notEqual(ctx.ui.select, originalSelect);
  ctx.model = { id: 'new-model' };
  ctx.thinkingLevel = 'high';
  events.model_select({}, ctx);
  assert.equal(live.frames.at(-1).session.mainModel, 'new-model');
  assert.equal(live.frames.at(-1).session.effort, 'high');
  ctx.cwd = '/project/moved';
  events.thinking_level_select({}, ctx);
  assert.equal(live.frames.at(-1).session.cwd, '/project/moved');
  sessionName = undefined;
  events.session_info_changed({}, ctx);
  assert.equal(live.frames.at(-1).session.name, null, 'cleared titles do not stick in the browser');
  assert.equal(live.frames.at(-1).session.shortTitle, 'moved');
  bus['companion:telemetry']({ source: 'quota-extension', providers: [{ provider: 'codex', weekly: { usedPercent: 25 } }] });
  assert.equal(live.frames.at(-1).session.telemetry.providers[0].weekly.usedPercent, 25);
  bus['session:usage']({ source: 'other-footer', cost: { amount: 1.25 }, context: { percent: 40 } });
  assert.equal(live.frames.at(-1).session.telemetry.cost.amount, 1.25);
  assert.equal(live.frames.at(-1).session.telemetry.providers[0].provider, 'codex');
  const beforeWrongSession = live.frames.length;
  bus['companion:telemetry']({ sessionId: 'some-other-session', cost: 999 });
  assert.equal(live.frames.length, beforeWrongSession);
  ctx.ui.setStatus('another-footer', 'ctx 51% | cost $2.50');
  sessionName = 'Auto refreshed while idle';
  ctx.cwd = '/project/idle-move';
  ctx.model = { id: 'idle-model' };
  ctx.thinkingLevel = 'low';
  await new Promise(resolve => setTimeout(resolve, 1100));
  const refreshed = live.frames.at(-1).session;
  assert.equal(refreshed.name, sessionName);
  assert.equal(refreshed.cwd, ctx.cwd);
  assert.equal(refreshed.mainModel, 'idle-model');
  assert.equal(refreshed.effort, 'low');
  assert.equal(refreshed.telemetry.cost.amount, 2.5);
  assert.equal(refreshed.telemetry.context, undefined, 'switching models invalidates old extension context estimates');
  ctx.ui.setStatus('another-footer', 'ctx 51% | cost $2.50');
  await new Promise(resolve => setTimeout(resolve, 1100));
  assert.equal(live.frames.at(-1).session.telemetry.context.percent, 51);
  events.session_compact({}, ctx);
  assert.equal(live.frames.at(-1).session.telemetry.context, undefined, 'compaction clears fallback context when native usage is unavailable');
  assert.equal(live.frames.at(-1).session.telemetry.cost.amount, 2.5);
  ctx.model = undefined;
  ctx.thinkingLevel = undefined;
  events.model_select({}, ctx);
  assert.equal(live.frames.at(-1).session.mainModel, null, 'missing models explicitly clear browser metadata');
  assert.equal(live.frames.at(-1).session.effort, null, 'missing effort explicitly clears browser metadata');
  const unchanged = live.frames.length;
  await new Promise(resolve => setTimeout(resolve, 1100));
  assert.equal(live.frames.length, unchanged, 'unchanged idle metadata does not flood the transport');
  await commands.companion.handler('', ctx);
  assert.equal(state.sockets.length, 1, 'repeated activation does not duplicate sockets');

  events.tool_execution_start({ toolCallId: 'shell-1', toolName: 'jar_shell', args: { action: 'start', command: 'long-running process' } }, ctx);
  const shellOutput = 'output'.repeat(500);
  const shellResult = `Started s1 · dev server · running\n${shellOutput}`;
  events.tool_execution_end({ toolCallId: 'shell-1', toolName: 'jar_shell', isError: false, result: {
    content: [{ type: 'text', text: shellResult }],
    details: { jobs: [{ id: 's1', name: 'dev server', status: 'running' }] }
  } }, ctx);
  const shells = live.frames.findLast((frame: any) => frame.session?.backgroundWork)?.session.backgroundWork.shells;
  assert.deepEqual(shells.map(({ startedAt, ...item }: any) => item), [{ id: 's1', name: 'dev server', state: 'running', output: shellOutput }]);
  assert.ok(Number.isFinite(shells[0].startedAt));
  assert.equal(live.frames.at(-1).payload.result, shellResult, 'shell output is not cut to the old 1200-character preview');
  events.tool_execution_update({ toolName: 'jar_delegate', partialResult: { details: {
    batch: 'a', runs: [{ index: 0, name: 'scout', state: 'working' }]
  } } }, ctx);
  assert.equal(live.frames.at(-1).session.backgroundWork.agents.length, 1);
  events.message_end({ message: {
    role: 'custom', customType: 'pi-jar.subagent',
    details: { events: [{ key: 'delegate-a-0', turn: 1 }] },
    content: [{ type: 'text', text: 'delegate-a-0 · scout · idle\nsummary: Agent finished successfully.' }]
  } }, ctx);
  assert.equal(live.frames.at(-1).session.backgroundWork.agents[0].state, 'idle');
  assert.equal(live.frames.at(-1).session.backgroundWork.agents[0].output, 'Agent finished successfully.');
  events.message_end({ message: { role: 'custom', customType: 'pi-jar.shell', details: { events: [{ id: 's1', status: 'exited' }] } } }, ctx);
  assert.equal(live.frames.at(-1).session.backgroundWork.shells[0].state, 'exited');

  const nativeTask = { id: 'native-task', title: 'Review changes', status: 'in_progress' };
  branch.push({ type: 'custom', customType: 'pi-jar.task', data: { v: 1, op: 'write', items: [nativeTask] } });
  events.tool_execution_end({ toolCallId: 'task-1', toolName: 'jar_todo', isError: false, result: { details: { items: [] } } }, ctx);
  assert.deepEqual(live.frames.findLast((frame: any) => frame.session?.tasks)?.session.tasks, [nativeTask], 'native task history is authoritative, not truncated tool previews');
  const externalTask = { id: 'external-task', title: 'Run checks', status: 'completed' };
  bus['companion:tasks']({ items: [externalTask] });
  assert.deepEqual(live.frames.at(-1).session.tasks, [externalTask]);
  assert.equal(branch.at(-1).customType, 'companion.tasks', 'compatible task snapshots persist on the active branch');
  const taskFrames = live.frames.length;
  bus['companion:tasks']({ items: [{ id: 'bad' }] });
  bus['companion:tasks']({ sessionId: 'another-session', items: [] });
  assert.equal(live.frames.length, taskFrames, 'malformed or mismatched snapshots cannot clear valid tasks');

  const probes = state.probes;
  await commands['remote-control'].handler('', ctx);
  assert.deepEqual(live.frames.at(-1).session, { remoteEnabled: false, status: 'stopped' });
  assert.equal(live.readyState, 3, 'remote off closes the daemon channel so local UI ends the session too');
  assert.equal(ctx.ui.select, originalSelect, 'remote off restores local dialogs');
  assert.equal(ctx.ui.setStatus, originalStatus, 'remote off restores extension status producers');
  live.emit('message', JSON.stringify({ type: 'command', command: { type: 'prompt', text: 'stale control' } }));
  await new Promise(resolve => setTimeout(resolve, 1100));
  assert.equal(prompts, 0, 'retired transport cannot execute queued controls');
  assert.equal(state.probes, probes);
  assert.equal(state.sockets.length, 1, 'disabled sharing never reconnects itself');
  await commands['remote-control'].handler('', ctx);
  await nextTurn();
  const resumed = state.sockets[1];
  resumed.readyState = 1;
  resumed.emit('open');
  assert.equal(resumed.frames[0].session.remoteEnabled, true);
  assert.equal(resumed.frames[0].session.status, 'idle');
  assert.notEqual(ctx.ui.select, originalSelect);
  live.emit('close');
  assert.equal(state.sockets.length, 2, 'stale close cannot replace the resumed channel');
  await commands.companion.handler('off', ctx);
  assert.equal(resumed.readyState, 3, '/companion off has the same end-sharing semantics');
  events.session_start({}, ctx);
  assert.equal(ctx.ui.select, originalSelect, 'switch restores terminal dialogs');
  events.agent_start({}, ctx);
  await nextTurn();
  assert.ok(state.probes > probes, 'new session checks daemon availability without inheriting sharing');
  assert.equal(state.sockets.length, 2);
  assert.equal(live.readyState, 3);
  state.deferProbe = true;
  const pendingEnable = commands.companion.handler('', ctx);
  await nextTurn();
  assert.ok(state.resolveProbe);
  await commands.companion.handler('off', ctx);
  state.deferProbe = false;
  state.resolveProbe();
  await pendingEnable;
  await nextTurn();
  assert.equal(state.sockets.length, 2, 'a late daemon probe cannot undo a newer sharing-off command');
  assert.equal(ctx.ui.select, originalSelect);
  events.session_shutdown({}, ctx);
  delete (globalThis as any).__companionLifecycleTest;
});

test('resume restores opt-in and stable identity, explicit off persists, and titles follow prompts and renames', async () => {
  (globalThis as any).__companionLifecycleTest = state;
  const { default: install } = await import(extension);
  const base = state.sockets.length;
  const history = new Map<string, any[]>([['session-one', []], ['session-two', []]]);
  const branches = new Map<string, any[]>([['session-one', []], ['session-two', []]]);
  let id = 'session-one';
  let name: string | undefined;
  const ctx: any = {
    cwd: '/project/demo', hasUI: true, isIdle: () => true,
    sessionManager: {
      getSessionId: () => id, getEntries: () => history.get(id), getBranch: () => branches.get(id)
    },
    ui: { notify() {}, select: async () => undefined, confirm: async () => false,
      input: async () => undefined, custom: async () => undefined, setStatus() {} }
  };
  function launch() {
    const events: Record<string, any> = {}, commands: Record<string, any> = {};
    install({
      getSessionName: () => name, getCommands: () => [],
      appendEntry: (customType: string, data: unknown) => history.get(id)!.push({ type: 'custom', customType, data }),
      events: { on() {}, emit() {} }, on: (key: string, fn: any) => { events[key] = fn; },
      registerCommand: (key: string, command: any) => { commands[key] = command; }, registerTool() {}
    });
    return { events, commands };
  }
  function open() {
    const socket = state.sockets.at(-1);
    socket.readyState = 1;
    socket.emit('open');
    return socket;
  }
  let app = launch();
  try {
    app.events.session_start({}, ctx);
    await nextTurn();
    assert.equal(state.sockets.length, base, 'a fresh session is private');
    app.events.input({ text: 'Fix login\n  redirect handling', source: 'interactive' }, ctx);
    await app.commands['remote-control'].handler('on', ctx);
    await nextTurn();
    const first = open();
    assert.ok(first.url.endsWith('/ws/bridge/session-one'));
    assert.equal(first.frames[0].session.id, 'session-one');
    assert.equal(first.frames[0].session.shortTitle, 'Fix login redirect handling');
    branches.set(id, [{ type: 'message', message: { role: 'user', content: [
      { type: 'image', data: 'ignored' }, { type: 'text', text: 'Fix login\n  redirect handling' }
    ] } }]);
    app.events.input({ text: 'Now run tests' }, ctx);
    name = 'Authentication repair';
    app.events.session_info_changed({ name }, ctx);
    assert.equal(first.frames.at(-1).session.shortTitle, name);
    name = undefined;
    app.events.session_info_changed({ name }, ctx);
    assert.equal(first.frames.at(-1).session.shortTitle, 'Fix login redirect handling');
    const originalBranch = branches.get(id)!;
    branches.set(id, [{ type: 'message', message: { role: 'user', content: 'Review authorization flow' } }]);
    app.events.session_tree({}, ctx);
    assert.equal(first.frames.at(-1).session.shortTitle, 'Review authorization flow');
    branches.set(id, originalBranch);
    app.events.session_tree({}, ctx);
    app.events.session_shutdown({}, ctx);

    // A new Pi process resumes the same saved session, not a new dashboard row.
    app = launch();
    app.events.session_start({}, ctx);
    await nextTurn();
    const resumed = open();
    assert.equal(state.sockets.length, base + 2);
    assert.equal(resumed.url, first.url);
    assert.equal(resumed.frames[0].session.shortTitle, 'Fix login redirect handling');
    assert.equal(history.get(id)!.length, 1, 'restoration does not append another opt-in');

    // Switching to a different session must not inherit remote control.
    id = 'session-two';
    // Forked history can contain the original opt-in, but it belongs to another ID.
    history.set(id, [...history.get('session-one')!]);
    app.events.session_start({}, ctx);
    await nextTurn();
    assert.equal(state.sockets.length, base + 2);
    branches.set(id, [{ type: 'message', message: { role: 'user', content: 'Investigate payments' } }]);
    await app.commands.companion.handler('', ctx);
    await nextTurn();
    const second = open();
    assert.ok(second.url.endsWith('/ws/bridge/session-two'));
    assert.equal(second.frames[0].session.shortTitle, 'Investigate payments');

    id = 'session-one';
    app.events.session_start({}, ctx);
    await nextTurn();
    assert.equal(open().url, first.url);
    await app.commands['remote-control'].handler('off', ctx);
    app.events.session_shutdown({}, ctx);
    app = launch();
    const before = state.sockets.length;
    app.events.session_start({}, ctx);
    await nextTurn();
    assert.equal(state.sockets.length, before, 'explicit off survives restart');
    await app.commands['remote-control'].handler('on', ctx);
    await nextTurn();
    assert.equal(open().url, first.url, 're-enabling still uses the same identity');
  } finally {
    app.events.session_shutdown({}, ctx);
    delete (globalThis as any).__companionLifecycleTest;
  }
});

test('model-written titles are saved once and reused on resume without another model call', async () => {
  (globalThis as any).__companionLifecycleTest = state;
  const { default: install } = await import(extension);
  const prompt = 'please look into why the checkout page sometimes double charges customers after a retry and fix it';
  const history: any[] = [];
  const branch = [{ type: 'message', message: { role: 'user', content: prompt } }];
  let calls = 0;
  const ctx: any = {
    cwd: '/project/shop', hasUI: true, isIdle: () => true, model: { id: 'm' },
    modelRegistry: { hasConfiguredAuth: () => true, complete: async () => { calls++; return { content: [{ type: 'text', text: 'Fix checkout double charges' }] }; } },
    sessionManager: { getSessionId: () => 'titled', getEntries: () => history, getBranch: () => branch },
    ui: { notify() {}, select: async () => undefined, confirm: async () => false,
      input: async () => undefined, custom: async () => undefined, setStatus() {} }
  };
  function launch() {
    const events: Record<string, any> = {}, commands: Record<string, any> = {};
    install({
      getSessionName: () => undefined, getCommands: () => [],
      appendEntry: (customType: string, data: unknown) => history.push({ type: 'custom', customType, data }),
      events: { on() {}, emit() {} }, on: (key: string, fn: any) => { events[key] = fn; },
      registerCommand: (key: string, command: any) => { commands[key] = command; }, registerTool() {}
    });
    return { events, commands };
  }
  let app = launch();
  try {
    app.events.session_start({}, ctx);
    await app.commands['remote-control'].handler('on', ctx);
    for (let i = 0; i < 5; i++) await nextTurn();
    let socket = state.sockets.at(-1);
    socket.readyState = 1; socket.emit('open');
    for (let i = 0; i < 5; i++) await nextTurn();
    app.events.input({ text: 'continue' }, ctx);
    assert.equal(calls, 1);
    const saved = history.filter(entry => entry.customType === 'companion:title');
    assert.equal(saved.length, 1);
    assert.equal(saved[0].data.title, 'Fix checkout double charges');
    assert.ok(!JSON.stringify(saved[0].data).includes('checkout page'), 'the prompt itself is not duplicated');
    assert.equal(socket.frames.at(-1).session.shortTitle, 'Fix checkout double charges');
    app.events.session_shutdown({}, ctx);

    app = launch();
    app.events.session_start({}, ctx);
    for (let i = 0; i < 5; i++) await nextTurn();
    socket = state.sockets.at(-1);
    socket.readyState = 1; socket.emit('open');
    for (let i = 0; i < 5; i++) await nextTurn();
    assert.equal(socket.frames[0].session.shortTitle, 'Fix checkout double charges');
    assert.equal(calls, 1, 'resume reuses the saved title');
    assert.equal(history.filter(entry => entry.customType === 'companion:title').length, 1);
  } finally {
    app.events.session_shutdown({}, ctx);
    delete (globalThis as any).__companionLifecycleTest;
  }
});

test("goal recovery crosses the paired bridge without sending hidden context or rewriting approval", async () => {
  const app = await sharedLifecycleSession();
  try {
    const message = {
      customType: "pi-jar.goal-status", display: true, content: "local-only goal description",
      details: { remote: "No approved verification command for R2." }
    };
    app.events.message_end({ message }, app.ctx);
    assert.equal(app.socket.frames.filter((frame: any) => frame.event === "goal.status").length, 0);
    app.bus["companion:goal-status"]({ text: message.details.remote, hidden: "not forwarded" });
    assert.deepEqual(app.socket.frames.findLast((frame: any) => frame.event === "goal.status"),
      { type: "event", event: "goal.status", payload: { text: message.details.remote } });
    app.events.message_end({ message: { ...message, display: false } }, app.ctx);
    assert.equal(app.socket.frames.filter((frame: any) => frame.event === "goal.status").length, 1);
    const text = '/goal check-resume R2 ["go","test","./..."]';
    app.socket.emit("message", JSON.stringify({ type: "command", command: { type: "prompt", text } }));
    await nextTurn();
    assert.deepEqual(app.submissions, [{ text, options: { deliverAs: "followUp", expandPromptTemplates: true } }]);
  } finally { app.close(); }
});

test("native compact is capability advertised, rejects busy sessions and reports actual outcome", async () => {
  const app = await sharedLifecycleSession();
  const send = (requestId: string, text: string) => app.socket.emit("message", JSON.stringify({ type: "command", requestId, command: { type: "prompt", text } }));
  try {
    assert.ok(app.socket.frames.some((frame: any) => frame.session?.commands?.some((command: any) => command.name === "compact" && command.source === "native")));
    app.setIdle(false);
    send("busy-compact-1", "/compact");
    await nextTurn();
    assert.equal(app.compactions.length, 0);
    assert.equal(app.socket.frames.findLast((frame: any) => frame.event === "command.result").payload.status, "rejected");
    app.setIdle(true);
    send("idle-compact-1", "/compact Keep the decisions");
    await nextTurn();
    assert.equal(app.compactions[0]?.customInstructions, "Keep the decisions");
    assert.equal(app.submissions.length, 0, "native slash command does not enter model chat");
    assert.equal(app.socket.frames.findLast((frame: any) => frame.event === "session.compaction").payload.state, "running");
    app.compactions[0].onComplete();
    assert.equal(app.socket.frames.findLast((frame: any) => frame.event === "session.compaction").payload.state, "completed");
    send("unsupported-1", "/reload");
    await nextTurn();
    assert.equal(app.submissions.length, 0);
    assert.equal(app.socket.frames.findLast((frame: any) => frame.event === "command.result").payload.status, "rejected");
  } finally { app.close(); }
});

test("native /model is advertised and changes only a model available to this Pi session", async () => {
  const app = await sharedLifecycleSession();
  try {
    const snapshot = app.socket.frames.findLast((frame: any) => frame.type === 'register').session;
    assert.ok(snapshot.commands.some((command: any) => command.name === 'model' && command.source === 'native'));
    assert.deepEqual(snapshot.availableModels, [{ id: 'gpt-test', provider: 'openai-codex', name: 'GPT Test' }]);
    app.socket.emit('message', JSON.stringify({ type: 'command', requestId: 'model-select-1', command: { type: 'model_select', modelId: 'openai-codex/gpt-test' } }));
    await nextTurn();
    assert.equal(app.modelChanges[0]?.id, 'gpt-test');
    assert.equal(app.socket.frames.findLast((frame: any) => frame.event === 'command.result').payload.status, 'accepted');
    app.socket.emit('message', JSON.stringify({ type: 'command', requestId: 'model-select-2', command: { type: 'model_select', modelId: 'not-available' } }));
    await nextTurn();
    assert.equal(app.modelChanges.length, 1);
    assert.equal(app.socket.frames.findLast((frame: any) => frame.event === 'command.result').payload.status, 'rejected');
    const before = app.submissions.length;
    app.socket.emit('message', JSON.stringify({ type: 'command', requestId: 'model-picker-1', command: { type: 'prompt', text: '/model' } }));
    await nextTurn();
    const picker = app.socket.frames.findLast((frame: any) => frame.event === 'model.select');
    assert.deepEqual(picker.payload.models, [{ id: 'gpt-test', provider: 'openai-codex', name: 'GPT Test' }]);
    app.socket.emit('message', JSON.stringify({ type: 'command', requestId: 'model-slash-1', command: { type: 'prompt', text: '/model openai-codex/gpt-test' } }));
    await nextTurn();
    assert.equal(app.submissions.length, before);
    assert.equal(app.modelChanges.length, 2);
  } finally { app.close(); }
});

test("normal text has no positive receipt before Pi observes the prompt", async () => {
  const app = await sharedLifecycleSession();
  const receipt = () => app.socket.frames.findLast((frame: any) => frame.event === "command.result" && frame.payload?.requestId === "fixture-message-1");
  try {
    app.socket.emit("message", JSON.stringify({ type: "command", requestId: "fixture-message-1", command: { type: "prompt", text: "Keep my draft" } }));
    await nextTurn();
    assert.equal(receipt(), undefined);
    app.events.before_agent_start({ messageType: "user", prompt: "Other message" }, app.ctx);
    assert.equal(receipt(), undefined);
    app.events.input({ source: "extension", text: "Keep my draft" }, app.ctx);
    assert.equal(receipt(), undefined);
    app.events.before_agent_start({ messageType: "user", prompt: "Keep my draft" }, app.ctx);
    assert.equal(receipt().payload.status, "accepted");
  } finally { app.close(); }
});
