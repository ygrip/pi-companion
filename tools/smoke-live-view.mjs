// Live localhost view, end to end: a paired phone controls a page in a browser the daemon runs.
// Builds nothing. Run after ui:build + cargo build; uses isolated daemon state.
// Accepts PLAYWRIGHT module path, COMPANION_BINARY and PI_COMPANION_BROWSER.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
const { chromium } = await import(process.env.PLAYWRIGHT ? pathToFileURL(process.env.PLAYWRIGHT).href : 'playwright');
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
async function freePort() {
  const server = createServer();
  const port = await listen(server);
  await new Promise(resolve => server.close(resolve));
  return port;
}

/** What the page reports back, so checks read the page's own state instead of pixels. */
const seen = {};
let newest = 0;
let consolePort = 0;
/** A server the agent never mentioned: the page may use it, but it does not open as a page. */
const otherSaw = [];
const other = createServer((request, response) => { otherSaw.push(request.url); response.end('other'); });
const app = createServer((request, response) => {
  const url = new URL(request.url, 'http://localhost');
  if (url.pathname === '/report') {
    // Reports can overtake each other; an older one only fills in what a newer one did not say.
    const { at, ...values } = Object.fromEntries(url.searchParams);
    if (Number(at) >= newest) { newest = Number(at); Object.assign(seen, values); }
    else for (const [name, value] of Object.entries(values)) seen[name] ??= value;
    response.end();
    return;
  }
  if (url.pathname === '/escape') {
    response.writeHead(302, { location: `http://127.0.0.1:${consolePort}/` }).end();
    return;
  }
  if (url.pathname === '/elsewhere') {
    response.writeHead(302, { location: `http://localhost:${otherPort}/page` }).end();
    return;
  }
  response.setHeader('content-type', 'text/html');
  if (url.pathname === '/second') {
    response.end(`<title>Second</title><h1>Second page</h1><script>fetch('/report?' + new URLSearchParams({ at: performance.timeOrigin + performance.now(), second: document.cookie }))</script>`);
    return;
  }
  response.setHeader('set-cookie', 'login=yes; HttpOnly; Path=/');
  response.end(`<!doctype html><title>Demo app</title><meta name="viewport" content="width=device-width">
<style>body{margin:0;font:16px sans-serif;height:3000px}button,input,select,a{position:absolute;left:20px;width:200px;height:44px;box-sizing:border-box}</style>
<button style="top:20px">Save</button><input style="top:80px"><select style="top:140px"><option>One<option>Two<option>Three</select>
<a style="top:200px" href="/second" target="_blank">New tab</a>
<script>
const report = values => fetch('/report?' + new URLSearchParams({ at: performance.timeOrigin + performance.now(), ...values }));
localStorage.setItem('stored', 'works');
report({ storage: localStorage.getItem('stored'), cookieSent: ${JSON.stringify(String(request.headers.cookie ?? ''))}, width: innerWidth });
document.querySelector('button').onclick = () => report({ answer: confirm('Really save?') });
document.querySelector('input').oninput = event => report({ typed: event.target.value });
document.querySelector('input').onkeydown = event => { if (event.key === 'Enter') report({ entered: event.target.value }); };
document.querySelector('select').onchange = event => report({ chosen: event.target.value });
addEventListener('scroll', () => report({ scrolled: Math.round(scrollY) }));
addEventListener('resize', () => report({ width: innerWidth }));
fetch('http://localhost:${otherPort}/api', { mode: 'no-cors' });
// Nothing on the page may reach Companion's console, which has no credentials.
const socket = new WebSocket('ws://127.0.0.1:${consolePort}/ws/browser');
socket.onopen = () => report({ socket: 'open' }); socket.onerror = () => report({ socket: 'refused' });
</script>`);
});

async function until(check, what) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await sleep(40);
  }
  throw new Error(`Timed out: ${what}. Page reported ${JSON.stringify(seen)}`);
}

const profiles = async () => (await readdir(tmpdir())).filter(name => name.startsWith('pi-companion-view-'));
const appPort = await listen(app);
const otherPort = await listen(other);
consolePort = await freePort();
const devicePort = await freePort();
const base = `http://127.0.0.1:${consolePort}`;
const deviceBase = `http://127.0.0.1:${devicePort}`;
const before = new Set(await profiles());
const home = await mkdtemp(join(tmpdir(), 'companion-live-smoke-'));
const binary = process.env.COMPANION_BINARY ?? 'server/target/debug/pi-companion-server';
const daemon = spawn(binary, [], {
  env: { ...process.env, ...(process.getuid?.() === 0 && { PI_COMPANION_BROWSER_NO_SANDBOX: '1' }), PI_COMPANION_HOME: home, PI_COMPANION_ADMIN_ADDR: `127.0.0.1:${consolePort}`, PI_COMPANION_DEVICE_ADDR: `127.0.0.1:${devicePort}` },
  stdio: ['ignore', 'ignore', 'inherit']
});
const daemonExit = new Promise(resolve => daemon.once('exit', resolve));
let browser, bridge, page;
try {
  await until(() => fetch(base + '/api/context').then(response => response.ok, () => false), 'daemon start');
  bridge = new WebSocket(`ws://127.0.0.1:${consolePort}/ws/bridge/live-smoke`);
  await new Promise((resolve, reject) => { bridge.onopen = resolve; bridge.onerror = reject; });
  const tell = message => bridge.send(JSON.stringify(message));
  tell({ type: 'register', session: { id: 'live-smoke', cwd: home, pid: process.pid, shortTitle: 'Live view', status: 'idle', remoteEnabled: true, connectedAt: new Date().toISOString(), asks: [] } });
  tell({ type: 'event', event: 'assistant.delta', payload: { kind: 'text', delta: `[Local app](http://localhost:${appPort}/)` } });

  const invitation = await (await fetch(base + '/api/pairing/start', { method: 'POST' })).json();
  const claim = await fetch(deviceBase + '/api/pairing/claim', {
    method: 'POST', headers: { 'content-type': 'application/json', origin: deviceBase }, body: JSON.stringify({ code: invitation.code, deviceName: 'Phone' })
  });
  assert.equal(claim.ok, true, await claim.clone().text());
  const { token } = await claim.json();

  browser = await chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME } : {});
  const context = await browser.newContext({ viewport: { width: 393, height: 800 }, hasTouch: true, isMobile: true });
  await context.addInitScript(value => {
    localStorage.setItem('piCompanionDeviceToken', value);
    localStorage.setItem('pi-companion-notification-prompt', 'dismissed');
  }, token);
  page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(deviceBase + '/sessions/live-smoke');
  await page.getByRole('link', { name: 'Local app' }).click();
  await page.getByRole('heading', { name: 'Open this local server?' }).waitFor();
  assert.deepEqual(seen, {}, 'nothing opens before the person confirms');
  await page.getByRole('button', { name: 'Open server' }).click();
  const canvas = page.locator('.live canvas');
  await page.getByRole('textbox', { name: 'Page address' }).waitFor();
  await until(() => canvas.evaluate(node => !node.classList.contains('hidden') && node.width > 0), 'first picture');
  await until(() => seen.storage && seen.socket, 'page load');
  assert.equal(seen.storage, 'works', 'the page has its own storage');
  assert.equal(seen.socket, 'refused', 'no socket to the console');
  assert.equal(Number(seen.width), await canvas.evaluate(node => Math.round(node.clientWidth)), 'the page is laid out for this phone');
  const lit = await canvas.evaluate(node => { const { data } = node.getContext('2d').getImageData(0, 0, node.width, node.height); return data.some((value, i) => i % 4 < 3 && value < 100); });
  assert.equal(lit, true, 'the picture shows the page');

  const tap = async (x, y) => { const box = await canvas.boundingBox(); await page.touchscreen.tap(box.x + x, box.y + y); };
  await tap(60, 40);
  await page.getByRole('alertdialog').getByText('Really save?').waitFor();
  await page.getByRole('alertdialog').getByRole('button', { name: 'OK' }).click();
  await until(() => seen.answer === 'true', 'tap and dialog answer');

  await tap(60, 100);
  await page.locator('.keyboard.wanted').click();
  await page.keyboard.type('halo dunia');
  await until(() => seen.typed === 'halo dunia', 'typing');
  await page.keyboard.press('Backspace');
  await page.keyboard.insertText('ç 你好');
  await until(() => seen.typed === 'halo duniç 你好', 'erase and unicode');
  await page.keyboard.press('Enter');
  await until(() => seen.entered?.endsWith('你好'), 'enter');
  await page.getByRole('button', { name: 'Keyboard' }).click();

  await tap(60, 160);
  await page.getByRole('option', { name: 'Three' }).click();
  await until(() => seen.chosen === 'Three', 'drop-down choice');

  const box = await canvas.boundingBox();
  const touch = await context.newCDPSession(page);
  const finger = (type, y) => touch.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x: box.x + 300, y }] });
  await finger('touchStart', box.y + 500);
  for (let y = 480; y >= 200; y -= 20) { await finger('touchMove', box.y + y); await sleep(35); }
  await finger('touchEnd');
  await until(() => Number(seen.scrolled) > 150, 'swipe scroll');

  await page.getByRole('button', { name: 'Desktop size' }).click();
  await until(() => seen.width === '1280', 'desktop size');
  await page.getByRole('button', { name: 'Desktop size' }).click();
  await until(() => Number(seen.width) < 500, 'phone size');

  await page.getByRole('button', { name: 'Reload page' }).click();
  await until(() => seen.cookieSent === 'login=yes', 'cookies survive a reload');
  // A reload keeps the scroll position; a new address starts at the top.
  const address = page.getByRole('textbox', { name: 'Page address' });
  await address.fill('/?top');
  await address.press('Enter');
  await until(async () => await address.inputValue() === '/?top', 'typed address');
  await sleep(400);
  await tap(60, 220);
  await until(() => 'second' in seen, 'a new tab replaces the page');
  await until(async () => await address.inputValue() === '/second', 'address');
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await until(async () => await address.inputValue() === '/?top', 'back');

  // A redirect to the console ends at the guard: the page never shows it.
  await address.fill('/escape');
  await address.press('Enter');
  await until(() => page.locator('.live input').evaluate((node, port) => node.title.includes(String(port)), consolePort), 'redirect');
  await sleep(300);
  await page.screenshot({ path: join(tmpdir(), 'companion-live-refused.png') });
  await address.fill('/elsewhere');
  await address.press('Enter');
  await until(() => page.locator('.live input').evaluate((node, port) => node.title.includes(String(port)), otherPort), 'redirect to an unmentioned server');
  await sleep(300);
  assert.ok(otherSaw.includes('/api'), 'the page can use a local API on another port');
  assert.ok(!otherSaw.includes('/page'), 'an unmentioned server does not open as a page');
  await address.fill('/');
  await address.press('Enter');
  await until(async () => await address.inputValue() === '/', 'return');

  await page.getByRole('button', { name: /Attach a picture/ }).click();
  await page.screenshot({ path: join(tmpdir(), 'companion-live-view.png') });
  assert.equal((await profiles()).filter(name => !before.has(name)).length, 1, 'one browser for one view');
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await page.locator('.composer li').filter({ hasText: 'localhost-page.jpg' }).filter({ hasText: 'Ready' }).waitFor();
  await until(async () => (await profiles()).every(name => before.has(name)), 'the browser and its profile are gone after closing');

  // Stopping sharing ends an open view at once.
  await page.getByRole('link', { name: 'Local app' }).click();
  await page.getByRole('button', { name: 'Open server' }).click();
  await until(() => canvas.evaluate(node => !node.classList.contains('hidden'), undefined, { timeout: 8000 }).catch(() => false), 'second view');
  tell({ type: 'session.update', session: { remoteEnabled: false } });
  await until(async () => (await profiles()).every(name => before.has(name)), 'revoking ends the browser');

  // So does stopping the daemon.
  tell({ type: 'session.update', session: { remoteEnabled: true } });
  await page.goto(deviceBase + '/sessions/live-smoke');
  await page.getByRole('link', { name: 'Local app' }).click();
  await page.getByRole('button', { name: 'Open server' }).click();
  await until(() => canvas.evaluate(node => !node.classList.contains('hidden'), undefined, { timeout: 8000 }).catch(() => false), 'third view');
  daemon.kill();
  await Promise.race([daemonExit, sleep(7000).then(() => { throw new Error('The daemon did not stop'); })]);
  assert.ok((await profiles()).every(name => before.has(name)), 'no profile outlives the daemon');
  assert.deepEqual(errors, [], 'no page errors');
  console.log('Live view smoke passed: consent, storage and cookies, tap, dialog, typing, drop-down, scroll, sizes, new tab, back, attach picture, guarded console, clean-up on close, revoke and daemon stop.');
} catch (error) {
  if (page) await page.screenshot({ path: join(tmpdir(), 'companion-live-failure.png') }).catch(() => {});
  throw error;
} finally {
  await browser?.close();
  bridge?.close();
  daemon.kill();
  await daemonExit;
  app.close();
  other.close();
  other.closeAllConnections();
  app.closeAllConnections();
  await rm(home, { recursive: true, force: true });
}
