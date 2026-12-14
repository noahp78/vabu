import assert from 'node:assert/strict';
import test from 'node:test';

const event = () => {
  const listeners = new Set();
  return {
    addListener: fn => listeners.add(fn), removeListener: fn => listeners.delete(fn),
    fire(...args) { let result; for (const fn of listeners) result = fn(...args); return result; },
  };
};

test('named sessions group their own tabs and reject commands targeting another session', async (t) => {
  const port = { onMessage: event(), onDisconnect: event(), postMessage(message) {
    if (message.type === 'configure') {
      assert.deepEqual(message, { type: 'configure', socketName: 'chrome-default' });
      queueMicrotask(() => this.onMessage.fire({ ready: true, socketName: 'chrome-default' }));
    } else this.reply = message;
  } };
  const tabs = new Map();
  let nextTab = 0;
  const groups = new Map();
  const pageActions = [];
  const mouseEvents = [];
  const clickMotion = [];
  let visible = true;
  let afterPreview;
  let onMouseEvent;
  let onScrollScript;
  let onTypeCheck;
  const pageLocalInputs = [];
  const textEvents = [];
  let normalWindow = { id: 1, type: 'normal', incognito: false };
  globalThis.chrome = {
    windows: {
      onRemoved: event(), onFocusChanged: event(),
      async getLastFocused(options) {
        assert.deepEqual(options, { windowTypes: ['normal'] });
        return normalWindow;
      },
      async get(id, options) {
        return { id, type: 'normal', incognito: false, focused: id === normalWindow.id,
          ...(options?.populate ? { tabs: [...tabs.values()].filter(tab => tab.windowId === id).map(tab => ({ ...tab })) } : {}) };
      },
      async update(id, options) {
        assert.deepEqual(options, { focused: true });
        normalWindow = await this.get(id);
        return { ...normalWindow, focused: true };
      },
    },
    runtime: { onMessage: event(), onConnect: event(), getURL: () => 'popup', getManifest: () => ({ version: '1.2.3' }), connectNative: () => port },
    storage: { local: { async get() { return {}; } }, session: { async set() {} } },
    action: { async setBadgeText() {}, async setIcon() {} },
    permissions: { onRemoved: event(), async contains() { return true; }, async getAll() { return {}; } },
    debugger: { onDetach: event(), onEvent: event(), async attach() {}, async detach() {}, async sendCommand(_target, method, params) {
      if (method === 'Input.dispatchMouseEvent') {
        mouseEvents.push(params.type);
        await onMouseEvent?.(params);
      }
      if (method === 'Input.insertText') textEvents.push(params.text);
    } },
    webNavigation: {
      onBeforeNavigate: event(), onCommitted: event(), onHistoryStateUpdated: event(),
      onReferenceFragmentUpdated: event(), onErrorOccurred: event(),
      async getFrame({ tabId, frameId }) {
        assert.equal(frameId, 0);
        return { documentId: `document-${tabId}`, url: tabs.get(tabId).url,
          documentLifecycle: 'active', frameType: 'outermost_frame', errorOccurred: false };
      },
    },
    scripting: { async executeScript({ args, target, func }) {
      const operation = args[2];
      pageActions.push([target.tabId, operation]);
      if (['click', 'findClick'].includes(operation)) { clickMotion.push(args[5]); afterPreview?.(); }
      if (operation === 'type') onTypeCheck?.();
      const documentId = `document-${target.tabId}`;
      if (func.name === 'interactionInPage') {
        assert.deepEqual(target.documentIds, [documentId]);
        assert.equal(args[2], 'apply');
        pageLocalInputs.push(args[3]);
        if (args[3].kind === 'wheel') {
          assert.deepEqual(args[3], { kind: 'wheel', dx: 0, dy: 20, start: { ref: '@r1' } });
          assert.equal(args[4].href, tabs.get(target.tabId).url);
          assert.equal(args[4].requireHidden, !tabs.get(target.tabId).active);
          await onScrollScript?.();
        }
      }
      if (['click', 'findClick', 'confirmClick', 'clickReceipt', 'scroll', 'waitCursor', 'type', 'move', 'hover'].includes(operation)) {
        assert.deepEqual(target.documentIds, [documentId]);
      }
      if (operation === 'confirmClick' && !tabs.get(target.tabId).active) {
        assert.equal(args[4], true);
        assert.equal(args[5], tabs.get(target.tabId).url);
      }
      const value = args[2] === 'uniqueControl' ? { ref: '@r1' }
        : ['click', 'findClick', 'scroll', 'move', 'hover'].includes(operation) || args[3]?.kind === 'move' ? { x: 10, y: 10 }
        : operation !== 'waitCursor' || visible;
      return [{ frameId: 0, documentId, result: args.length === 1 ? true : { ok: true, value } }];
    } },
    tabs: {
      onUpdated: event(), onRemoved: event(),
      async get(id) { return tabs.get(id); },
      async update(id, options) {
        const tab = tabs.get(id);
        if (options.url) { tab.url = options.url; return tab; }
        assert.deepEqual(options, { active: true });
        for (const sibling of tabs.values()) if (sibling.windowId === tab.windowId) sibling.active = sibling === tab;
        return tab;
      },
      async remove(id) {
        tabs.delete(id);
        this.onRemoved.fire(id);
      },
      async create({ url, windowId, active }) {
        assert.equal(active, false);
        const tab = { id: ++nextTab, groupId: -1, windowId, url, active, status: 'complete' };
        tabs.set(tab.id, tab);
        return tab;
      },
      async query({ groupId, windowId }) {
        return [...tabs.values()].filter(tab =>
          (groupId === undefined || tab.groupId === groupId) && (windowId === undefined || tab.windowId === windowId));
      },
      async group({ groupId = groups.size + 1, tabIds, createProperties }) {
        if (createProperties) groups.set(groupId, createProperties);
        for (const id of tabIds) tabs.get(id).groupId = groupId;
        return groupId;
      },
    },
    tabGroups: {
      async get(id) { return groups.get(id); },
      async update(id, info) { Object.assign(groups.get(id), info); },
    },
  };
  try {
    await import('../extension/chrome/worker.js');
    const started = new Promise(resolve => chrome.runtime.onMessage.fire({ action: 'start' }, { url: 'popup' }, resolve));
    assert.deepEqual(await started, { ok: true });
    async function run(...args) {
      await port.onMessage.fire({ id: 'fixture', args });
      return port.reply.error ?? port.reply.value;
    }
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = async url => {
        assert.equal(url.href, new URL('../extension/shared/browser-instructions.md', import.meta.url).href);
        return new Response('# Built-in instructions');
      };
      assert.deepEqual(await run('instructions'), { browser: 'chrome', version: '1.2.3', instructions: '# Built-in instructions' });
      assert.match(await run('instructions', 'extra'), /no arguments/);
      const scope = await run('session-start', 'Instructions test');
      assert.match(await run('--session', scope.sessionId, 'instructions'), /cannot be scoped/);
      await run('--session', scope.sessionId, 'session-end');
    } finally { globalThis.fetch = originalFetch; }
    const savedWindow = normalWindow;
    normalWindow = { id: 2, type: 'app', incognito: false };
    assert.match(await run('open', 'https://example.test/'), /normal Chromium window/);
    assert.equal(tabs.size, 0);
    normalWindow = savedWindow;
    const a = await run('session-start', 'Checkout');
    const b = await run('session-start', 'Catalog');
    assert.notEqual(a.sessionId, b.sessionId);
    const first = await run('--session', a.sessionId, 'open', 'https://example.test/');
    normalWindow = { ...savedWindow, id: 2 };
    const sibling = await run('--session', a.sessionId, 'open', 'https://example.test/other');
    const second = await run('--session', b.sessionId, 'open', 'https://example.test/');
    assert.equal(tabs.get(first.tab).windowId, 1);
    assert.equal(tabs.get(sibling.tab).windowId, 1);
    assert.equal(tabs.get(second.tab).windowId, 2);
    assert.equal(first.active, false);
    assert.equal(sibling.active, false);
    assert.equal(second.active, false);
    assert.equal(first.group, sibling.group);
    assert.notEqual(first.group, second.group);
    await run('--session', a.sessionId, 'use', String(first.tab));
    assert.match(await run('--session', b.sessionId, 'use', String(first.tab)), /does not belong/);
    assert.match(await run('--session', b.sessionId, 'snapshot'), /Select a tab/);
    assert.match(await run('use', String(first.tab)), /does not belong/);
    await run('--session', b.sessionId, 'use', String(second.tab));
    assert.deepEqual(pageActions, [[first.tab, 'show'], [first.tab, 'clear'], [second.tab, 'show']]);
    assert.equal(groups.get(first.group).title, 'Checkout');
    assert.equal(groups.get(second.group).title, 'Catalog');
    assert.deepEqual(await run('--session', a.sessionId, 'session-end'), { ended: true });
    assert.deepEqual(await run('session-list'), [b]);
    assert.equal(tabs.size, 3);
    assert.equal(tabs.get(second.tab).active, false);
    const click = () => run('--session', b.sessionId, 'click', '@r1');
    assert.deepEqual(await click(), { x: 10, y: 10, dispatched: true, trusted: true });
    assert.equal(tabs.get(second.tab).active, false);
    assert.deepEqual(mouseEvents.splice(0), ['mousePressed', 'mouseReleased']);
    assert.deepEqual(pageActions.at(-1), [second.tab, 'clickReceipt']);
    onMouseEvent = ({ type }) => {
      if (type === 'mouseReleased') chrome.webNavigation.onCommitted.fire({ tabId: second.tab, frameId: 0 });
    };
    assert.match(await click(), /Click dispatched.*Inspect before retrying/);
    assert.deepEqual(mouseEvents.splice(0), ['mousePressed', 'mouseReleased']);
    onMouseEvent = undefined;
    afterPreview = () => { tabs.get(second.tab).active = true; };
    assert.match(await click(), /activation changed/);
    assert.deepEqual(mouseEvents, []);
    tabs.get(second.tab).active = false;
    afterPreview = () => chrome.webNavigation.onHistoryStateUpdated.fire({ tabId: second.tab, frameId: 0 });
    assert.match(await click(), /selected document changed/);
    assert.deepEqual(mouseEvents, []);
    afterPreview = undefined;
    tabs.get(second.tab).active = true; // User selects it manually, never the extension.
    assert.deepEqual(await click(), { x: 10, y: 10, dispatched: true });
    assert.deepEqual(mouseEvents, ['mouseMoved', 'mousePressed', 'mouseReleased']);
    visible = false;
    assert.match(await run('--session', b.sessionId, 'click', '@r1'), /not visible/);
    assert.deepEqual(mouseEvents, ['mouseMoved', 'mousePressed', 'mouseReleased', 'mouseMoved']);
    assert.deepEqual(clickMotion, [false, false, false, false, true, true]);

    const scopedB = (...args) => run('--session', b.sessionId, ...args);
    const scroll = () => scopedB('scroll', '20', '@r1');
    mouseEvents.length = 0;
    normalWindow = savedWindow; // Tab remains active in window 2, but window 1 has focus.
    for (const args of [['click', '@r1'], ['click', '10', '10'], ['find', 'role', 'button', '--name', 'Submit', 'click']]) {
      assert.match(await scopedB(...args), /Trusted click refused.*active in an unfocused Chromium window/);
    }
    assert.match(await scopedB('type', 'hello'), /requires the active tab in a focused window/);
    assert.equal(await scroll(), true);
    assert.deepEqual(await scopedB('move', '10', '10'), { x: 10, y: 10 });
    assert.deepEqual(await scopedB('hover', '@r1'), { x: 10, y: 10 });
    assert.deepEqual(pageLocalInputs.splice(0), [
      { kind: 'wheel', dx: 0, dy: 20, start: { ref: '@r1' } },
      { kind: 'move', start: { x: 10, y: 10 } }, { kind: 'move', start: { ref: '@r1' } },
    ]);
    assert.deepEqual(mouseEvents, []);
    assert.deepEqual(textEvents, []);
    normalWindow = { ...savedWindow, id: 2 };
    visible = true;
    assert.equal(await scopedB('type', 'hello'), true);
    assert.deepEqual(textEvents, ['hello']);
    onTypeCheck = () => { normalWindow = savedWindow; };
    assert.match(await scopedB('type', 'blocked'), /window focus or tab activation changed/);
    assert.deepEqual(textEvents, ['hello']);
    onTypeCheck = undefined;
    normalWindow = { ...savedWindow, id: 2 };
    afterPreview = () => { normalWindow = savedWindow; };
    assert.match(await click(), /window focus or tab activation changed/);
    assert.deepEqual(mouseEvents, []);
    afterPreview = undefined;
    normalWindow = { ...savedWindow, id: 2 };
    onMouseEvent = ({ type }) => {
      if (type !== 'mouseMoved') return;
      chrome.windows.onFocusChanged.fire(-1);
      chrome.windows.onFocusChanged.fire(2); // Focus lost and restored between observations.
    };
    assert.match(await click(), /window focus or tab activation changed/);
    assert.deepEqual(mouseEvents.splice(0), ['mouseMoved']);
    onMouseEvent = ({ type }) => { if (type === 'mousePressed') normalWindow = savedWindow; };
    assert.match(await click(), /interrupted after mouse press.*Inspect before retrying/);
    assert.deepEqual(mouseEvents.splice(0), ['mouseMoved', 'mousePressed']);
    tabs.get(second.tab).active = false;
    onMouseEvent = ({ type }) => { if (type === 'mousePressed') tabs.get(second.tab).active = true; };
    assert.match(await click(), /interrupted after mouse press.*tab activation changed/);
    assert.deepEqual(mouseEvents.splice(0), ['mousePressed']);
    normalWindow = { ...savedWindow, id: 2 };
    onMouseEvent = ({ type }) => { if (type === 'mouseMoved') normalWindow = savedWindow; };
    assert.match(await scroll(), /window focus or tab activation changed/);
    assert.deepEqual(mouseEvents.splice(0), ['mouseMoved']);
    normalWindow = { ...savedWindow, id: 2 };
    onMouseEvent = ({ type }) => {
      if (type === 'mousePressed') chrome.webNavigation.onCommitted.fire({ tabId: second.tab, frameId: 0 });
    };
    assert.match(await click(), /interrupted after mouse press.*selected document changed/);
    assert.deepEqual(mouseEvents.splice(0), ['mouseMoved', 'mousePressed']);
    onMouseEvent = undefined;
    assert.equal(await scroll(), true);
    assert.deepEqual(mouseEvents.splice(0), ['mouseMoved', 'mouseWheel']);
    tabs.get(second.tab).active = false;
    assert.equal(await scroll(), true);
    assert.deepEqual(mouseEvents, []);
    onScrollScript = () => chrome.webNavigation.onHistoryStateUpdated.fire({ tabId: second.tab, frameId: 0 });
    assert.match(await scroll(), /selected document changed/i);
    onScrollScript = undefined;

    // Simulate unresolved browser calls. Advancing the worker's clock releases
    // the bridge without retrying, even if the original call later resolves.
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    try {
      for (const step of ['mouseMoved', 'mouseWheel', 'page']) {
        const started = Promise.withResolvers();
        const pending = Promise.withResolvers();
        const hold = () => { started.resolve(); return pending.promise; };
        tabs.get(second.tab).active = step !== 'page';
        onMouseEvent = event => { if (event.type === step) return hold(); };
        onScrollScript = step === 'page' ? hold : undefined;
        const scrolling = scroll();
        await started.promise;
        assert.match(await run('status'), /Another command is running/);
        t.mock.timers.tick(3000);
        assert.match(await scrolling, /Scroll timed out.*Inspect before retrying/);
        assert.equal((await run('--session', b.sessionId, 'status')).tab, second.tab);
        pending.resolve();
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(mouseEvents.splice(0), step === 'page' ? [] :
          step === 'mouseMoved' ? ['mouseMoved'] : ['mouseMoved', 'mouseWheel']);
      }
    } finally {
      t.mock.timers.reset();
      onMouseEvent = onScrollScript = undefined;
      tabs.get(second.tab).active = true;
    }
    try {
      assert.match(await run('use', String(first.tab)), /Approval required/);
      assert.match(await run('use', String(sibling.tab)), /Approval required/);
      assert.deepEqual(mouseEvents, []);
      const popup = { name: 'tab-approval', sender: { id: 'fixture-extension', url: 'popup' },
        onDisconnect: event(), onMessage: event(), postMessage(message) { this.reply = message; } };
      chrome.runtime.id = popup.sender.id;
      chrome.runtime.onConnect.fire(popup);
      assert.equal(popup.reply.state, 'pending');
      await popup.onMessage.fire({ token: popup.reply.request.token, decision: 'allow' });
      assert.equal(popup.reply.state, 'allowed');
      try {
        assert.equal((await run('use', String(sibling.tab))).active, false);
        assert.deepEqual(await run('click', '@r1'), { x: 10, y: 10, dispatched: true, trusted: true });
        assert.deepEqual(mouseEvents.splice(0), ['mousePressed', 'mouseReleased']);
        assert.equal(await run('scroll', '20', '@r1'), true);
        assert.deepEqual(mouseEvents, []);
        assert.equal(tabs.get(sibling.tab).active, false);
        assert.equal(tabs.get(second.tab).active, true);
      } finally {
        popup.onDisconnect.fire();
      }
    } finally {
      await run('release');
    }

    const B = ['--session', b.sessionId];
    assert.match(await run('tab-show', String(second.tab)), /not owned/);
    assert.match(await run(...B, 'tab-close', String(first.tab)), /not owned/);
    assert.match(await run('tab-close', String(sibling.tab)), /not owned/);
    assert.match(await run(...B, 'tab-close', String(second.tab)), /active or pinned/);
    assert.equal((await run(...B, 'status')).tab, null);
    const extra = await run(...B, 'open', 'https://example.test/');
    normalWindow = savedWindow;
    assert.deepEqual(await run(...B, 'tab-show', String(extra.tab)),
      { tab: extra.tab, window: 2, active: true, focused: true });
    assert.equal(normalWindow.id, 2);
    assert.equal((await run(...B, 'status')).tab, null);
    assert.match(await run('tab-navigate', String(extra.tab), 'https://example.test/next'), /not owned/);
    await run(...B, 'use', String(extra.tab));
    assert.deepEqual(await run(...B, 'tab-navigate', String(second.tab), 'https://example.test/next'), { tab: second.tab, requested: true });
    assert.equal((await run(...B, 'status')).tab, extra.tab);
    assert.deepEqual(await run(...B, 'tab-navigate', String(extra.tab), 'https://example.test/'), { tab: extra.tab, requested: true });
    assert.equal((await run(...B, 'status')).tab, null);
    assert.deepEqual(await run(...B, 'tab-close', String(second.tab)), { tab: second.tab, closed: true });
    assert.match(await run(...B, 'tab-show', String(second.tab)), /not owned/);

    const sender = { id: chrome.runtime.id, url: 'popup' };
    const popup = message => new Promise(resolve => chrome.runtime.onMessage.fire(message, sender, resolve));
    const status = async () => (await popup({ action: 'status' })).windowPreference;
    const { bridgeId, windowId } = await status();
    assert.equal(windowId, null);
    const preference = { action: 'set-preferred-window', bridgeId, windowId: 3 };
    assert.equal(chrome.runtime.onMessage.fire(preference, { ...sender, tab: { id: extra.tab } }, assert.fail), false);
    const session = async name => ['--session', (await run('session-start', name)).sessionId];
    const open = async (...scope) => tabs.get((await run(...scope, 'open', 'https://example.test/')).tab);
    const unopened = await session('Started on automatic');
    assert.deepEqual(await popup(preference), { ok: true });
    assert.equal((await status()).windowId, 3);
    const tabSenderStatus = await new Promise(resolve =>
      chrome.runtime.onMessage.fire({ action: 'status' }, { ...sender, tab: { id: extra.tab } }, resolve));
    assert.equal(tabSenderStatus.windowPreference, undefined);
    const preferred = await session('Started with window 3');
    assert.deepEqual(await popup({ ...preference, windowId: 4 }), { ok: true });
    const movedPreference = await session('Started with window 4');
    const list = { action: 'list-window-sessions', bridgeId, windowId: 3 };
    assert.equal(chrome.runtime.onMessage.fire(list, { ...sender, tab: { id: extra.tab } }, assert.fail), false);
    assert.deepEqual(await popup(list), { sessions: [{ sessionId: preferred[1], name: 'Started with window 3' }] });
    assert.deepEqual(await popup({ ...list, windowId: 4 }), { sessions: [{ sessionId: movedPreference[1], name: 'Started with window 4' }] });
    assert.match((await popup({ ...list, windowId: -1 })).error, /normal/);
    assert.deepEqual(await popup({ ...preference, windowId: null }), { ok: true });
    assert.equal((await status()).windowId, null);
    assert.equal((await open(...B)).windowId, 2);
    assert.equal((await open(...unopened)).windowId, 2);
    const routed = await open(...preferred);
    assert.equal(routed.windowId, 3);
    assert.equal(routed.active, false);
    assert.equal((await open(...movedPreference)).windowId, 4);
    assert.equal((await open(...await session('Started after clear'))).windowId, 2);
    assert.equal(tabs.get(extra.tab).windowId, 2);
    assert.equal(tabs.get(extra.tab).active, true);
    assert.equal(normalWindow.id, 2);
  } finally {
    delete globalThis.chrome;
  }
});
