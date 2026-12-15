import { randomUUID } from 'node:crypto';
import { BidiClient } from './bidi.mjs';
import { createServer } from 'node:net';
import { privateSocketDirectory, requestLimit, responseLimit, socketPath } from './socket.mjs';

process.umask(0o077);
const pending = new Map();
const clients = new Set();
let bidiBusy = false;
let bidi;
let stopped = false;
let input = Buffer.alloc(0);
let configured = false;
const configTimeout = setTimeout(() => startupError('Timed out waiting for VABU native configuration'), 10_000).unref();

function send(message) {
  const data = Buffer.from(JSON.stringify(message));
  const header = Buffer.alloc(4);
  header.writeUInt32LE(data.length);
  process.stdout.write(Buffer.concat([header, data]));
}

const server = createServer((client) => {
  if (clients.size >= 4) return client.destroy();
  clients.add(client);
  let buffer = Buffer.alloc(0);
  let id;
  client.setTimeout(18_000, () => client.destroy());
  client.on('error', () => client.destroy());
  client.on('close', () => {
    clients.delete(client);
    pending.delete(id);
  });
  client.on('data', (chunk) => {
    if (id || buffer.length + chunk.length > requestLimit) return client.destroy();
    buffer = Buffer.concat([buffer, chunk]);
    if (!buffer.includes(10)) return;
    try {
      const args = JSON.parse(buffer.toString('utf8'));
      if (!Array.isArray(args) || args.length < 1 || args.length > (args[0] === '--session' ? 8 : 6)
        || !args.every((arg) => typeof arg === 'string')) throw new Error('Invalid command');
      id = randomUUID();
      pending.set(id, client);
      send({ id, args });
    } catch (error) {
      client.end(JSON.stringify({ error: error.message }) + '\n');
    }
  });
});

function shutdown() {
  stopped = true;
  bidi?.close();
  clearTimeout(configTimeout);
  for (const client of clients) client.destroy();
  server.close();
}

function startupError(error) {
  clearTimeout(configTimeout);
  process.stdin.destroy();
  send({ startupError: error });
}

async function handleBidi(message) {
  const { commandId, requestId, method, params } = message;
  if (typeof requestId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requestId)) return;
  if (!pending.has(commandId)) return send({ type: 'bidi', requestId, error: 'BiDi requires a pending CLI command' });
  if (bidiBusy) return send({ type: 'bidi', requestId, error: 'Another BiDi operation is running' });
  bidiBusy = true;
  try {
    bidi ??= new BidiClient();
    const result = await bidi.request(method, params);
    if (stopped || !pending.has(commandId)) return;
    const json = JSON.stringify(result);
    if (typeof json !== 'string' || Buffer.byteLength(json) > responseLimit) throw new Error('BiDi response exceeds limit or is invalid');
    if (Buffer.byteLength(json) <= 900 * 1024) send({ type: 'bidi', requestId, result });
    else {
      for (let offset = 0; offset < json.length; offset += 128 * 1024) {
        send({ type: 'bidi', requestId, chunk: json.slice(offset, offset + 128 * 1024) });
      }
      send({ type: 'bidi', requestId, done: true });
    }
  } catch (error) {
    if (!stopped) send({ type: 'bidi', requestId, error: String(error.message).slice(0, 4096) });
  } finally {
    bidiBusy = false;
  }
}

function configure(message) {
  if (message?.type !== 'configure' || !Object.hasOwn(message, 'socketName') || Object.keys(message).length !== 2) {
    throw new Error('Invalid VABU native configuration');
  }
  const { socketName } = message;
  const path = socketPath(socketName); // Validate the name and path before creating the directory or binding.
  privateSocketDirectory(true);
  configured = true;
  clearTimeout(configTimeout);
  server.listen(path, () => send({ ready: true, socketName }));
}

process.stdin.on('data', (chunk) => {
  input = Buffer.concat([input, chunk]);
  while (input.length >= 4) {
    const size = input.readUInt32LE(0);
    if (!configured && size > 1024) return startupError('Invalid VABU native configuration');
    if (size > responseLimit) { shutdown(); return process.stdin.destroy(); }
    if (input.length < size + 4) return;
    let message;
    try { message = JSON.parse(input.subarray(4, size + 4).toString('utf8')); }
    catch {
      if (!configured) return startupError('Invalid VABU native configuration');
      shutdown();
      return process.stdin.destroy();
    }
    input = input.subarray(size + 4);
    if (!configured) {
      try { configure(message); }
      catch (error) { return startupError(error.message); }
      continue;
    }
    if (message?.type === 'bidi') {
      void handleBidi(message);
      continue;
    }
    const client = pending.get(message?.id);
    if (client) {
      pending.delete(message.id);
      client.end(JSON.stringify({ value: message.value, error: message.error }) + '\n');
    }
  }
});
process.stdin.on('end', shutdown);
process.stdout.on('error', () => { shutdown(); process.stdin.destroy(); });
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => { shutdown(); process.stdin.destroy(); });
}
server.maxConnections = 4;
server.on('error', (error) => startupError(error.code === 'EADDRINUSE'
  ? 'Socket already in use. Stop the other VABU bridge or choose a distinct socket name; see README for stale sockets.'
  : error.message));
