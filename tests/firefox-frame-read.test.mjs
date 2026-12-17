import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { deviceProfiles, parseDevice, gesturePoints } from '../extension/shared/viewport.mjs';
import { navigationEvents } from '../extension/firefox/frame-read.mjs';

const event = () => {
  const listeners = [];
  return { addListener: fn => listeners.push(fn),
    fire(...args) { let result; for (const fn of listeners) result = fn(...args); return result; } };
};

test('Firefox binds frame reads and screenshots to the owned, selected document and rechecks before disclosure', async () => {
  const top = { tabId: 2, frameId: 0, parentFrameId: -1, documentId: 'top', url: 'https://parent.example/' };
  const child = { tabId: 2, frameId: 4, parentFrameId: 0, parentDocumentId: 'top', documentId: 'child', url: 'https://child.example/private?q=secret' };
  const frames = new Map([[0, top], [4, child],
    [5, { ...child, frameId: 5, parentFrameId: 4, documentId: 'nested' }],
    [6, { ...child, frameId: 6, parentDocumentId: 'other-top', documentId: 'orphan' }],
    [7, { ...child, frameId: 7, documentId: 'opaque' }],
    [8, { ...child, frameId: 8, documentId: undefined }]]);
  const nav = Object.fromEntries(navigationEvents.map((name) => [name, event()]));
  let legacy = true, childGranted = true, owners = true, afterRead, wrongResultId, native;
  const injected = [];
  let ownedSelection = true, matched, wrongProfile = false, viewport, captureCalls = 0, onCapture, onProbe, badJpeg = false;
  let active = false, activeTabId = 2, feedbackToken;
  let userAgent, devicePixelRatio, screenArea, screenOrientation, touch, afterUA, afterInput, ignoreScale = false;
  const inputs = [];
  const measured = () => ({ ...(viewport ?? { width: 900, height: 600 }), userAgent: userAgent ?? 'Firefox',
    screenWidth: screenArea?.width ?? 1920, screenHeight: screenArea?.height ?? 1080,
    orientation: screenOrientation?.type ?? 'landscape-primary',
    devicePixelRatio: devicePixelRatio ?? 1, maxTouchPoints: 0, coarsePointer: false, hover: true });
  const styleRef = `@i${crypto.randomUUID()}:1`;
  let selectionKey, rootGranted = true, styleCalls = 0, afterStyle;
  let evalCalls = 0, afterEval, afterTiming, onGroupQuery;
  const timing = { type: 'navigate', responseStart: 1, domInteractive: 2, domContentLoaded: 3, load: 4 };
  const storage = {};
  const tabGroups = new Map();
  const membership = new Map();
  let ownedWindow = 1;
  const tab = (id) => ({ id, url: top.url, status: 'complete', windowId: id === 2 ? ownedWindow : 1,
    groupId: membership.get(id) ?? -1, active: active && id === activeTabId });
  globalThis.browser = {
    runtime: { id: 'vabu-test', onMessage: event(), getURL: () => 'popup', connectNative: () => native = {
      onMessage: event(), onDisconnect: event(), disconnect() {}, postMessage(message) {
        if (message.type === 'configure') queueMicrotask(() => this.onMessage.fire({ ready: true, socketName: 'firefox-default' }));
        else if (message.type === 'bidi') {
          const { method, params, requestId } = message;
          let result;
          if (method === 'contextsForUrl') {
            assert.equal(params.href, top.url);
            result = ['other', 'owned'];
          } else if (method === 'probeContext') {
            matched = !wrongProfile && params.context === 'owned' && params.nonce;
            result = true;
          } else if (method === 'emulation.setUserAgentOverride') {
            assert.deepEqual(params.contexts, ['owned']);
            userAgent = params.userAgent;
            afterUA?.();
            result = {};
          } else if (method === 'emulation.setScreenSettingsOverride') {
            assert.deepEqual(params.contexts, ['owned']);
            screenArea = params.screenArea;
            result = {};
          } else if (method === 'emulation.setScreenOrientationOverride') {
            assert.deepEqual(params.contexts, ['owned']);
            screenOrientation = params.screenOrientation;
            result = {};
          } else {
            assert.equal(params.context, 'owned');
            if (method === 'input.performActions') {
              inputs.push(params.actions);
              afterInput?.();
              result = {};
            } else if (method === 'browsingContext.setViewport') {
              if ('devicePixelRatio' in params && !ignoreScale) devicePixelRatio = params.devicePixelRatio;
              viewport = params.viewport;
              result = { unconfirmed: true };
            } else {
              assert.equal(method, 'browsingContext.captureScreenshot');
              const png = params.format.type === 'image/png';
              assert.deepEqual(params.format, png ? { type: 'image/png' } : { type: 'image/jpeg', quality: 0.8 });
              captureCalls++;
              onCapture?.();
              result = { data: png ? 'iVBORw0KGgo=' : badJpeg ? 'bad' : '/9j/2Q==' };
            }
          }
          queueMicrotask(() => this.onMessage.fire({ type: 'bidi', requestId, result }));
        } else this.reply = message;
      },
    } },
    storage: { local: { async get() { return { ...storage }; }, async set(settings) { Object.assign(storage, settings); } }, session: { async set() {} } },
    action: { async setBadgeText() {}, async setIcon() {} },
    permissions: { onRemoved: event(), async contains({ origins }) {
      return origins.every(origin => origin.includes('child.example') ? childGranted : rootGranted);
    } },
    windows: { async getLastFocused() { return { id: 1, type: 'normal' }; } },
    webNavigation: Object.assign(nav, {
      async getFrame({ tabId, frameId }) {
        const frame = frames.get(frameId);
        return frame && { ...frame, tabId, documentId: legacy ? undefined : frame.documentId };
      },
      async getAllFrames() { return [...frames.values()]; },
    }),
    tabGroups: { async get(id) { return tabGroups.get(id); }, async update(id, values) { Object.assign(tabGroups.get(id), values); } },
    tabs: { onRemoved: event(), onUpdated: event(), async get(id) { return tab(id); }, async create({ windowId }) { return { ...tab(2), windowId }; },
      async group({ groupId, tabIds, createProperties }) {
        if (groupId === undefined) {
          groupId = tabGroups.size + 1;
          tabGroups.set(groupId, { id: groupId, windowId: createProperties.windowId });
        }
        for (const id of tabIds) membership.set(id, groupId);
        return groupId;
      },
      captureVisibleTab: assert.fail, update: assert.fail,
      async query(options) {
        if ('groupId' in options) {
          const snapshot = [tab(1), tab(2)].filter(entry => entry.groupId === options.groupId);
          await onGroupQuery?.();
          return snapshot;
        }
        assert.deepEqual(options, { active: true, currentWindow: true });
        return [tab(activeTabId)];
      },
      captureTab: assert.fail,
      connect(id, details) {
        assert.deepEqual(details, { name: 'vabu-selected-document', ...(legacy || !ownedSelection ? { frameId: 0 } : { documentId: top.documentId }) });
        return { onMessage: event(), onDisconnect: event(), disconnect() {}, postMessage({ id, op, args }) {
          if (op === 'init') selectionKey = args[2];
          if (op === 'touchPreview') touch = args;
          if (op === 'touchCommit') assert.equal(args[0], touch[0]);
          const value = op === 'device' ? measured()
            : op === 'touchCommit' ? touch[1].map(point => point.ref ? { x: 12, y: 34 } : point)
            : op === 'viewportSize' ? viewport ?? { width: 900, height: 600 }
            : op === 'checkContext' ? args[0] === matched : op === 'inspect' ? { count: 1, items: [{ ref: styleRef }] } : undefined;
          this.onMessage.fire({ id, result: { ok: true, value } });
        } };
      },
    },
    scripting: { async executeScript({ target, files, func, args, world }) {
      if (target.frameIds) { assert.deepEqual(target.frameIds, [0]); assert.ok(files); return; }
      if (world === 'MAIN') {
        assert.deepEqual(target, { tabId: 2, documentIds: [top.documentId] });
        assert.equal(func.name, 'evalInPage');
        assert.deepEqual(args, [new URL(top.url).origin, top.url, 'document.title', 16384]);
        evalCalls++;
        afterEval?.();
        return [{ frameId: 0, documentId: top.documentId, result: '"Firefox fixture"' }];
      }
      assert.equal(world, 'ISOLATED');
      assert.equal(target.frameIds, undefined);
      assert.equal(target.documentIds.length, 1);
      const frame = [...frames.values()].find(({ documentId }) => documentId === target.documentIds[0]);
      assert.ok(frame);
      injected.push(frame.documentId);
      let result;
      if (func?.name === 'func') {
        assert.equal(frame.frameId, 0);
        assert.deepEqual(args, [new URL(top.url).origin, top.url]);
        onProbe?.();
        result = true;
      }
      if (func?.name === 'navigationTiming') {
        assert.deepEqual(args, [top.url]);
        result = timing;
        afterTiming?.();
      }
      if (func?.name === 'iframeOwnersInPage') result = owners;
      if (func?.name === 'frameTextInPage') {
        assert.deepEqual(args.slice(0, 3), [new URL(frame.url).origin, frame.url, 'https://parent.example']);
        result = frame.documentId === 'opaque' ? null : args[3] ? true : { text: 'safe', truncated: false };
        if (!args[3]) afterRead?.();
      }
      if (func?.name === 'inspectionPage') {
        if (args[2] === 'styles') {
          assert.equal(frame.frameId, 0);
          assert.deepEqual(args, ['https://parent.example', selectionKey, 'styles', styleRef, null, top.url]);
          styleCalls++;
          afterStyle?.();
          result = { ok: true, value: { styles: { color: 'rgb(0, 0, 0)' } } };
        } else {
          assert.equal(frame.frameId, child.frameId);
          assert.deepEqual(args[4], { parentHref: top.url, href: frame.url });
          result = { ok: true, value: true };
        }
      }
      if (func?.name === 'feedbackInPage') {
        assert.equal(frame.frameId, 0);
        assert.equal(args[0], top.url);
        feedbackToken = args[1];
        result = true;
      }
      return [{ frameId: frame.frameId, documentId: wrongResultId ?? frame.documentId, result }];
    } },
  };
  try {
    await import('../extension/firefox/background.mjs');
    assert.deepEqual(await browser.runtime.onMessage.fire({ action: 'start' }, { url: 'popup' }), { ok: true });
    async function send(...args) {
      await native.onMessage.fire({ id: 'fixture', args });
      return native.reply;
    }
    async function run(...args) {
      const reply = await send(...args);
      assert.equal(reply.error, undefined);
      return reply.value;
    }
    async function reject(pattern, ...args) {
      const reply = await send(...args);
      assert.match(reply.error, pattern);
      assert.equal(reply.value, undefined);
    }
    assert.deepEqual(await run('device', 'list'), { devices: deviceProfiles });
    ownedSelection = false;
    await run('use', '1');
    await reject(/opened by VABU/, 'device', 'status');
    await reject(/opened by VABU/, 'tap', '1', '2');
    ownedSelection = true;
    assert.equal(await run('url'), top.url);
    assert.deepEqual(await run('tab-info'), { tab: 1, origin: 'https://parent.example', window: 1, active: false });
    await reject(/Usage/, 'url', 'extra');
    await reject(/opened by VABU/, 'js', 'timing');
    await reject(/Usage/, 'js', 'timing', 'extra');
    await reject(/opened by VABU/, 'frame-list');
    await reject(/opened by VABU/, 'screenshot');
    await reject(/opened by VABU/, 'get', 'styles', styleRef);
    await reject(/opened by VABU/, 'eval', 'document.title');
    await reject(/Not supported/, 'enable-screenshots');
    assert.equal(await browser.runtime.onMessage.fire({ action: 'enable-screenshots' }, { url: 'popup' }), false);
    const { sessionId } = await run('session-start', 'Frames');
    const scoped = ['--session', sessionId];
    const { group } = await run(...scoped, 'open', top.url);
    await run(...scoped, 'use', '2');
    await reject(/require verified document IDs/, ...scoped, 'js', 'timing');
    await reject(/require verified document IDs/, ...scoped, 'frame-list');
    await reject(/require verified document IDs/, ...scoped, 'screenshot');
    await reject(/require verified document IDs/, ...scoped, 'get', 'styles', styleRef);
    await reject(/require verified document IDs/, ...scoped, 'eval', 'document.title');
    legacy = false;
    const normalUrl = top.url;
    top.url = 'http://127.0.0.1:4567/?private=query';
    await run(...scoped, 'use', '2');
    assert.equal(await run(...scoped, 'url'), top.url);
    assert.deepEqual(await run(...scoped, 'tab-info'), { tab: 2, origin: 'http://127.0.0.1:4567', window: 1, active: false });
    membership.set(1, group); // Timing does not require a managed group.
    assert.deepEqual(await run(...scoped, 'js', 'timing'), timing);
    membership.delete(1);
    let timingProbes = 0;
    onProbe = () => { if (++timingProbes === 3) rootGranted = false; };
    await reject(/Cannot verify/, ...scoped, 'js', 'timing');
    rootGranted = true;
    timingProbes = 0;
    await reject(/Cannot verify/, ...scoped, 'tab-info');
    rootGranted = true;
    onProbe = undefined;
    afterTiming = () => { rootGranted = false; };
    await reject(/Cannot verify/, ...scoped, 'js', 'timing');
    rootGranted = true;
    afterTiming = undefined;
    frames.set(0, { ...top, documentId: 'replacement' });
    await reject(/Cannot verify/, ...scoped, 'url');
    await reject(/Cannot verify/, ...scoped, 'tab-info');
    await reject(/Cannot verify/, ...scoped, 'js', 'timing');
    frames.set(0, top);
    const expression = [...scoped, 'eval', 'document.title'];
    const evalPopup = { url: 'popup', id: 'vabu-test' };
    const popupMessage = (action, token, sender = evalPopup) => browser.runtime.onMessage.fire({ action, token }, sender);
    const evalStatus = async () => (await popupMessage('status')).evalApproval;
    const setMode = (evalMode, sender = evalPopup) => browser.runtime.onMessage.fire({ action: 'set-eval-mode', evalMode }, sender);
    assert.equal((await popupMessage('status')).evalMode, 'ask');
    assert.equal((await popupMessage('status', null, { url: 'popup' })).evalMode, undefined);
    assert.equal(await setMode('allow', { ...evalPopup, tab: tab(2) }), false);
    assert.match((await setMode('always')).error, /Invalid eval mode/);
    await reject(/Select a tab for this VABU session/, 'eval', 'document.title');
    await reject(/Open the VABU popup/, ...expression);
    const first = await evalStatus();
    assert.deepEqual(first, { token: first.token, origin: 'http://127.0.0.1:4567', expression: 'document.title' });
    assert.equal(await popupMessage('eval-approve', first.token, { ...evalPopup, tab: tab(2) }), false);
    assert.equal(await popupMessage('eval-approve', first.token, { ...evalPopup, url: top.url }), false);
    assert.equal(await popupMessage('eval-approve', first.token, { ...evalPopup, id: 'wrong' }), false);
    assert.equal((await popupMessage('status', null, { url: 'popup' })).evalApproval, undefined);
    await reject(/Open the VABU popup/, ...expression);
    assert.equal(evalCalls, 0);
    assert.deepEqual(await popupMessage('eval-deny', first.token), { ok: true });
    assert.equal(await evalStatus(), undefined);
    await reject(/Open the VABU popup/, ...expression);
    assert.match((await popupMessage('eval-approve', first.token)).error, /stale/);
    assert.deepEqual(await popupMessage('eval-approve', (await evalStatus()).token), { ok: true });
    frames.set(0, { ...top, documentId: 'same-url-eval-reload' });
    await reject(/Cannot verify/, ...expression);
    assert.equal(evalCalls, 0);
    frames.set(0, top);
    await reject(/Open the VABU popup/, ...expression);
    await popupMessage('eval-approve', (await evalStatus()).token);
    assert.equal(await run(...expression), 'Firefox fixture');
    await reject(/Open the VABU popup/, ...expression);
    await popupMessage('eval-approve', (await evalStatus()).token);
    afterEval = () => { rootGranted = false; };
    await reject(/Cannot verify/, ...expression);
    assert.equal(evalCalls, 2);
    assert.equal(await evalStatus(), undefined);
    rootGranted = true;
    afterEval = undefined;
    await reject(/Open the VABU popup/, ...expression);
    const stale = (await evalStatus()).token;
    assert.deepEqual(await setMode('off'), { ok: true });
    assert.match((await popupMessage('eval-approve', stale)).error, /stale/);
    await reject(/Eval is off/, ...expression);
    assert.deepEqual(await setMode('ask'), { ok: true });
    await reject(/Open the VABU popup/, ...expression);
    membership.set(1, group);
    assert.match((await popupMessage('eval-approve', (await evalStatus()).token)).error, /Cannot verify/);
    membership.delete(1);
    assert.deepEqual(await setMode('allow'), { ok: true });
    assert.equal(await run(...expression), 'Firefox fixture');
    membership.delete(2);
    await reject(/Cannot verify/, ...expression);
    membership.set(2, group);
    membership.set(1, group);
    await reject(/Cannot verify/, ...expression);
    membership.delete(1);
    const groupApi = browser.tabGroups;
    delete browser.tabGroups;
    await reject(/VABU-managed group/, ...expression);
    await reject(/VABU-managed group/, ...scoped, 'get', 'styles', styleRef);
    browser.tabGroups = groupApi;
    afterEval = () => { membership.delete(2); };
    await reject(/Cannot verify/, ...expression);
    assert.equal(evalCalls, 4);
    afterEval = undefined;
    membership.set(2, group);
    top.url = normalUrl;
    await run(...scoped, 'use', '2');
    const { items: [{ ref }] } = await run(...scoped, 'inspect-query', '{"css":"p"}');
    const readStyle = [...scoped, 'get', 'styles', ref];
    assert.deepEqual(await run(...readStyle), { styles: { color: 'rgb(0, 0, 0)' } });
    await reject(/Select a tab for this VABU session/, 'get', 'styles', ref);
    membership.delete(2);
    await reject(/VABU-managed group/, ...readStyle);
    membership.set(2, group);
    ownedWindow = 2;
    await reject(/VABU-managed group/, ...readStyle);
    ownedWindow = 1;
    membership.set(1, group);
    await reject(/VABU-managed group/, ...readStyle);
    membership.delete(1);
    rootGranted = false;
    await reject(/Cannot verify/, ...readStyle);
    assert.equal(styleCalls, 1);
    rootGranted = true;

    // The query returns its pre-event snapshot on both the dispatch and reply paths.
    onGroupQuery = () => {
      membership.delete(2);
      browser.tabs.onUpdated.fire(2, { groupId: -1 });
    };
    await reject(/VABU-managed group/, ...readStyle);
    assert.equal(styleCalls, 1);
    membership.set(2, group);
    let queries = 0;
    onGroupQuery = () => {
      if (++queries !== 3) return;
      membership.set(1, group);
      browser.tabs.onUpdated.fire(1, { groupId: group });
    };
    const liveExpression = [...scoped, 'eval', 'document.title'];
    await reject(/Cannot verify/, ...liveExpression);
    assert.equal(evalCalls, 5);
    membership.delete(1);
    onGroupQuery = () => browser.tabs.onUpdated.fire(1, { title: 'Unrelated', status: 'complete' });
    assert.deepEqual(await run(...readStyle), { styles: { color: 'rgb(0, 0, 0)' } });
    onGroupQuery = undefined;
    afterStyle = () => frames.set(0, { ...top, documentId: 'same-url-style-reload' });
    await reject(/Cannot verify/, ...readStyle);
    frames.set(0, top);
    afterStyle = undefined;
    await reject(/Select a tab for this VABU session/, 'frame-list');
    childGranted = false;
    assert.deepEqual(await run(...scoped, 'frame-list'), []);
    childGranted = true;
    const list = () => run(...scoped, 'frame-list');
    const get = (id) => run(...scoped, 'frame-read', id);
    const [frame, ...rest] = await list();
    assert.deepEqual(rest, []);
    assert.deepEqual(frame, { id: frame.id, origin: 'https://child.example' });
    assert.equal(typeof frame.id, 'string');
    assert.deepEqual(await get(frame.id), { text: 'safe', truncated: false });
    assert.ok(!injected.includes('nested') && !injected.includes('orphan'));

    let [{ id }] = await list();
    assert.notEqual(id, frame.id);
    await reject(/Cannot verify/, ...scoped, 'frame-read', frame.id);
    [{ id }] = await list();
    wrongResultId = 'wrong';
    await reject(/Cannot verify/, ...scoped, 'frame-read', id);
    wrongResultId = undefined;
    [{ id }] = await list();
    afterRead = () => { frames.set(4, { ...child, documentId: 'replacement' }); };
    await reject(/Cannot verify/, ...scoped, 'frame-read', id); // Same URL and frame ID, different document.
    frames.set(4, child);
    [{ id }] = await list();
    afterRead = () => { nav.onHistoryStateUpdated.fire({ tabId: 2, frameId: 4 }); };
    await reject(/Cannot verify/, ...scoped, 'frame-read', id);
    [{ id }] = await list();
    afterRead = () => { childGranted = false; };
    await reject(/Cannot verify/, ...scoped, 'frame-read', id);
    childGranted = true;
    [{ id }] = await list();
    afterRead = () => { frames.set(0, { ...top, documentId: 'replacement-top' }); };
    await reject(/Cannot verify/, ...scoped, 'frame-read', id);
    frames.set(0, top);
    [{ id }] = await list();
    afterRead = () => { owners = false; };
    await reject(/Cannot verify/, ...scoped, 'frame-read', id);
    await reject(/Cannot verify/, ...scoped, 'frame-list');

    owners = true;
    child.documentId = 'known-live-child-document';
    assert.deepEqual(await run(...scoped, 'frames'), []);
    const oldChildUrl = child.url;
    child.url = new URL('direct', top.url).href;
    frames.delete(4);
    child.frameId = 32212254721;
    frames.set(child.frameId, child);
    assert.deepEqual(await run(...scoped, 'frames'), [{ frameId: child.frameId, documentId: child.documentId }]);
    const frameTerms = ['--frame', String(child.frameId), child.documentId];
    assert.deepEqual(await run(...scoped, 'inspect-wait', ...frameTerms, 'load', '1000'), { event: 'load' });
    assert.equal(await run(...scoped, 'inspect-query', ...frameTerms, '{"css":"button"}'), true);
    assert.equal(await run(...scoped, 'inspect-element', ...frameTerms, '{"css":"button"}'), true);
    assert.equal(await run(...scoped, 'inspect-click', ...frameTerms, styleRef), true);
    frames.set(child.frameId, { ...child, documentId: 'reloaded-same-frame-and-url' });
    await reject(/Cannot verify/, ...scoped, 'inspect-element', ...frameTerms, '{"css":"button"}');
    frames.delete(child.frameId);
    child.frameId = 4;
    frames.set(4, child);
    child.url = oldChildUrl;
    const popup = { url: 'popup', id: 'vabu-test' };
    const feedbackStart = () => browser.runtime.onMessage.fire({ action: 'feedback-start' }, popup);
    assert.match((await feedbackStart()).error, /Open a normal website tab/);
    active = true;
    activeTabId = 1;
    assert.deepEqual(await feedbackStart(), { ok: true });
    assert.deepEqual(await browser.runtime.onMessage.fire({ action: 'feedback-submit', token: feedbackToken,
      points: [{ note: 'Existing tab', target: null }] }, { id: 'vabu-test', frameId: 0, tab: tab(1), url: top.url }), { ok: true });
    assert.equal((await browser.runtime.onMessage.fire({ action: 'status' }, popup)).feedbackCount, 1);
    assert.equal(await browser.runtime.onMessage.fire({ action: 'feedback-list' }, { ...popup, tab: tab(1) }), false);
    assert.deepEqual(await browser.runtime.onMessage.fire({ action: 'feedback-list' }, popup),
      { total: 1, feedback: [{ page: top.url, target: null, note: 'Existing tab', workspace: null }] });
    assert.deepEqual(await run('feedback'), { feedback: [{ page: top.url, target: null, note: 'Existing tab' }] });
    activeTabId = 2;
    assert.deepEqual(await feedbackStart(), { ok: true }); // No <all_urls> needed for feedback.
    const message = { action: 'feedback-submit', points: [{ target: '#example', note: ' Comment ' }], token: feedbackToken };
    const sender = { id: popup.id, frameId: 0, url: top.url, tab: tab(2) };
    assert.match((await browser.runtime.onMessage.fire(message, { ...sender, frameId: 4 })).error, /current active document/);
    assert.deepEqual(await browser.runtime.onMessage.fire(message, sender), { ok: true });
    assert.match((await browser.runtime.onMessage.fire(message, sender)).error, /current active document/);
    assert.deepEqual(await run('feedback'), { feedback: [] });
    assert.deepEqual(await run(...scoped, 'feedback'), { feedback: [{ page: top.url, target: '#example', note: 'Comment' }] });
    assert.deepEqual(await run(...scoped, 'feedback'), { feedback: [] });
    active = false;

    const capture = [...scoped, 'screenshot'];
    const reselect = () => run(...scoped, 'use', '2');
    await reject(/Select a tab for this VABU session/, 'screenshot');
    wrongProfile = true;
    await reject(/Cannot match/, ...capture);
    await reject(/Cannot match/, ...scoped, 'device', 'iphone-15');
    await reject(/Cannot match/, ...scoped, 'swipe', 'up');
    assert.equal(userAgent, undefined);
    assert.equal(inputs.length, 0);
    assert.equal(captureCalls, 0);
    wrongProfile = false;
    assert.deepEqual(await run(...scoped, 'viewport', '390', '844'), { width: 390, height: 844 });
    assert.deepEqual(viewport, { width: 390, height: 844 });
    assert.deepEqual(await run(...scoped, 'viewport', 'reset'), { reset: true });
    assert.equal(viewport, null);

    const device = (...terms) => run(...scoped, 'device', ...terms);
    const profile = parseDevice(['iphone-15', '--landscape']);
    const applied = await device('iphone-15', '--landscape');
    assert.deepEqual(viewport, { width: profile.width, height: profile.height });
    assert.equal(userAgent, profile.userAgent);
    assert.equal(devicePixelRatio, profile.devicePixelRatio);
    assert.deepEqual(screenArea, viewport);
    assert.deepEqual(screenOrientation, { natural: 'portrait', type: 'landscape-primary' });
    assert.deepEqual(applied, { device: profile, measured: measured(), mobileLayout: false });
    nav.onBeforeNavigate.fire({ tabId: 2, frameId: 0 });
    await reject(/opened by VABU/, ...scoped, 'device', 'status');
    await reject(/device reset/, ...scoped, 'session-end');
    await reselect();
    assert.deepEqual(await device('status'), applied);
    await run(...scoped, 'viewport', '400', '500');
    assert.equal(userAgent, null);
    assert.equal(devicePixelRatio, null);
    assert.equal(screenArea, null);
    assert.equal(screenOrientation, null);
    assert.equal((await device('status')).device, null);
    await device('pixel-8');
    assert.deepEqual(screenOrientation, { natural: 'portrait', type: 'portrait-primary' });
    screenOrientation.type = 'landscape-primary';
    assert.equal((await device('status')).device, null);
    assert.deepEqual(await device('reset'), { reset: true });
    assert.equal(viewport, null);
    assert.equal(userAgent, null);
    assert.equal(devicePixelRatio, null);
    assert.equal(screenArea, null);
    assert.equal(screenOrientation, null);
    ignoreScale = true;
    await reject(/did not confirm/, ...scoped, 'device', 'pixel-8');
    ignoreScale = false;
    await device('reset');
    afterUA = () => browser.permissions.onRemoved.fire({ origins: ['https://parent.example/*'] });
    await reject(/Cannot verify/, ...scoped, 'device', 'iphone-15');
    assert.equal(viewport, null);
    assert.equal(screenArea, null);
    afterUA = undefined;
    await reselect();
    await run(...scoped, 'viewport', 'reset');
    assert.equal(userAgent, null);

    await reject(/outside the viewport/, ...scoped, 'tap', '900', '0');
    assert.deepEqual(await run(...scoped, 'tap', '@r1'), { dispatched: true, trusted: true, x: 12, y: 34 });
    assert.deepEqual(inputs, [[{ type: 'pointer', id: 'touch', parameters: { pointerType: 'touch' }, actions: [
      { type: 'pointerMove', x: 12, y: 34, duration: 0 }, { type: 'pointerDown', button: 0 }, { type: 'pointerUp', button: 0 },
    ] }]]);
    const points = gesturePoints({ direction: 'left', x: 500, y: 123 }, 900, 600);
    assert.deepEqual(await run(...scoped, 'swipe', 'left', '500', '123'),
      { dispatched: true, trusted: true, start: points[0], end: points.at(-1) });
    const moves = inputs[1][0].actions.filter(action => action.type === 'pointerMove');
    assert.deepEqual(moves.map(({ x, y }) => ({ x, y })), points);
    afterInput = () => nav.onBeforeNavigate.fire({ tabId: 2, frameId: 0 });
    await reject(/indeterminate/, ...scoped, 'tap', '10', '20');
    assert.equal(inputs.length, 3);
    afterInput = undefined;
    await reselect();
    assert.equal(await run(...capture), '/9j/2Q==');
    const options = JSON.stringify({ format: 'png', ifChanged: true });
    assert.deepEqual(await run(...capture, options), { format: 'png', changedRatio: 1, data: 'iVBORw0KGgo=' });
    assert.deepEqual(await run(...capture, options), { format: 'png', changedRatio: 0, unchanged: true });
    badJpeg = true;
    await reject(/Invalid or oversized JPEG/, ...capture);
    badJpeg = false;
    onCapture = () => { rootGranted = false; };
    await reject(/Cannot verify/, ...capture);
    rootGranted = true;
    onCapture = () => browser.permissions.onRemoved.fire({ origins: ['https://parent.example/*'] });
    await reject(/Cannot verify/, ...capture); // Revoked and restored before the post-check.
    await reselect();
    onCapture = () => frames.set(0, { ...top, documentId: 'replacement-top' });
    await reject(/Cannot verify/, ...capture); // Same URL, different root document.
    frames.set(0, top);
    onCapture = undefined;
    onProbe = () => nav.onHistoryStateUpdated.fire({ tabId: 2, frameId: 0 });
    const previousCalls = captureCalls;
    await reject(/Cannot verify/, ...capture);
    assert.equal(captureCalls, previousCalls);
    await reselect();
    let probes = 0;
    onProbe = () => { if (++probes === 3) nav.onBeforeNavigate.fire({ tabId: 2, frameId: 0 }); };
    await reject(/Cannot verify/, ...capture); // Transient change during final verification.
    assert.equal(captureCalls, previousCalls + 1);
    await reselect();
    probes = 0;
    onProbe = () => { if (++probes === 3) rootGranted = false; };
    await reject(/Cannot verify/, ...capture);
    rootGranted = true;
    onProbe = undefined;
    await run(...scoped, 'release');
    await reject(/opened by VABU/, ...capture);
    await browser.runtime.onMessage.fire({ action: 'stop' }, { url: 'popup' });
    await browser.runtime.onMessage.fire({ action: 'start' }, { url: 'popup' });
    ownedSelection = false;
    await run('use', '2');
    await reject(/opened by VABU/, 'screenshot');
  } finally {
    delete globalThis.browser;
  }
});

test('Firefox does not request all-sites screenshot access', async () => {
  const manifest = JSON.parse(await readFile(new URL('../extension/firefox/manifest.json', import.meta.url), 'utf8'));
  assert.ok(manifest.permissions.includes('webNavigation'));
  assert.ok(!manifest.optional_host_permissions?.includes('<all_urls>'));
  assert.ok(![...manifest.permissions, ...manifest.host_permissions, ...(manifest.optional_permissions ?? [])].includes('<all_urls>'));
  for (const permission of ['debugger', 'activeTab']) assert.ok(!manifest.permissions.includes(permission));
});
