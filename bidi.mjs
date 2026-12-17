import { responseLimit } from './socket.mjs';

const methods = new Set([
  'contextsForUrl', 'probeContext', 'browsingContext.setViewport', 'browsingContext.captureScreenshot',
  'input.performActions', 'emulation.setUserAgentOverride',
  'emulation.setScreenSettingsOverride', 'emulation.setScreenOrientationOverride',
]);

// Missing contexts would change the entire Firefox profile. Only allow one
// context and the method-specific value (null clears that override).
function validOverride(method, params) {
  const { contexts, userAgent, screenArea, screenOrientation } = params;
  if (!Array.isArray(contexts) || contexts.length !== 1 || typeof contexts[0] !== 'string' || !contexts[0]
    || Object.keys(params).length !== 2) return false;
  switch (method) {
    case 'emulation.setUserAgentOverride':
      return userAgent === null || (typeof userAgent === 'string' && /^[ -~]{1,512}$/.test(userAgent));
    case 'emulation.setScreenSettingsOverride':
      return screenArea === null || [screenArea?.width, screenArea?.height].every(n => Number.isInteger(n) && n > 0 && n <= 4096);
    case 'emulation.setScreenOrientationOverride':
      return screenOrientation === null || (screenOrientation?.natural === 'portrait'
        && ['portrait-primary', 'landscape-primary'].includes(screenOrientation.type));
    default: return false;
  }
}

export class BidiClient {
  constructor({ port = process.env.VABU_BIDI_PORT ?? '9222', timeout = 6000 } = {}) {
    if (!/^\d+$/.test(String(port)) || Number(port) < 1 || Number(port) > 65535) throw new Error('Invalid VABU_BIDI_PORT');
    this.url = `ws://127.0.0.1:${Number(port)}/session`;
    this.timeout = timeout;
    this.pending = new Map();
    this.nextId = 0;
    this.socket = null;
    this.connecting = null;
    this.closed = false;
  }

  async connect() {
    if (this.closed) throw new Error('BiDi client closed');
    if (this.connecting) return this.connecting;
    const socket = new WebSocket(this.url);
    this.socket = socket;
    this.connecting = (async () => {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { reject(new Error('BiDi connection timed out')); socket.close(); }, this.timeout);
        socket.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
        socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error('BiDi connection failed')); }, { once: true });
        socket.addEventListener('close', () => { clearTimeout(timer); reject(new Error('BiDi connection closed')); }, { once: true });
      });
      await this.sendCommand('session.new', {
        capabilities: { alwaysMatch: { unhandledPromptBehavior: { default: 'ignore' } } },
      });
    })().catch((error) => {
      this.fail(error, socket);
      throw new Error(`Cannot start Firefox BiDi. Check --remote-debugging-port ${new URL(this.url).port} and close other automation sessions.`);
    });
    socket.addEventListener('message', event => { if (socket === this.socket) this.receive(event); });
    socket.addEventListener('close', () => this.fail(new Error('BiDi connection closed'), socket));
    socket.addEventListener('error', () => this.fail(new Error('BiDi connection failed'), socket));
    return this.connecting;
  }

  fail(error, socket = this.socket) {
    if (socket !== this.socket) return;
    this.socket = null;
    this.connecting = null;
    for (const { reject, timer } of this.pending.values()) { clearTimeout(timer); reject(error); }
    this.pending.clear();
    if (socket && socket.readyState < WebSocket.CLOSING) socket.close();
  }

  receive(event) {
    if (typeof event.data !== 'string' || Buffer.byteLength(event.data) > responseLimit) {
      return this.fail(new Error('BiDi response exceeds limit or is invalid'));
    }
    let message;
    try { message = JSON.parse(event.data); } catch { return this.fail(new Error('Invalid BiDi response')); }
    const request = this.pending.get(message?.id);
    if (!request) return;
    clearTimeout(request.timer);
    this.pending.delete(message.id);
    if (message.type === 'success') request.resolve(message.result);
    // Protocol error details may echo sensitive input or tab data.
    else if (message.type === 'error') request.reject(new Error(`Firefox BiDi rejected ${request.method}`));
    else request.reject(new Error('Invalid BiDi response'));
  }

  sendCommand(method, params) {
    return new Promise((resolve, reject) => {
      const id = ++this.nextId;
      const timer = setTimeout(() => {
        // Closing the socket here strands Firefox's sole BiDi session. Forget
        // just this request; a late response cannot match the next command.
        this.pending.delete(id);
        // Firefox can wait for a throttled animation frame after the resize.
        // Let the extension verify the measured CSS size on its document port.
        if (method === 'browsingContext.setViewport') resolve({ unconfirmed: true });
        else reject(new Error(`BiDi command timed out: ${method}`));
      }, method === 'browsingContext.setViewport' ? Math.min(1200, this.timeout) : this.timeout);
      this.pending.set(id, { method, resolve, reject, timer });
      try { this.socket.send(JSON.stringify({ id, method, params })); }
      catch (error) { this.fail(error); }
    });
  }

  async request(method, params) {
    if (!methods.has(method)) throw new Error('BiDi method not allowed');
    if (!params || typeof params !== 'object' || Array.isArray(params)) throw new Error('Invalid BiDi params');
    if (method.startsWith('emulation.') && !validOverride(method, params)) {
      throw new Error('Expected a single-context BiDi emulation override');
    }
    // Each character of a 4000-character insertion expands into two key actions.
    const limit = method === 'input.performActions' ? 512 * 1024 : 32 * 1024;
    if (Buffer.byteLength(JSON.stringify(params)) > limit) throw new Error('BiDi params exceed limit');
    if (this.pending.size) throw new Error('Another BiDi request is pending');
    // Never reconnect midway through a gesture: a new session would have
    // neither the verified context nor the pointer position from preview.
    if (!this.connecting && method !== 'contextsForUrl') throw new Error('Firefox BiDi session lost');
    await this.connect();
    if (method === 'contextsForUrl') {
      // Do not forward URLs or titles from unrelated tabs to the extension.
      const { contexts } = await this.sendCommand('browsingContext.getTree', { maxDepth: 0 });
      return contexts.filter(entry => entry.url === params.href).map(entry => entry.context);
    }
    if (method === 'probeContext') {
      const result = await this.sendCommand('script.callFunction', {
        target: { context: params.context, sandbox: 'vabu-context' }, awaitPromise: false,
        functionDeclaration: '(name) => { window.dispatchEvent(new Event(name)); }',
        arguments: [{ type: 'string', value: params.nonce }],
      });
      return result.type === 'success';
    }
    return this.sendCommand(method, params);
  }

  close() {
    this.closed = true;
    if (this.socket?.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify({ id: ++this.nextId, method: 'session.end', params: {} }));
    }
    this.fail(new Error('BiDi client closed'));
  }
}
