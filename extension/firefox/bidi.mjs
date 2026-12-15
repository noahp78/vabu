// Only the background script speaks this protocol. The CLI cannot supply a
// method, a context ID, a script or the debugging endpoint.
export function bidiClient(port, commandId) {
  let pending;
  port.onDisconnect.addListener(() => pending?.reject(new Error('Firefox BiDi disconnected')));
  port.onMessage.addListener(message => {
    if (!pending || message?.type !== 'bidi' || message.requestId !== pending.requestId) return;
    if (message.error) return pending.reject(new Error(message.error));
    if (typeof message.chunk === 'string') return pending.chunks.push(message.chunk);
    try {
      pending.resolve(message.done ? JSON.parse(pending.chunks.join('')) : message.result);
    } catch { pending.reject(new Error('Invalid Firefox BiDi response')); }
  });
  return async (method, params) => {
    if (pending) throw new Error('Another Firefox BiDi operation is running');
    const requestId = crypto.randomUUID();
    const { promise, resolve, reject } = Promise.withResolvers();
    pending = { requestId, resolve, reject, chunks: [] };
    const timer = setTimeout(() => reject(new Error('Firefox BiDi timed out; check the native host and debugging port')), 8000);
    try {
      port.postMessage({ type: 'bidi', commandId: commandId(), requestId, method, params });
      return await promise;
    } finally {
      clearTimeout(timer);
      pending = undefined;
    }
  };
}

// A WebExtension tab ID is NOT a BiDi context ID. URL equality only narrows
// the candidates. Require a one-shot challenge witnessed by the exact document's
// isolated extension port, including for duplicate URLs and separate profiles.
export async function bindContext(send, scope, page) {
  await scope.verify();
  const contexts = await send('contextsForUrl', { href: scope.href });
  for (const context of contexts) {
    const nonce = crypto.randomUUID();
    await page('armContext', nonce);
    scope.assertCurrent();
    const dispatched = await send('probeContext', { context, nonce });
    if (await page('checkContext', nonce) === true && dispatched) {
      await scope.verify();
      scope.assertCurrent();
      return context;
    }
  }
  throw new Error('Cannot match the selected document to Firefox BiDi; check the profile and debugging port');
}

const modifiers = { shiftKey: '\uE008', ctrlKey: '\uE009', altKey: '\uE00A', metaKey: '\uE03D' };
const special = {
  Backspace: '\uE003', Tab: '\uE004', Enter: '\uE007', Escape: '\uE00C', PageUp: '\uE00E', PageDown: '\uE00F',
  End: '\uE010', Home: '\uE011', ArrowLeft: '\uE012', ArrowUp: '\uE013', ArrowRight: '\uE014', ArrowDown: '\uE015',
  Insert: '\uE016', Delete: '\uE017',
};
const keyDown = value => ({ type: 'keyDown', value });
const keyUp = value => ({ type: 'keyUp', value });
const pause = () => ({ type: 'pause', duration: 0 });
const coordinates = ({ x, y }) => ({ x: Math.floor(x), y: Math.floor(y) });

export function inputSources(action, points) {
  const held = Object.keys(action.keys ?? {}).map(key => modifiers[key]);
  const keyboard = { type: 'key', id: 'keyboard', actions: held.map(keyDown) };
  if (action.kind === 'key' || action.kind === 'insert') {
    if (action.kind === 'insert' && /[\uE000-\uF8FF]/u.test(action.text)) throw new Error('Use fill for private-use characters');
    const key = action.key;
    const values = action.kind === 'insert' ? [...action.text] : [special[key] ??
      (/^F\d+$/.test(key) ? String.fromCharCode(0xE030 + Number(key.slice(1))) : key)];
    for (const value of values) keyboard.actions.push(keyDown(value), keyUp(value));
    keyboard.actions.push(...held.reverse().map(keyUp));
    return [keyboard];
  }
  if (action.kind === 'wheel') return [{ type: 'wheel', id: 'wheel', actions: [
    { type: 'scroll', ...coordinates(points[0]), deltaX: action.dx, deltaY: action.dy, duration: 0 },
  ] }];
  const move = point => ({ type: 'pointerMove', ...coordinates(point), duration: 0 });
  // Click/drag starts at the pointer position established during preview.
  const actions = [];
  if (action.kind === 'move') actions.push(move(points[0]));
  else {
    const button = action.button?.[0] ?? 0;
    for (let i = 0; i < (action.count ?? 1); i++) {
      actions.push({ type: 'pointerDown', button }, ...points.slice(1).map(move), { type: 'pointerUp', button });
    }
  }
  const pointer = { type: 'pointer', id: 'mouse', actions };
  if (!held.length) return [pointer];
  keyboard.actions.push(...actions.map(pause), ...held.reverse().map(keyUp));
  actions.unshift(...held.map(pause));
  return [keyboard, pointer];
}
