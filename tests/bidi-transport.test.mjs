import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createConnection, createServer as tcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { BidiClient } from '../bidi.mjs';

async function mock(t, handler) {
  const server = createServer();
  const sockets = new Set();
  server.on('upgrade', (req, socket) => {
    sockets.add(socket); socket.on('close', () => sockets.delete(socket));
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    let buffer = Buffer.alloc(0);
    socket.on('data', (data) => {
      buffer = Buffer.concat([buffer, data]);
      while (buffer.length >= 6) {
        let len = buffer[1] & 127, offset = 2;
        if (len === 126) { if (buffer.length < 8) return; len = buffer.readUInt16BE(2); offset = 4; }
        if (len === 127) { if (buffer.length < 14) return; len = Number(buffer.readBigUInt64BE(2)); offset = 10; }
        if (buffer.length < offset + 4 + len) return;
        const mask = buffer.subarray(offset, offset + 4); offset += 4;
        const body = Buffer.from(buffer.subarray(offset, offset + len));
        for (let i = 0; i < len; i++) body[i] ^= mask[i % 4];
        const opcode = buffer[0] & 15;
        buffer = buffer.subarray(offset + len);
        if (opcode === 8) return socket.end();
        handler(JSON.parse(body), (result) => {
          const bytes = Buffer.from(JSON.stringify(result));
          const head = bytes.length < 126 ? Buffer.from([0x81, bytes.length]) : bytes.length <= 65535
            ? Buffer.from([0x81, 126, bytes.length >> 8, bytes.length & 255]) : Buffer.from([0x81, 127, 0, 0, 0, 0, (bytes.length >>> 24) & 255, (bytes.length >>> 16) & 255, (bytes.length >>> 8) & 255, bytes.length & 255]);
          socket.write(Buffer.concat([head, bytes]));
        });
      }
    });
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { for (const socket of sockets) socket.destroy(); server.close(); });
  return server.address().port;
}

async function* frames(stream) {
  let buffer = Buffer.alloc(0);
  for await (const chunk of stream) {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 4 && buffer.length >= 4 + buffer.readUInt32LE()) {
      const end = 4 + buffer.readUInt32LE();
      yield JSON.parse(buffer.subarray(4, end)); buffer = buffer.subarray(end);
    }
  }
}
function send(stream, message) {
  const body = Buffer.from(JSON.stringify(message)), header = Buffer.alloc(4);
  header.writeUInt32LE(body.length); stream.write(Buffer.concat([header, body]));
}

test('native gates and chunks BiDi requests, and does not forward arbitrary methods', { timeout: 10000 }, async (t) => {
  const seen = [];
  const port = await mock(t, (message, reply) => {
    seen.push(message.method);
    let result = {};
    if (message.method === 'browsingContext.captureScreenshot') result = { data: 'x'.repeat(1100000) };
    if (message.method === 'browsingContext.getTree') result = { contexts: [
      { context: 'a', url: 'https://fixture.test/' }, { context: 'private', url: 'https://other.test/' },
    ] };
    reply({ type: 'success', id: message.id, result });
  });
  const home = await mkdtemp(join(tmpdir(), 'vb-')); await mkdir(join(home, 'run'), { mode: 0o700 });
  const child = spawn(process.execPath, ['native.mjs'], { env: { ...process.env, HOME: home, XDG_RUNTIME_DIR: join(home, 'run'), VABU_BIDI_PORT: String(port) }, stdio: ['pipe', 'pipe', 'inherit'] });
  const closed = once(child, 'close');
  t.after(async () => { child.kill(); await closed; await rm(home, { recursive: true, force: true }); });
  const messages = frames(child.stdout), next = async () => (await messages.next()).value;
  send(child.stdin, { type: 'configure', socketName: 'test' }); await next();
  let requestId = randomUUID();
  send(child.stdin, { type: 'bidi', requestId, method: 'contextsForUrl', params: {} });
  assert.match((await next()).error, /pending CLI/); assert.deepEqual(seen, []);
  const cli = createConnection(join(home, 'run/vabu/test.sock')); await once(cli, 'connect'); cli.write('["status"]\n');
  const command = await next();
  const commandId = command.id;
  requestId = randomUUID(); send(child.stdin, { type: 'bidi', commandId, requestId, method: 'browser.close', params: {} });
  assert.match((await next()).error, /not allowed/); assert.deepEqual(seen, []);
  requestId = randomUUID(); send(child.stdin, { type: 'bidi', commandId, requestId, method: 'contextsForUrl', params: { href: 'https://fixture.test/' } });
  assert.deepEqual((await next()).result, ['a']);
  requestId = randomUUID(); send(child.stdin, { type: 'bidi', commandId, requestId, method: 'browsingContext.captureScreenshot', params: { context: 'a' } });
  let json = '', frame;
  do { frame = await next(); assert.equal(frame.requestId, requestId); if (frame.chunk) json += frame.chunk; } while (!frame.done);
  assert.equal(JSON.parse(json).data.length, 1100000);
  assert.deepEqual(seen, ['session.new', 'browsingContext.getTree', 'browsingContext.captureScreenshot']);
  send(child.stdin, { id: command.id, value: true }); await once(cli, 'data'); cli.destroy();
});

test('BiDi user agent overrides cannot leak to unrelated contexts', async (t) => {
  const method = 'emulation.setUserAgentOverride';
  const seen = [];
  const port = await mock(t, (message, reply) => {
    if (message.method === method) seen.push(message.params);
    reply({ type: 'success', id: message.id, result: { contexts: [] } });
  });
  const client = new BidiClient({ port });
  t.after(() => client.close());
  await client.request('contextsForUrl', { href: 'https://fixture.test/' });
  for (const scope of [{}, { contexts: [] }, { contexts: ['a', 'b'] }, { contexts: ['a'], userContexts: ['default'] }]) {
    await assert.rejects(client.request(method, { ...scope, userAgent: 'Mobile' }), /single-context/);
  }
  for (const userAgent of ['Mobile', null]) await client.request(method, { contexts: ['a'], userAgent });
  assert.deepEqual(seen, [{ contexts: ['a'], userAgent: 'Mobile' }, { contexts: ['a'], userAgent: null }]);
});

test('BiDi timeout preserves the session and ignores late replies', async (t) => {
  let late, sessions = 0;
  const port = await mock(t, (message, reply) => {
    if (message.method === 'session.new') {
      sessions++;
      reply({ type: 'success', id: message.id, result: {} });
    } else if (message.method === 'browsingContext.getTree') {
      if (!late) { late = message.id; return; }
      reply({ type: 'success', id: late, result: {} });
      reply({ type: 'success', id: message.id, result: { contexts: [] } });
    }
  });
  const client = new BidiClient({ port, timeout: 100 }); t.after(() => client.close());
  await assert.rejects(client.request('contextsForUrl', {}), /timed out/);
  assert.deepEqual(await client.request('contextsForUrl', { href: 'https://fixture.test/' }), []);
  assert.equal(sessions, 1);
  await assert.rejects(client.request('session.end', {}), /not allowed/);
});

test('Firefox BiDi live viewport and screenshot smoke', { timeout: 30000 }, async (t) => {
  const firefox = process.env.VABU_TEST_FIREFOX;
  if (!firefox) return t.skip('Set VABU_TEST_FIREFOX to an absolute Firefox binary path');
  const home = await mkdtemp(join(tmpdir(), 'vabu-firefox-'));
  await mkdir(join(home, 'profile'));
  const probe = tcpServer(); probe.listen(0, '127.0.0.1'); await once(probe, 'listening');
  const port = probe.address().port; await new Promise((resolve) => probe.close(resolve));
  const child = spawn(firefox, ['--headless', '--no-remote', '--profile', join(home, 'profile'), '--remote-debugging-port', String(port), 'about:blank'], {
    env: { ...process.env, HOME: home }, stdio: 'ignore',
  });
  const closed = once(child, 'close');
  t.after(async () => { child.kill('SIGTERM'); await Promise.race([closed, delay(3000)]); child.kill('SIGKILL'); await closed; await rm(home, { recursive: true, force: true }); });
  let client;
  for (let i = 0; i < 80; i++) {
    client = new BidiClient({ port, timeout: 1000 });
    try { await client.request('contextsForUrl', { href: 'about:blank' }); break; }
    catch (error) { client.close(); if (i === 79) throw error; await delay(100); }
  }
  t.after(() => client.close());
  const [context] = await client.request('contextsForUrl', { href: 'about:blank' });
  assert.ok(context);
  await client.request('browsingContext.setViewport', { context, viewport: { width: 640, height: 480 }, devicePixelRatio: 1 });
  const image = await client.request('browsingContext.captureScreenshot', { context });
  assert.ok(Buffer.from(image.data, 'base64').subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')));
  await client.request('browsingContext.setViewport', { context, viewport: null, devicePixelRatio: null });
});
