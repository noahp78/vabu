import { domainPattern, hasHostAccess, webUrl } from '../shared/domains.js';
import { isToolbarPopup, setBridgeIcon } from '../shared/toolbar.mjs';
import { defaultSocketNames, socketNameError, validSocketName } from '../shared/socket-name.mjs';
import { commands as interaction } from '../shared/interaction.mjs';
import { commands as inspection, inspectionPage, isFrameInspection, runListedFrameInspection, getStyles } from '../shared/inspection.mjs';
import { commands as scoped } from '../shared/scoped-snapshot.mjs';
import { commands as find } from '../shared/find-click.mjs';
import { commands as wait } from '../shared/wait.mjs';
import { commands as get } from '../shared/get-element.mjs';
import { captureOptions, captureResponse, validateCapture } from '../shared/capture-jpeg.mjs';
import { feedbackCount, handleFeedback, invalidateFeedback, listFeedback, takeFeedback } from '../shared/feedback.mjs';
import { forgetWorkspaceWindow, groupNewTab, listWindowSessions, manageOwnedTab, openBackgroundTab, setPreferredWindow, watchManagedGroup, windowPreferenceStatus } from '../shared/tab-lifecycle.mjs';
import { browserInstructions } from '../shared/browser-instructions.mjs';
import { createEvalApproval } from '../shared/eval.mjs';
import { navigationTiming } from '../shared/navigation-timing.mjs';
import { createFirefoxFrameScope, hasDocumentId, hasFrameApis, injectDocument, navigationEvents, unavailable } from './frame-read.mjs';
import { deviceProfiles, gesturePoints, parseDevice, parseGesture, parseViewport } from '../shared/viewport.mjs';
import { bidiClient, bindContext, inputSources } from './bidi.mjs';

const browser = globalThis.browser;
const channel = 'vabu-selected-document';
let bridge;
let bridgeError;
let bridgeTransition = Promise.resolve();
let bridgeIntent = 0;
let selected;
const evalApproval = createEvalApproval(browser);
const managedGroup = watchManagedGroup(browser);

function release(s = selected) {
  if (!s || s !== selected) return;
  selected = undefined;
  managedGroup.clear();
  evalApproval.clear(s);
  s.port?.disconnect();
  s.pending?.reject(new Error('Selected document changed or was released'));
}

function stop(connection, error) {
  if (bridge !== connection) return;
  bridge = undefined;
  bridgeError = error;
  release();
  connection.port.disconnect();
  connection.reject(new Error(error || 'Bridge stopped'));
  void setBridgeIcon(browser.action, false);
  void browser.action.setBadgeText({ text: error ? 'ERR' : '' }).catch(() => {});
}

function start(socketOverride) {
  const socketName = socketOverride ?? defaultSocketName;
  const port = browser.runtime.connectNative('local.vabu');
  const { promise: ready, resolve, reject } = Promise.withResolvers();
  const connection = bridge = { port, socketName, socketOverride, ready, reject, online: false, busy: false,
    viewports: new Map(), workspaces: new Map(), groups: new Map(), ownedTabs: new Set(), windowPreferenceBridgeId: crypto.randomUUID() };
  connection.bidi = bidiClient(port, () => connection.commandId);
  port.onDisconnect.addListener(() => stop(connection, port.error?.message || 'Native host disconnected'));
  port.onMessage.addListener(async (msg) => {
    if (bridge !== connection) return;
    if (typeof msg?.startupError === 'string') return stop(connection, msg.startupError);
    if (msg?.ready === true && !connection.online) {
      if (msg.socketName !== socketName) return stop(connection, 'Unexpected native host readiness. Update the VABU native host and reconnect.');
      connection.online = true;
      resolve();
      void setBridgeIcon(browser.action, true);
      void browser.action.setBadgeText({ text: '' }).catch(() => {});
      return;
    }
    if (!connection.online || typeof msg?.id !== 'string') return;
    if (connection.busy) return port.postMessage({ id: msg.id, error: 'Another command is running' });
    connection.busy = true;
    connection.commandId = msg.id;
    try {
      let beforeReply, assertCurrent;
      const value = await command(connection, msg.args, (check, verify) => { beforeReply = check; assertCurrent = verify; });
      if (beforeReply) await beforeReply();
      assertCurrent?.();
      if (bridge === connection) port.postMessage({ id: msg.id, value });
    } catch (error) {
      if (bridge === connection) port.postMessage({ id: msg.id, error: error.message });
    } finally {
      connection.commandId = undefined;
      connection.busy = false;
    }
  });
  try { port.postMessage({ type: 'configure', socketName }); }
  catch (error) { stop(connection, error.message); }
  return ready;
}

const defaultSocketName = defaultSocketNames.firefox;
const invalidSavedSocketName = 'Saved socket name is invalid; choose a new name or clear it.';

async function storedSocketName() {
  return (await browser.storage.local.get('bridgeSocketName')).bridgeSocketName ?? null;
}

async function changeBridge(action, value) {
  const intent = ['start', 'stop'].includes(action) ? ++bridgeIntent : bridgeIntent;
  const transition = bridgeTransition.then(async () => {
    if (action === 'status') {
      const saved = bridge ? bridge.socketOverride : await storedSocketName();
      const socketOverride = validSocketName(saved) ? saved : null;
      return { browser: 'firefox', connected: bridge?.online === true, starting: !!bridge && !bridge.online,
        autostart: (await browser.storage.local.get('bridgeAutostart')).bridgeAutostart !== false,
        socketName: bridge?.socketName ?? socketOverride ?? defaultSocketName, socketOverride,
        bridgeError: bridgeError ?? (saved === socketOverride ? undefined : invalidSavedSocketName) };
    }
    if (action === 'set-socket') {
      if (bridge) throw new Error('Stop the local bridge before changing its socket name');
      if (value !== null && !validSocketName(value)) throw new Error(socketNameError);
      await browser.storage.local.set({ bridgeSocketName: value });
      if (bridgeError) void browser.action.setBadgeText({ text: '' }).catch(() => {});
      bridgeError = undefined;
      return;
    }
    if (action === 'set-autostart') {
      if (typeof value !== 'boolean') throw new Error('Invalid autostart setting');
      if (value) await browser.storage.session.set({ bridgeMode: 'stopped' });
      await browser.storage.local.set({ bridgeAutostart: value });
      return;
    }
    if (action === 'stop') {
      try {
        if (bridge) stop(bridge);
        else if (bridgeError) void browser.action.setBadgeText({ text: '' }).catch(() => {});
        bridgeError = undefined;
      } finally {
        await browser.storage.session.set({ bridgeMode: 'stopped' });
      }
      return;
    }
    if (action === 'auto' && (bridge || (await browser.storage.session.get('bridgeMode')).bridgeMode !== undefined
      || (await browser.storage.local.get('bridgeAutostart')).bridgeAutostart === false)) return;
    if (intent !== bridgeIntent) throw new Error('Bridge request superseded');
    await browser.storage.session.set({ bridgeMode: 'attempted' });
    if (intent !== bridgeIntent) throw new Error('Bridge request superseded');
    if (bridge) return { ready: bridge.ready };
    try {
      const saved = await storedSocketName();
      if (saved !== null && !validSocketName(saved)) throw new Error(invalidSavedSocketName);
      if (intent !== bridgeIntent) throw new Error('Bridge request superseded');
      bridgeError = undefined;
      const ready = start(saved);
      if (action === 'auto') void ready.catch(() => {});
      else return { ready };
    } catch (error) {
      bridgeError = error.message;
      throw error;
    }
  });
  bridgeTransition = transition.catch(() => {});
  const result = await transition;
  return result?.ready ?? result;
}

function tryAutoStart() {
  return changeBridge('auto').catch(() => {});
}

browser.runtime.onStartup?.addListener(tryAutoStart);
browser.runtime.onInstalled?.addListener(tryAutoStart);

browser.runtime.onMessage.addListener((message, sender) => {
  if (['feedback-start', 'feedback-recall', 'feedback-submit'].includes(message?.action)) {
    const connection = bridge;
    return handleFeedback(browser, connection, () => bridge, id =>
      [...connection.workspaces.values()].find(workspace => workspace.ownedTabs.has(id)) ?? connection,
    message, sender)
      .catch(error => ({ error: error.message }));
  }
  if (message?.action === 'list-window-sessions') {
    if (!isToolbarPopup(browser.runtime, sender)) return false;
    return listWindowSessions(browser, () => bridge, message).catch(error => ({ error: error.message }));
  }
  if (message?.action === 'set-preferred-window') {
    if (!isToolbarPopup(browser.runtime, sender)) return false;
    return setPreferredWindow(browser, () => bridge, message).catch(error => ({ error: error.message }));
  }
  if (message?.action === 'feedback-list') {
    if (!isToolbarPopup(browser.runtime, sender)) return false;
    return Promise.resolve(listFeedback(bridge));
  }
  if (['eval-approve', 'eval-deny', 'set-eval-mode'].includes(message?.action)) {
    if (!isToolbarPopup(browser.runtime, sender)) return false;
    const result = message.action === 'set-eval-mode' ? evalApproval.setMode(message.evalMode)
      : evalApproval.decide(message.action, message.token);
    return result.catch(error => ({ error: error.message }));
  }
  if (sender.url !== browser.runtime.getURL('shared/popup.html') || !['status', 'start', 'stop', 'set-socket', 'set-autostart'].includes(message?.action)) return false;
  const response = message.action === 'status'
    ? tryAutoStart().then(() => changeBridge('status')).then(async status => ({
      ...status, ...(isToolbarPopup(browser.runtime, sender) ? {
        ...await evalApproval.status(), feedbackCount: feedbackCount(bridge), windowPreference: windowPreferenceStatus(bridge),
      } : {}),
    }))
    : changeBridge(message.action, message.action === 'set-autostart' ? message.autostart : message.socketOverride);
  return response.then(result => result ?? { ok: true }, error => ({ error: error.message }));
});

browser.windows?.onRemoved?.addListener((id) => forgetWorkspaceWindow(bridge, id));
browser.tabs.onRemoved.addListener((id) => {
  invalidateFeedback(bridge, id);
  if (id === selected?.id) release();
  bridge?.viewports.delete(id);
  bridge?.ownedTabs.delete(id);
  for (const workspace of bridge?.workspaces.values() ?? []) workspace.ownedTabs.delete(id);
});
browser.tabs.onUpdated.addListener((id, change) => {
  if (change.status === 'loading' || change.discarded || change.pendingUrl || Object.hasOwn(change, 'url')) invalidateFeedback(bridge, id);
  if (id === selected?.id && (change.status === 'loading' || change.discarded === true || change.pendingUrl
    || (Object.hasOwn(change, 'url') && change.url !== selected.href))) release();
});
browser.permissions.onRemoved.addListener(({ origins, permissions }) => {
  if (origins?.length || permissions?.some(permission => ['scripting', 'webNavigation'].includes(permission))) {
    invalidateFeedback(bridge);
    release();
  }
});

const frameApis = hasFrameApis(browser);
if (frameApis) {
  for (const name of navigationEvents) browser.webNavigation[name].addListener(({ tabId, frameId }) => {
    if (frameId === 0) invalidateFeedback(bridge, tabId);
    if (selected?.id !== tabId) return;
    selected.frameScope = selected.frameInspectionScope = undefined;
    if (frameId === 0 && selected.documentId) release();
  });
}

async function allowed(tab) {
  try {
    if (tab.incognito) return;
    const url = webUrl(tab.url);
    if (await hasHostAccess(browser.permissions, url)) return url;
  } catch {}
}

const info = (tab, url) => ({ tab: tab.id, origin: url.origin, active: tab.active });

async function current(s) {
  if (!s || selected !== s) throw new Error('Select an allowed Firefox tab with use TAB_ID');
  const tab = await browser.tabs.get(s.id);
  const url = await allowed(tab);
  if (selected !== s || url?.href !== s.href || tab.status === 'loading') {
    release(s);
    throw new Error('Selected document changed or Firefox site access was denied');
  }
  return info(tab, url);
}

async function page(s, op, ...args) {
  await current(s);
  if (s.pending) throw new Error('Another Firefox page operation is running');
  const id = crypto.randomUUID();
  const { promise, resolve, reject } = Promise.withResolvers();
  s.pending = { id, resolve, reject };
  const timer = setTimeout(() => release(s), 1700);
  try {
    s.port.postMessage({ id, op, args });
    let result;
    try {
      result = await promise;
      await current(s);
    } catch (error) {
      if ((op === 'interaction' && args[0] === 'commit') || (op === 'findInteraction' && args[1] === 'commit')) {
        throw new Error(`Firefox interaction outcome indeterminate after dispatch: ${error.message}. Inspect before retrying`);
      }
      throw error;
    }
    if (result?.ok !== true) throw new Error(result?.error || 'Firefox page operation failed');
    return result.value;
  } finally {
    clearTimeout(timer);
    s.pending = undefined;
  }
}

async function select(connection, id, workspace) {
  const tab = await browser.tabs.get(id);
  const url = await allowed(tab);
  if (!url || tab.status === 'loading') throw new Error('Firefox has not granted access to a loaded HTTP(S) document in this tab');
  if (bridge !== connection) throw new Error('Bridge stopped');
  release();
  const s = selected = { id, workspace, href: url.href, origin: url.origin, key: crypto.randomUUID(),
    windowId: tab.windowId, groupId: tab.groupId };
  try {
    const frame = frameApis && (workspace ?? connection).ownedTabs.has(id)
      && await browser.webNavigation.getFrame({ tabId: id, frameId: 0 });
    const script = { files: ['firefox/content.js'] };
    const connect = { name: channel };
    if (hasDocumentId(frame?.documentId)) {
      if (frame.tabId !== id || frame.frameId !== 0 || frame.parentFrameId !== -1 || frame.url !== s.href || selected !== s) throw unavailable();
      s.documentId = connect.documentId = frame.documentId;
      await injectDocument(browser, id, frame, script);
    } else {
      // Existing user tabs and older Firefox keep the top-document port only.
      await browser.scripting.executeScript({ target: { tabId: id, frameIds: [0] }, ...script });
      connect.frameId = 0;
    }
    await current(s);
    const port = s.port = browser.tabs.connect(id, connect);
    port.onDisconnect.addListener(() => release(s));
    port.onMessage.addListener(({ id, result }) => {
      if (id === s.pending?.id) s.pending.resolve(result);
    });
    await page(s, 'init', s.href, s.origin, s.key);
    return await current(s);
  } catch (error) {
    release(s);
    // Firefox may restrict injection even when the manifest host permission matches.
    throw new Error(`Cannot select this Firefox document: ${error.message}`);
  }
}

async function waitForUrl(connection, s, terms) {
  if (!s) return current(s);
  const { id, origin } = s;
  // Observe browser metadata only; navigation still destroys the input port and refs.
  let invalid = false;
  let revision = 0;
  const stopObserving = () => { invalid = true; };
  const removed = (tabId) => { if (tabId === id) stopObserving(); };
  const permissionsRemoved = ({ origins }) => { if (origins?.length) stopObserving(); };
  const updated = (tabId, change) => {
    if (tabId !== id || (!Object.hasOwn(change, 'url') && !change.status)) return;
    revision++;
    if (Object.hasOwn(change, 'url')) {
      try { if (webUrl(change.url).origin !== origin) stopObserving(); }
      catch { stopObserving(); }
    }
  };
  browser.tabs.onRemoved.addListener(removed);
  browser.tabs.onUpdated.addListener(updated);
  browser.permissions.onRemoved.addListener(permissionsRemoved);
  const assertObservable = () => {
    if (invalid || bridge !== connection) throw new Error('Firefox URL observation ended');
  };
  try {
    await current(s);
    return await wait.wait(terms, {
      origin,
      observeWait: async (_, value) => {
        assertObservable();
        const version = revision;
        const tab = await browser.tabs.get(id);
        const url = await allowed(tab);
        assertObservable();
        if (url?.origin !== origin) throw new Error('Firefox tab origin or access changed');
        if (tab.status === 'loading' || url.href !== s.href) release(s);
        return revision === version && tab.status === 'complete' && url.href === value;
      },
    });
  } finally {
    stopObserving();
    browser.tabs.onRemoved.removeListener(removed);
    browser.tabs.onUpdated.removeListener(updated);
    browser.permissions.onRemoved.removeListener(permissionsRemoved);
  }
}

async function runFrameCommand(connection, workspace, s, verb, terms, setBeforeReply) {
  const inspection = isFrameInspection(verb, terms);
  if (verb === 'frames' && terms.length) throw new Error('Usage: frames');
  if (!inspection && terms.length !== (verb === 'frame-list' ? 0 : 1)) throw new Error('Usage: frame-list | frame-read FRAME_ID');
  const owner = workspace ?? connection;
  if (!s || !owner.ownedTabs.has(s.id)) throw new Error('Select a tab opened by VABU in this bridge and workspace first');
  if (!s.documentId) throw new Error('Firefox iframe reads require verified document IDs (Firefox 153+)');
  const field = inspection ? 'frameInspectionScope' : 'frameScope';
  let scope = s[field];
  const assertCurrent = () => {
    if (bridge !== connection || selected !== s || !owner.ownedTabs.has(s.id) || s[field] !== scope) throw unavailable();
  };
  if (verb === 'frame-list' || verb === 'frames') scope = s[field] = createFirefoxFrameScope(browser, s, assertCurrent);
  if (inspection) return runListedFrameInspection(verb, terms, scope, assertCurrent, setBeforeReply);
  try {
    let value;
    if (verb === 'frame-list') {
      value = await scope.discover();
    } else {
      const child = scope?.frames.get(terms[0]);
      if (!child) throw unavailable();
      value = await scope.read(child);
    }
    setBeforeReply(undefined, assertCurrent);
    return value;
  } catch {
    if (s.frameScope === scope) s.frameScope = undefined;
    throw unavailable();
  }
}

function ownedDocumentScope(connection, workspace, s, feature) {
  const owner = workspace ?? connection;
  if (!s || !owner.ownedTabs.has(s.id)) throw new Error('Select a tab opened by VABU in this bridge and workspace first');
  if (!frameApis || !s.documentId) {
    throw new Error(`Firefox ${feature} require verified document IDs (Firefox 153+)`);
  }
  const { id, documentId, href, origin } = s;
  const changed = () => new Error('Cannot verify the selected Firefox document; use the tab again');
  // Existing tab, root navigation, port and permission listeners permanently
  // release this selection, including for changes that revert during awaits.
  const assertCurrent = () => {
    if (bridge !== connection || selected !== s || s.workspace !== workspace
      || !owner.ownedTabs.has(id) || s.documentId !== documentId) throw changed();
  };
  const verify = async () => {
    assertCurrent();
    const tab = await browser.tabs.get(id);
    const frame = await browser.webNavigation.getFrame({ tabId: id, frameId: 0 });
    if (tab.id !== id || tab.incognito || tab.discarded || tab.pendingUrl || tab.status !== 'complete' || tab.url !== href
      || frame?.tabId !== id || frame.frameId !== 0 || frame.parentFrameId !== -1 || frame.documentId !== documentId
      || frame.url !== href || frame.errorOccurred === true) throw changed();
    assertCurrent();
    // Prove Firefox still authorizes the exact document (not merely its URL).
    if (await injectDocument(browser, id, frame, {
      func: (expectedOrigin, expectedHref) => window === window.top && window.origin === expectedOrigin
        && location.origin === expectedOrigin && location.href === expectedHref,
      args: [origin, href],
    }).catch(() => false) !== true) throw changed();
    if (!await browser.permissions.contains({ origins: [domainPattern(webUrl(href))] })) throw changed();
    assertCurrent();
    return info(tab, webUrl(href));
  };
  return { id, documentId, href, origin, owner, verify, assertCurrent };
}

function groupedDocumentScope(connection, workspace, s, feature) {
  const document = ownedDocumentScope(connection, workspace, s, feature);
  const { owner } = document;
  const group = managedGroup.pin(owner, s, id => owner.ownedTabs.has(id));
  const assertCurrent = () => {
    document.assertCurrent();
    group.assertCurrent();
  };
  return { ...document, assertCurrent,
    async verify() {
      assertCurrent();
      await document.verify();
      await group.verify();
      assertCurrent();
    } };
}

function runStyles(connection, workspace, s, terms, setBeforeReply) {
  const scope = groupedDocumentScope(connection, workspace, s, 'computed styles');
  const { id, documentId, origin, href } = scope;
  return getStyles(terms, { ...scope, run: (operation, ref) =>
    injectDocument(browser, id, { documentId, frameId: 0 }, {
      func: inspectionPage, args: [origin, s.key, operation, ref, null, href],
    }),
  }, setBeforeReply);
}

async function bidiScope(connection, workspace, s, feature) {
  const scope = ownedDocumentScope(connection, workspace, s, feature);
  const context = await bindContext(connection.bidi, scope, (...params) => page(s, ...params));
  scope.assertCurrent();
  return { ...scope, context };
}

async function measureDevice(s) {
  const measured = await page(s, 'device');
  if (!measured) throw new Error('Cannot measure the selected Firefox document');
  return measured;
}

function matchesOverrides(expected, measured) {
  // Gecko rounds fractional scale factors to integral app units per device pixel.
  return Math.abs(expected.devicePixelRatio - measured.devicePixelRatio) < 0.02 && expected.userAgent === measured.userAgent
    && expected.screenWidth === measured.screenWidth && expected.screenHeight === measured.screenHeight
    && expected.orientation === measured.orientation;
}

async function runViewport(connection, workspace, s, viewport, setBeforeReply, device) {
  const { context, verify, assertCurrent } = await bidiScope(connection, workspace, s, 'viewport changes');
  const previous = connection.viewports.get(s.id);
  const changeDevice = device !== undefined || !!previous?.baseline;
  const baseline = changeDevice && (previous?.baseline ?? await measureDevice(s));
  const overrides = device ? { userAgent: device.userAgent, devicePixelRatio: device.devicePixelRatio,
    screenWidth: device.width, screenHeight: device.height, orientation: device.landscape ? 'landscape-primary' : 'portrait-primary' } : baseline;
  const before = await page(s, 'viewportSize', false);
  const original = previous?.original ?? before;
  assertCurrent();
  if (changeDevice) {
    // Navigation can interrupt this sequence. Keep the baseline for an
    // explicit reset after reselection, never mutate an unverified context.
    connection.viewports.set(s.id, { original, baseline });
    const apply = async (method, params) => {
      assertCurrent();
      await connection.bidi(method, { contexts: [context], ...params });
      await verify();
    };
    await apply('emulation.setUserAgentOverride', { userAgent: device?.userAgent ?? null });
    await apply('emulation.setScreenSettingsOverride', { screenArea: device ? viewport : null });
    await apply('emulation.setScreenOrientationOverride', {
      screenOrientation: device ? { natural: 'portrait', type: overrides.orientation } : null,
    });
    assertCurrent();
  }
  const reply = await connection.bidi('browsingContext.setViewport', {
    context, viewport, ...(changeDevice ? { devicePixelRatio: device?.devicePixelRatio ?? null } : {}),
  });
  assertCurrent();
  const size = await page(s, 'viewportSize', true);
  const measured = changeDevice ? await measureDevice(s) : size;
  const expected = viewport ?? original;
  if (!measured || ((viewport || reply.unconfirmed) && (expected.width !== measured.width || expected.height !== measured.height))
    || (changeDevice && !matchesOverrides(overrides, measured))) {
    throw new Error('Firefox did not confirm the requested viewport or device. Check the layout and reset before retrying.');
  }
  setBeforeReply(verify, () => {
    assertCurrent();
    if (viewport) connection.viewports.set(s.id, device ? { original, baseline, device, overrides } : { original });
    else connection.viewports.delete(s.id);
  });
  return device ? { device, measured, mobileLayout: false } : viewport ?? { reset: true };
}

async function runDevice(connection, workspace, s, terms, setBeforeReply) {
  const device = parseDevice(terms);
  if (device.list) return { devices: deviceProfiles };
  if (device.status) {
    const scope = await bidiScope(connection, workspace, s, 'device measurements');
    const measured = await measureDevice(s);
    const { device: profile, overrides } = connection.viewports.get(s.id) ?? {};
    setBeforeReply(scope.verify, scope.assertCurrent);
    const matches = profile && profile.width === measured.width && profile.height === measured.height && matchesOverrides(overrides, measured);
    return { device: matches ? profile : null, measured, mobileLayout: false };
  }
  if (device.reset) return runViewport(connection, workspace, s, null, setBeforeReply, null);
  return runViewport(connection, workspace, s, { width: device.width, height: device.height }, setBeforeReply, device);
}

async function runGesture(connection, workspace, s, verb, terms, setBeforeReply) {
  const gesture = parseGesture(verb, terms);
  const scope = await bidiScope(connection, workspace, s, 'touch gestures');
  const { width, height } = await measureDevice(s);
  const points = gesture.ref ? [gesture] : gesturePoints(gesture, width, height);
  const ticket = crypto.randomUUID();
  await page(s, 'touchPreview', ticket, points);
  await page(s, 'waitCursor');
  await scope.verify();
  const [start, ...path] = await page(s, 'touchCommit', ticket);
  // Zero-duration moves avoid interpolating through unchecked pixels.
  const move = ({ x, y }) => ({ type: 'pointerMove', x, y, duration: 0 });
  const actions = [move(start), { type: 'pointerDown', button: 0 }];
  for (const point of path) actions.push({ type: 'pause', duration: 32 }, move(point));
  actions.push({ type: 'pointerUp', button: 0 });
  scope.assertCurrent();
  try {
    await connection.bidi('input.performActions', { context: scope.context,
      actions: [{ type: 'pointer', id: 'touch', parameters: { pointerType: 'touch' }, actions }] });
    await scope.verify();
    scope.assertCurrent();
  } catch (error) {
    throw new Error(`Firefox touch outcome indeterminate: ${error.message}. Inspect before retrying`);
  }
  setBeforeReply(undefined, scope.assertCurrent);
  return { dispatched: true, trusted: true, ...(verb === 'tap' ? start : { start, end: path.at(-1) }) };
}

async function runCapture(connection, workspace, s, terms, setBeforeReply) {
  const options = captureOptions(terms);
  const { context, documentId, verify, assertCurrent } = await bidiScope(connection, workspace, s, 'screenshots');
  assertCurrent();
  const { format, quality } = options;
  const image = await connection.bidi('browsingContext.captureScreenshot', {
    context, origin: 'viewport', format: { type: 'image/' + format, ...(format === 'jpeg' ? { quality: quality / 100 } : {}) },
  });
  const data = validateCapture(image.data, format);
  const { value, next } = await captureResponse(data, options, s.lastCapture, documentId);
  setBeforeReply(verify, () => {
    assertCurrent();
    if (next) s.lastCapture = next;
  });
  return value;
}

async function command(connection, args, setBeforeReply) {
  if (!Array.isArray(args) || !args.length || !args.every((arg) => typeof arg === 'string')) throw new Error('Invalid command');
  const assertBridge = () => { if (bridge !== connection) throw new Error('Bridge stopped'); };
  assertBridge();
  const named = args[0] === '--session';
  const id = named ? args[1] : undefined;
  const { workspaces } = connection;
  const workspace = workspaces.get(id);
  if (named && !workspace) throw new Error('Unknown VABU session ID');
  const [verb, ...terms] = named ? args.slice(2) : args;
  if (verb === 'instructions') {
    if (named || terms.length) throw new Error('instructions takes no arguments and cannot be scoped');
    setBeforeReply(undefined, assertBridge);
    return browserInstructions(browser.runtime, 'firefox', assertBridge);
  }
  if (verb === 'feedback') return takeFeedback(workspace ?? connection, terms);
  if (!named && verb === 'session-start' && terms.length === 1) {
    const name = terms[0].trim();
    if (!name || name.length > 60 || /[\p{Cc}\p{Cf}]/u.test(name)) throw new Error('Supply a session name of 1–60 characters');
    const sessionId = crypto.randomUUID();
    workspaces.set(sessionId, { name, groups: new Map(), ownedTabs: new Set(), windowId: connection.preferredWindowId });
    return { sessionId, name };
  }
  if (!named && verb === 'session-list' && !terms.length) {
    return Array.from(workspaces, ([sessionId, { name }]) => ({ sessionId, name }));
  }
  if (named && verb === 'session-end' && !terms.length) {
    for (const tab of workspace.ownedTabs) {
      if (connection.viewports.get(tab)?.baseline) throw new Error(`Run device reset on tab ${tab} or close it before ending the session`);
    }
    if (selected?.workspace === workspace) release();
    workspaces.delete(id);
    return { ended: true };
  }
  const selectedTab = () => selected?.workspace === workspace ? selected?.id ?? null : null;
  if (named && verb === 'session-status' && !terms.length) {
    return { sessionId: id, name: workspace.name, tab: selectedTab() };
  }
  if (verb?.startsWith('session-')) throw new Error('Unsupported session action in Firefox (or invalid arguments)');
  if (verb === 'status' && !terms.length) {
    const { origins: domains = [] } = await browser.permissions.getAll();
    return { connected: true, tab: selectedTab(), domains };
  }
  if (verb === 'tabs' && !terms.length) {
    const tabs = await browser.tabs.query({});
    return (await Promise.all(tabs.filter(({ id }) => !workspace || workspace.ownedTabs.has(id)).map(async (tab) => {
      const url = await allowed(tab);
      return url && info(tab, url);
    }))).filter(Boolean);
  }
  const owner = workspace ?? connection;
  if (verb === 'tab-show' || verb === 'tab-close' || verb === 'tab-navigate') {
    return manageOwnedTab(browser, verb, terms,
      (tabId) => (!workspace || workspaces.get(id) === workspace) && owner.ownedTabs.has(tabId), assertBridge,
      async (tabId) => { if (selected?.id === tabId) release(); });
  }
  if (verb === 'open' && terms.length === 1) {
    const url = webUrl(terms[0]);
    if (!await hasHostAccess(browser.permissions, url)) throw new Error('Firefox has not granted access to this site');
    const tab = await openBackgroundTab(browser, connection, owner, url, assertBridge, 'Firefox');
    assertBridge();
    owner.ownedTabs.add(tab.id);
    const group = await groupNewTab(browser, tab, workspace, connection).catch((error) => {
      if (workspace) throw new Error(`Tab ${tab.id} opened, but grouping failed: ${error.message}`);
      return null;
    });
    return { tab: tab.id, origin: url.origin, group };
  }
  if (verb === 'use' && terms.length === 1 && /^\d{1,10}$/.test(terms[0])) {
    const tabId = Number(terms[0]);
    if (workspace ? !workspace.ownedTabs.has(tabId) : [...workspaces.values()].some(({ ownedTabs }) => ownedTabs.has(tabId))) {
      throw new Error('Tab does not belong to this VABU session');
    }
    return select(connection, tabId, workspace);
  }
  if (verb === 'release' && !terms.length) {
    if (selected?.workspace === workspace) release();
    return { tab: null };
  }

  const s = selected;
  if (verb === 'device') return runDevice(connection, workspace, s, terms, setBeforeReply);
  if (s && s.workspace !== workspace) throw new Error('Select a tab for this VABU session with use TAB_ID');
  if (verb === 'frame-list' || verb === 'frame-read' || isFrameInspection(verb, terms)) {
    return runFrameCommand(connection, workspace, s, verb, terms, setBeforeReply);
  }
  if (verb === 'url' || verb === 'tab-info') {
    if (terms.length) throw new Error(`Usage: vabu ${verb}`);
    const scope = s?.documentId ? ownedDocumentScope(connection, workspace, s, 'metadata') : null;
    const verify = scope ? scope.verify : () => current(s);
    const assertCurrent = scope ? scope.assertCurrent : () => {
      if (bridge !== connection || selected !== s) throw new Error('Selected document changed or was released');
    };
    await verify();
    const tab = await browser.tabs.get(s.id);
    const checked = await verify();
    assertCurrent();
    const value = verb === 'url' ? s.href : { tab: checked.tab, origin: checked.origin, window: tab.windowId, active: checked.active };
    setBeforeReply(verify, assertCurrent);
    return value;
  }
  if (verb === 'js') {
    if (terms.length !== 1 || terms[0] !== 'timing') throw new Error('Usage: vabu js timing');
    const scope = ownedDocumentScope(connection, workspace, s, 'navigation timing');
    await scope.verify();
    const value = await injectDocument(browser, scope.id, { documentId: scope.documentId, frameId: 0 }, {
      func: navigationTiming, args: [scope.href],
    });
    if (!value) throw new Error('Navigation timing unavailable for this document');
    await scope.verify();
    setBeforeReply(scope.verify, scope.assertCurrent);
    return value;
  }
  if (verb === 'eval') return evalApproval.run(s, terms,
    () => groupedDocumentScope(connection, workspace, s, 'eval expressions'), setBeforeReply);
  if (verb === 'viewport') return runViewport(connection, workspace, s, parseViewport(terms), setBeforeReply);
  if (verb === 'tap' || verb === 'swipe') return runGesture(connection, workspace, s, verb, terms, setBeforeReply);
  if (verb === 'screenshot') return runCapture(connection, workspace, s, terms, setBeforeReply);
  if (verb === 'get' && terms[0] === 'styles') return runStyles(connection, workspace, s, terms.slice(1), setBeforeReply);
  const findTicket = verb === 'find' ? crypto.randomUUID() : undefined;
  let preview;
  async function dispatch(op, ...args) {
    if (op !== 'interaction' && op !== 'findInteraction') return page(s, op, ...args);
    const [phase, payload] = args.slice(-2);
    if (phase === 'apply' && ['fill', 'checked', 'select'].includes(payload.kind)) return page(s, op, ...args);
    const scope = phase === 'commit' ? preview.scope : await bidiScope(connection, workspace, s, 'input actions');
    if (phase === 'commit') await scope.verify();
    // Move during preview so hover effects have occurred before the isolated
    // script rechecks the same hit target and activation details at commit.
    const result = await page(s, op, ...args);
    if (phase === 'preview') preview = { scope, action: payload };
    const action = phase === 'commit' ? preview.action : payload;
    const actions = phase === 'preview' ? inputSources({ kind: 'move' }, [result]) : inputSources(action, result);
    scope.assertCurrent();
    try {
      await connection.bidi('input.performActions', { context: scope.context, actions });
      await scope.verify();
      scope.assertCurrent();
    } catch (error) {
      throw new Error(`Firefox input outcome indeterminate: ${error.message}. Inspect before retrying`);
    }
    if (phase === 'preview') return result;
    return action.kind === 'move' ? result[0] : true;
  }
  const ctx = {
    origin: s?.origin,
    assertCurrent: () => current(s),
    page: dispatch,
    waitForCursor: () => page(s, 'waitCursor'),
    getElement: (...params) => page(s, 'getElement', ...params),
    observeWait: (_, text) => page(s, 'waitText', text),
    findControl: (criteria) => page(s, 'findControl', criteria, findTicket),
    clickRef: (ref) => interaction['mouse-click'](['left', '-', ref], {
      ...ctx,
      page: (_, ...params) => dispatch('findInteraction', findTicket, ...params),
    }),
    inspectionScope: async () => ({
      assertCurrent: () => current(s),
      run: (...params) => page(s, 'inspect', ...params),
    }),
  };
  if (['snapshot', 'title'].includes(verb) && !terms.length) return page(s, verb);
  if (verb === 'scoped-snapshot' || verb === 'snapshot') return scoped['scoped-snapshot'](terms, ctx);
  if (verb === 'find') return find.find(terms, ctx);
  if (verb === 'get') return get.get(terms, ctx);
  if (verb === 'wait') return terms[0] === '--url' ? waitForUrl(connection, s, terms) : wait.wait(terms, ctx);
  if (['move', 'hover'].includes(verb)) return interaction['cursor-move'](terms, ctx);
  if (verb === 'click') return interaction['mouse-click'](['left', '-', ...terms], ctx);
  if (verb === 'scroll') return interaction.wheel(['0', ...terms], ctx);
  if (verb === 'type') return interaction['insert-text'](terms, ctx);
  if (Object.hasOwn(interaction, verb)) return interaction[verb](terms, ctx);
  if (['inspect-query', 'inspect-element', 'inspect-wait'].includes(verb)) {
    if (terms[0] !== '--frame' && !(verb === 'inspect-wait' && terms[0] === 'dialog')) return inspection[verb](terms, ctx);
  }
  throw new Error('Not supported by the Firefox baseline (or invalid arguments)');
}
