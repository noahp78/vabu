import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { mobileFixture } from './mobile-fixture.mjs';
import { createServer as createTcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { stageFirefox } from '../extension/firefox/package.mjs';

const firefox = process.env.VABU_TEST_FIREFOX;
const root = fileURLToPath(new URL('../', import.meta.url));
const exec = promisify(execFile);

async function until(check, label) {
  let last;
  for (let i = 0; i < 100; ++i) {
    try { const result = await check(); if (result) return result; } catch (error) { last = error; }
    await delay(100);
  }
  throw new Error(`Timed out waiting for ${label}${last ? ': ' + last.message : ''}`);
}

// Firefox's remote agent accepts one session at a time. Install the temporary
// add-on, end this bootstrap session, then let the native host own its session.
async function installAddon(port, extension) {
  const socket = await until(async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/session`);
    try {
      await new Promise((resolve, reject) => {
        ws.addEventListener('open', resolve, { once: true });
        ws.addEventListener('error', reject, { once: true });
      });
      return ws;
    } catch { ws.close(); return null; }
  }, 'Firefox BiDi');
  let id = 0;
  async function command(method, params = {}) {
    const requestId = ++id;
    const reply = new Promise((resolve, reject) => {
      const timer = setTimeout(() => { cleanup(); reject(new Error(`${method} timed out`)); }, 10000);
      const cleanup = () => { clearTimeout(timer); socket.removeEventListener('message', onMessage); socket.removeEventListener('close', onClose); };
      const onClose = () => { cleanup(); reject(new Error(`BiDi closed during ${method}`)); };
      const onMessage = event => {
        const message = JSON.parse(event.data);
        if (message.id !== requestId) return;
        cleanup();
        if (message.type === 'success') resolve(message.result);
        else reject(new Error(`${method}: ${message.message || message.error}`));
      };
      socket.addEventListener('message', onMessage);
      socket.addEventListener('close', onClose);
    });
    socket.send(JSON.stringify({ id: requestId, method, params }));
    return reply;
  }
  try {
    await command('session.new', { capabilities: {} });
    await command('webExtension.install', { extensionData: { type: 'path', path: extension } });
    await command('session.end');
  } finally { socket.close(); }
}

test('isolated Firefox: owned viewport, PNG capture, reset and click', {
  skip: !firefox || process.platform !== 'linux', timeout: 60000,
}, async (t) => {
  assert.ok(isAbsolute(firefox), 'VABU_TEST_FIREFOX must be an absolute binary path');
  const dir = await mkdtemp(join(tmpdir(), 'vabu-firefox-'));
  const extension = join(dir, 'extension');
  const env = { ...process.env, HOME: dir, XDG_CONFIG_HOME: join(dir, 'config'),
    XDG_DATA_HOME: join(dir, 'data'), XDG_CACHE_HOME: join(dir, 'cache'), XDG_RUNTIME_DIR: join(dir, 'runtime'),
    MOZ_HEADLESS: '1', MOZ_NO_REMOTE: '1' };
  let browser, browserEnded, browserLog = '', clicked, frameClicked;
  const titles = [];
  const mobile = mobileFixture();
  const server = createServer((req, res) => {
    if (mobile.serve(req, res)) return;
    if (req.url.startsWith('/title?')) {
      titles.push(new URL(req.url, 'http://127.0.0.1').searchParams.get('value'));
      res.end('ok');
      return;
    }
    if (req.url.startsWith('/clicked?')) { clicked = new URL(req.url, 'http://127.0.0.1').searchParams.get('trusted'); res.end('ok'); return; }
    if (req.url === '/frame-clicked') { frameClicked = true; res.end('ok'); return; }
    res.setHeader('Content-Type', 'text/html');
    if (req.url === '/frame') {
      res.end(`<!doctype html><button onclick="fetch('/frame-clicked')">Frame button</button>`);
      return;
    }
    res.end(`<!doctype html><title>Firefox fixture</title><button>Click fixture</button><input aria-label="Field"><button id="swap">Hover fixture</button><iframe src="/frame"></iframe><script>
      const swap = document.querySelector('#swap');
      swap.onpointerenter = () => swap.replaceWith(swap.cloneNode(true));
      const report = () => { document.title = innerWidth + 'x' + innerHeight; };
      addEventListener('resize', report); report();
      new MutationObserver(() => fetch('/title?value=' + encodeURIComponent(document.title)))
        .observe(document.querySelector('title'), { childList: true, subtree: true, characterData: true });
      document.querySelector('input').addEventListener('input', event => { document.title = event.isTrusted + ':' + event.target.value; });
      addEventListener('wheel', event => { document.title = 'wheel:' + event.isTrusted; });
      document.querySelector('button').addEventListener('click', event => fetch('/clicked?trusted=' + event.isTrusted));
    </script>`);
  });
  try {
    await mkdir(env.XDG_RUNTIME_DIR, { mode: 0o700 });
    await mkdir(join(dir, 'profile'), { mode: 0o700 });
    await stageFirefox(extension);
    await exec(process.execPath, [join(root, 'install.mjs'), '--firefox'], { env });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const url = `http://127.0.0.1:${server.address().port}/`;
    const reservation = createTcpServer();
    reservation.listen(0, '127.0.0.1');
    await once(reservation, 'listening');
    const port = reservation.address().port;
    await new Promise(resolve => reservation.close(resolve));
    env.VABU_BIDI_PORT = String(port);
    browser = spawn(firefox, ['--headless', '--no-remote', '--profile', join(dir, 'profile'),
      '--remote-debugging-port', String(port), 'about:blank'], { env, stdio: ['ignore', 'ignore', 'pipe'] });
    browser.stderr.on('data', chunk => { browserLog = (browserLog + chunk).slice(-8000); });
    browserEnded = new Promise(resolve => { browser.once('exit', resolve); browser.once('error', resolve); });
    await installAddon(port, extension);
    const cli = async (...args) => {
      try { return JSON.parse((await exec(process.execPath, [join(root, 'cli.mjs'), '--socket', 'firefox-default', ...args], { env, timeout: 8000 })).stdout.trim()); }
      catch (error) { throw new Error(error.stderr?.trim() || error.message); }
    };
    await until(() => cli('status'), 'VABU bridge');
    const { sessionId } = await cli('session-start', 'Firefox fixture');
    const scoped = (...args) => cli('--session', sessionId, ...args);
    // The first context has exactly the same URL. It must not be used by
    // either viewport emulation or trusted input on the second tab.
    const sibling = await scoped('open', url);
    const { tab } = await scoped('open', url);
    await until(() => scoped('use', String(tab)), 'owned Firefox tab');
    const capture = async name => {
      const png = join(dir, name + '.png');
      assert.deepEqual(await scoped('screenshot', png), { path: png, format: 'png' });
      const image = await readFile(png);
      assert.deepEqual(image.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
      return [image.readUInt32BE(16), image.readUInt32BE(20)];
    };
    const [frame] = await until(async () => { const frames = await scoped('frames'); return frames.length === 1 && frames; }, 'iframe discovery');
    assert.ok(Number.isSafeInteger(frame.frameId) && frame.frameId > 0);
    const frameTerms = ['--frame', String(frame.frameId), frame.documentId];
    const locator = JSON.stringify({ css: 'button' });
    assert.deepEqual(await scoped('inspect-wait', ...frameTerms, 'load', '5000'), { event: 'load' });
    const query = await scoped('inspect-query', ...frameTerms, locator);
    assert.equal(query.count, 1);
    assert.equal((await scoped('inspect-element', ...frameTerms, locator)).name, 'Frame button');
    await scoped('inspect-click', ...frameTerms, query.items[0].ref);
    await until(() => frameClicked, 'iframe click');
    const original = await scoped('title');
    assert.match(original, /^\d+x\d+$/);
    assert.notEqual(original, '390x844');
    await until(() => titles.includes('🟣 ' + original), 'selected tab indicator');
    assert.equal((await scoped('snapshot')).title, original);
    assert.deepEqual(await scoped('viewport', '390', '844'), { width: 390, height: 844 });
    await until(async () => await scoped('title') === '390x844', 'resized viewport');
    await until(() => titles.includes('🟣 390x844'), 'indicator on changed title');
    assert.deepEqual(await capture('viewport'), [390, 844]);
    assert.deepEqual(await scoped('viewport', 'reset'), { reset: true });
    await until(async () => await scoped('title') === original, 'viewport reset');
    const jpeg = join(dir, 'reset.jpg');
    assert.deepEqual(await scoped('screenshot', jpeg), { path: jpeg, format: 'jpeg' });
    const { controls } = await scoped('snapshot');
    const ref = controls.find(control => control.name === 'Click fixture')?.ref;
    assert.ok(ref, 'fixture button appears in snapshot');
    await scoped('click', ref);
    await until(() => clicked, 'fixture click');
    assert.equal(clicked, 'true', 'click must be trusted');
    await scoped('click', controls.find(control => control.name === 'Field').ref);
    await scoped('type', 'ab');
    assert.equal(await scoped('title'), 'true:ab');
    await scoped('keypress', 'Backspace');
    assert.equal(await scoped('title'), 'true:a');
    await assert.rejects(scoped('click', controls.find(control => control.name === 'Hover fixture').ref), /changed|unavailable/i);
    await scoped('scroll', '50');
    await until(async () => await scoped('title') === 'wheel:true', 'trusted wheel');
    assert.equal((await scoped('tabs')).find(entry => entry.tab === tab).active, false);
    await until(() => titles.includes('🟣 wheel:true'), 'indicator after input');
    titles.length = 0;
    await scoped('use', String(sibling.tab));
    await until(() => titles.includes('wheel:true'), 'restore previous tab title');
    await until(() => titles.includes('🟣 ' + original), 'mark newly selected tab');
    assert.equal(await scoped('title'), original);
    titles.length = 0;
    await scoped('release');
    await until(() => titles.includes(original), 'restore title on release');
    titles.length = 0;
    const regular = await cli('open', url);
    await until(() => cli('use', String(regular.tab)), 'select regular tab');
    await until(() => titles.includes('🟣 ' + original), 'regular tab indicator');
    assert.equal(await cli('title'), original);
    await cli('release');
    await until(() => titles.includes(original), 'restore regular tab title');
    await mobile.check(scoped, url, until, false, dir);
  } finally {
    if (browser?.pid && browser.exitCode === null && browser.signalCode === null) {
      browser.kill('SIGKILL');
      await browserEnded;
    }
    if (browserLog) t.diagnostic('Firefox stderr: ' + browserLog);
    server.closeAllConnections();
    if (server.listening) await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});
