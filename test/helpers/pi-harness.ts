/**
 * Native round trip: a real Pi AgentSession loads the real extension file, a scripted faux
 * provider stands in for the model and a local mock daemon records the bridge frames.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFauxCore } from '@earendil-works/pi-ai/compat';
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import { WebSocketServer, type WebSocket } from 'ws';

const packageRoot = fileURLToPath(new URL('../../', import.meta.url));

export type Frame = Record<string, any>;

async function startMockDaemon() {
  const version = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8')).version;
  const frames: Frame[] = [];
  const server = createServer((_request, response) => {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ version }));
  });
  const sockets = new WebSocketServer({ server });
  let bridgeSocket: WebSocket | undefined;
  sockets.on('connection', socket => {
    bridgeSocket = socket;
    socket.on('message', data => frames.push(JSON.parse(String(data))));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  return {
    url: `ws://127.0.0.1:${address.port}`,
    frames,
    send: (frame: Frame) => bridgeSocket?.send(JSON.stringify(frame)),
    disconnect: () => bridgeSocket?.terminate(),
    close: async () => {
      for (const socket of sockets.clients) socket.terminate();
      await new Promise(resolve => server.close(resolve));
    }
  };
}

export async function waitFor<T>(read: () => T | undefined | false, label: string, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = read();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('Timed out waiting for ' + label);
}

export async function createPiHarness(options: { extensions?: Array<(pi: any) => void>; settings?: Record<string, unknown>; skills?: string[]; prompts?: string[] } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'pi-companion-native-'));
  const daemon = await startMockDaemon();
  const previousUrl = process.env.PI_COMPANION_URL;
  process.env.PI_COMPANION_URL = daemon.url;
  const faux = createFauxCore({ api: 'companion-faux', provider: 'companion-faux', models: [{ id: 'faux-1', contextWindow: 100_000 }] });
  const registerModel = (pi: any) => pi.registerProvider('companion-faux', {
    baseUrl: 'http://localhost:0', apiKey: 'faux', api: 'companion-faux', streamSimple: faux.streamSimple,
    models: faux.models.map(model => ({ ...model }))
  });
  const settingsManager = SettingsManager.inMemory(options.settings as any);
  const resourceLoader = new DefaultResourceLoader({
    cwd: directory, agentDir: directory, settingsManager,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    additionalExtensionPaths: [join(packageRoot, 'src/index.ts')],
    additionalSkillPaths: options.skills ?? [], additionalPromptTemplatePaths: options.prompts ?? [],
    extensionFactories: [registerModel, ...(options.extensions ?? [])]
  });
  await resourceLoader.reload();
  const { session, extensionsResult } = await createAgentSession({
    cwd: directory, agentDir: directory, resourceLoader, settingsManager,
    sessionManager: SessionManager.inMemory(directory)
  });
  // Hosts supply the session controls that command handlers use; Pi's own modes do the same.
  await session.bindExtensions({ commandContextActions: { reload: () => session.reload() } as any });
  // Older releases expose the registry on the session, newer ones only to extensions.
  await session.setModel(session.extensionRunner.createContext().modelRegistry.find('companion-faux', 'faux-1')!);

  const framesOfType = (type: string) => daemon.frames.filter(frame => frame.type === type);
  return {
    session, faux, daemon, directory, extensionsResult,
    framesOfType,
    events: (kind: string) => daemon.frames.filter(frame => frame.type === 'event' && frame.event === kind).map(frame => frame.payload),
    async share() {
      await session.prompt('/companion');
      await waitFor(() => framesOfType('register')[0] ?? daemon.frames[0], 'bridge registration');
    },
    async dispose() {
      await session.abort().catch(() => {});
      await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' } as any);
      session.dispose();
      await daemon.close();
      if (previousUrl === undefined) delete process.env.PI_COMPANION_URL;
      else process.env.PI_COMPANION_URL = previousUrl;
      await rm(directory, { recursive: true, force: true });
    }
  };
}
