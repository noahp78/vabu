import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

import { defaultSocketNames, socketNameError, validSocketName } from '../extension/shared/socket-name.mjs';

const source = (await readFile(new URL('../extension/shared/popup.js', import.meta.url), 'utf8')).replace(/^import .*;\n/, '');

function popup(browser) {
  const elements = new Map();
  const element = () => ({ value: '', textContent: '', hidden: true, dataset: {}, attributes: {}, children: [],
    append(...nodes) { this.children.push(...nodes); },
    replaceChildren(...nodes) { this.children = nodes; },
    addEventListener(type, listener) { this[type] = listener; },
    setAttribute(name, value) { this.attributes[name] = value; } });
  const select = (id) => {
    if (!elements.has(id)) elements.set(id, { ...element(), hidden: id !== '#home-view' });
    return elements.get(id);
  };
  const state = { browser, connected: false, starting: false, socketName: `${browser}-default`, socketOverride: null, evalMode: 'ask' };
  const actions = [];
  const decisions = [];
  const copied = [];
  const event = () => ({ addListener(fn) { this.fire = fn; } });
  const channel = { onMessage: event(), onDisconnect: event(), postMessage(message) { decisions.push({ ...message }); } };
  const fixture = { select, state, actions, channel, decisions, copied, approvals: 0, failSave: false };
  const permissionActions = fixture.permissionActions = [];
  const permissions = {
    async contains() { return !!fixture.granted; },
    request({ origins }) {
      permissionActions.push(['request', origins.join()]);
      return new Promise(resolve => { fixture.resolvePermission = value => resolve(fixture.granted = value); });
    },
    async remove({ origins }) { permissionActions.push(['remove', origins.join()]); fixture.granted = false; },
  };
  const runtime = {
    async sendMessage(message) {
      actions.push({ ...message });
      if (message.action === 'status') return { ...state };
      if (message.action === 'list-window-sessions') return { sessions: fixture.sessions ?? [] };
      if (message.action === 'feedback-list') return { feedback: fixture.inbox ?? [], total: state.feedbackCount ?? 0 };
      if (message.action === 'set-preferred-window') {
        state.windowPreference = { bridgeId: message.bridgeId, windowId: message.windowId };
      }
      if (message.action === 'set-autostart') {
        if (fixture.failSave) return { error: 'Storage unavailable' };
        state.autostart = message.autostart;
      }
      if (message.action === 'set-socket') {
        if (fixture.failSave) return { error: 'Storage unavailable' };
        state.socketOverride = message.socketOverride;
        state.socketName = message.socketOverride ?? `${browser}-default`;
      }
      if (message.action === 'set-eval-mode') {
        if (fixture.failSave) return { error: 'Storage unavailable' };
        state.evalMode = message.evalMode;
        delete state.evalApproval;
      }
      if (message.action === 'start') state.connected = true;
      if (message.action === 'stop') state.connected = false;
      if (['feedback-start', 'feedback-recall'].includes(message.action) && fixture.feedbackError) return { error: fixture.feedbackError };
      if (['eval-approve', 'eval-deny'].includes(message.action)) {
        if (message.token !== state.evalApproval?.token) return { error: 'Request expired' };
        delete state.evalApproval;
      }
      return { ok: true };
    },
    connect({ name }) {
      assert.equal(name, 'tab-approval');
      fixture.approvals++;
      return channel;
    },
  };
  const windows = { async getCurrent() { return fixture.currentWindow; } };
  runInNewContext(source, { defaultSocketNames, socketNameError, validSocketName, [browser === 'firefox' ? 'browser' : 'chrome']: { runtime, permissions, windows },
    window: { close() { permissionActions.push(['close']); } },
    navigator: { clipboard: { async writeText(text) { copied.push(text); } } },
    document: { querySelector: select, createElement: element, createElementNS: element }, setTimeout(fn) { fixture.poll = fn; }, clearTimeout() {} });
  return fixture;
}

test('popup opens on feedback and keeps settings behind a reversible view', async () => {
  const { select, actions, channel } = popup('chrome');
  await setImmediate();
  const toggle = select('#settings-toggle');
  assert.equal(select('#home-view').hidden, false);
  assert.equal(select('#settings-view').hidden, true);
  toggle.click();
  assert.equal(select('#home-view').hidden, true);
  assert.equal(select('#settings-view').hidden, false);
  assert.equal(toggle.textContent, 'Back');
  assert.equal(toggle.attributes['aria-expanded'], 'true');
  channel.onMessage.fire({ state: 'pending', request: { tab: 7, origin: 'https://example.test', token: 'test' } });
  assert.equal(select('#approval').hidden, false);
  toggle.click();
  assert.equal(select('#home-view').hidden, false);
  assert.equal(select('#settings-view').hidden, true);
  assert.equal(toggle.textContent, 'Settings');
  assert.equal(toggle.attributes['aria-expanded'], 'false');
  assert.deepEqual(actions, [{ action: 'status' }]);
});

test('main popup chooses its own normal window for future sessions or reverts to automatic', async () => {
  for (const browser of ['chrome', 'firefox']) {
    const fixture = popup(browser);
    const { select, state, actions } = fixture;
    const prefer = select('#prefer-window');
    const automatic = select('#automatic-window');
    const windowState = () => select('#session-window-state').textContent;
    const click = { isTrusted: true };
    const poll = async () => { fixture.poll(); await setImmediate(); };
    await setImmediate();
    assert.equal(prefer.disabled, true);
    assert.equal(automatic.disabled, true);
    state.connected = true;
    state.windowPreference = { bridgeId: 'bridge', windowId: null };
    fixture.currentWindow = { id: 7, type: 'normal', incognito: false };
    await poll();
    assert.match(windowState(), /automatic/);
    assert.equal(prefer.disabled, false);
    assert.equal(automatic.disabled, true);
    automatic.click(click);
    prefer.click({ isTrusted: false });
    select('#settings-toggle').click();
    prefer.click(click);
    select('#settings-toggle').click();
    fixture.currentWindow.incognito = true; // Revalidate the destination at click time.
    prefer.click(click);
    await setImmediate();
    assert.match(select('#session-window-status').textContent, /non-private/);
    assert.equal(prefer.disabled, true);
    assert.equal(actions.some(({ action }) => action === 'set-preferred-window'), false);

    fixture.currentWindow.incognito = false;
    await poll();
    prefer.click(click);
    await setImmediate();
    assert.deepEqual(actions.slice(-3), [
      { action: 'set-preferred-window', bridgeId: 'bridge', windowId: 7 }, { action: 'status' },
      { action: 'list-window-sessions', bridgeId: 'bridge', windowId: 7 },
    ]);
    assert.match(windowState(), /this window/);
    assert.equal(prefer.disabled, true);
    assert.equal(automatic.disabled, false);
    state.windowPreference = { bridgeId: 'bridge', windowId: 8 };
    await poll();
    assert.match(windowState(), /another window/);
    assert.equal(prefer.disabled, false);
    automatic.click(click);
    await setImmediate();
    assert.deepEqual(actions.slice(-3), [
      { action: 'set-preferred-window', bridgeId: 'bridge', windowId: null }, { action: 'status' },
      { action: 'list-window-sessions', bridgeId: 'bridge', windowId: 7 },
    ]);
    assert.match(windowState(), /automatic/);
    assert.equal(automatic.disabled, true);
  }
});

test('window sessions copy an invocation without changing browser state', async () => {
  for (const browser of ['chrome', 'firefox']) {
    const fixture = popup(browser);
    await setImmediate();
    fixture.state.connected = true;
    fixture.state.windowPreference = { bridgeId: 'bridge', windowId: null };
    fixture.currentWindow = { id: 7, type: 'normal', incognito: false };
    fixture.sessions = [{ name: '<Checkout>', sessionId: 'opaque-id' }];
    fixture.poll();
    await setImmediate();
    const item = fixture.select('#window-sessions').children[0];
    assert.equal(item.children[0].textContent, '<Checkout>');
    assert.equal(item.children[1].textContent, '');
    assert.equal(item.children[1].title, 'Copy for agent');
    assert.equal(item.children[1].attributes['aria-label'], 'Copy for agent: <Checkout>');
    assert.equal(item.children[1].children[0].attributes['aria-hidden'], 'true');
    await item.children[1].click({ isTrusted: true });
    assert.deepEqual(fixture.copied, [`vabu --socket ${browser}-default --session opaque-id`]);
    assert.equal(fixture.select('#window-sessions-status').textContent, 'Session invocation copied.');
    assert.deepEqual(fixture.actions.map(x => x.action), ['status', 'status', 'list-window-sessions']);
    fixture.currentWindow.incognito = true;
    fixture.poll();
    await setImmediate();
    assert.equal(fixture.select('#window-sessions').children.length, 0);
  }
});

test('autostart setting is shared, reports errors and never starts the bridge', async () => {
  for (const browser of ['chrome', 'firefox']) {
    const fixture = popup(browser);
    const { select, actions, state } = fixture;
    await setImmediate();
    const checkbox = select('#autostart');
    assert.equal(checkbox.checked, true);
    checkbox.checked = false;
    checkbox.change();
    await setImmediate();
    assert.equal(state.autostart, false);
    assert.deepEqual(actions.slice(-2), [{ action: 'set-autostart', autostart: false }, { action: 'status' }]);
    assert.equal(actions.some(({ action }) => action === 'start'), false);
    fixture.failSave = true;
    checkbox.checked = true;
    checkbox.change();
    await setImmediate();
    assert.equal(checkbox.checked, false);
    assert.equal(select('#autostart-status').textContent, 'Storage unavailable');
  }
});

test('popup copies the displayed socket and CLI command', async () => {
  const { select, copied } = popup('firefox');
  await setImmediate();
  await select('#copy-socket').click();
  assert.equal(select('#copy-status').textContent, '');
  await select('#copy-cli').click();
  assert.equal(select('#copy-status').textContent, 'CLI command copied.');
  assert.deepEqual(copied, ['firefox-default', 'vabu --socket firefox-default status']);
});

test('online bridge badge copies the exact effective socket; offline and error badges cannot copy', async () => {
  for (const browser of ['chrome', 'firefox']) {
    const fixture = popup(browser);
    const { select, state, copied } = fixture;
    const badge = select('#bridge-socket');
    const offline = select('#bridge-state');
    await setImmediate();
    assert.equal(offline.textContent, 'Offline');
    assert.equal(badge.hidden, true);
    await badge.click();
    assert.deepEqual(copied, []);
    state.connected = true;
    fixture.poll();
    await setImmediate();
    assert.equal(badge.textContent, `${browser}-default`);
    assert.equal(offline.hidden, true);
    state.socketName = 'w'.repeat(32);
    fixture.poll();
    await setImmediate();
    assert.equal(badge.textContent, state.socketName);
    assert.equal(badge.hidden, false);
    assert.match(badge.attributes['aria-label'], /Bridge online/);
    await badge.click();
    assert.deepEqual(copied, [state.socketName]);
    assert.equal(select('#bridge-copy-status').textContent, '');
    assert.equal(select('#copy-status').textContent, '');
    state.bridgeError = 'Disconnected';
    state.connected = false;
    fixture.poll();
    await setImmediate();
    assert.equal(offline.textContent, 'Error');
    assert.equal(badge.hidden, true);
    await badge.click();
    assert.deepEqual(copied, [state.socketName]);
  }
});

test('Firefox popup saves only while stopped, refreshes status, and does not connect for tab approvals', async () => {
  const fixture = popup('firefox');
  const { select, actions } = fixture;
  const submit = () => select('#socket-form').submit({ preventDefault() {} });
  await setImmediate();
  assert.equal(select('#socket').value, '');
  select('#socket').value = 'BAD';
  submit();
  assert.match(select('#socket-status').textContent, /Socket name/);
  assert.equal(actions.length, 1);
  select('#socket').value = 'work-4102';
  fixture.failSave = true;
  submit();
  await setImmediate();
  assert.equal(select('#socket-status').textContent, 'Storage unavailable');
  assert.equal(select('#socket').value, 'work-4102');
  fixture.failSave = false;
  submit();
  await setImmediate();
  assert.deepEqual(actions.slice(-2), [{ action: 'set-socket', socketOverride: 'work-4102' }, { action: 'status' }]);
  assert.match(select('#socket-status').textContent, /Socket name saved/);
  select('#bridge').click();
  await setImmediate();
  assert.equal(select('#bridge-state').dataset.state, 'online');
  assert.equal(select('#socket-save').disabled, true);
  submit();
  assert.deepEqual(actions.slice(-2), [{ action: 'start' }, { action: 'status' }]);
  fixture.state.connected = false;
  fixture.state.bridgeError = 'Native host disconnected';
  fixture.poll();
  await setImmediate();
  assert.equal(select('#socket-save').disabled, false);
  assert.equal(select('#bridge-state').dataset.state, 'error');
  assert.equal(fixture.approvals, 0);
  assert.equal(select('#approval-status').textContent, '');
});

test('trusted Firefox click requests permission before closing the toolbar popup', async () => {
  const firefox = popup('firefox');
  const chrome = popup('chrome');
  await setImmediate();
  assert.equal(chrome.select('#screenshots').hidden, true);
  await chrome.select('#screenshot-permission').click({ isTrusted: true });
  assert.deepEqual(chrome.permissionActions, []);
  assert.equal(firefox.select('#screenshots').hidden, false);
  const button = firefox.select('#screenshot-permission');
  await button.click({ isTrusted: false });
  assert.deepEqual(firefox.permissionActions, []);
  const pending = button.click({ isTrusted: true });
  assert.deepEqual(firefox.permissionActions, [['request', '<all_urls>'], ['close']]);
  firefox.resolvePermission(true);
  await pending;
  assert.equal(button.textContent, 'Revoke screenshot access');
  await button.click({ isTrusted: true });
  assert.equal(button.textContent, 'Enable screenshots');
  assert.deepEqual(firefox.permissionActions, [['request', '<all_urls>'], ['close'], ['remove', '<all_urls>']]);
});

test('page feedback starts only via a trusted click on a connected popup', async () => {
  const fixture = popup('chrome');
  const { select, actions, permissionActions } = fixture;
  const button = select('#feedback');
  await setImmediate();
  await button.click({ isTrusted: true });
  assert.equal(button.disabled, true);
  assert.deepEqual(actions, [{ action: 'status' }]);
  select('#bridge').click();
  await setImmediate();
  await button.click({ isTrusted: false });
  assert.notEqual(actions.at(-1).action, 'feedback-start');
  fixture.feedbackError = 'Select an owned tab';
  await button.click({ isTrusted: true });
  assert.equal(select('#feedback-status').textContent, 'Select an owned tab');
  assert.deepEqual(permissionActions, []);
  fixture.feedbackError = undefined;
  await button.click({ isTrusted: true });
  assert.deepEqual(actions.at(-1), { action: 'feedback-start' });
  assert.deepEqual(permissionActions, [['close']]);
});

test('popup counts sent annotations without reading them until the inbox is opened', async () => {
  const fixture = popup('chrome');
  const { state, select, actions } = fixture;
  const inbox = select('#feedback-inbox');
  await setImmediate();
  assert.equal(inbox.hidden, true);
  state.connected = true;
  state.feedbackCount = 1;
  fixture.inbox = [{ page: 'https://example.test/', target: '#title', note: '<script>not markup</script>', workspace: 'Demo' }];
  fixture.poll();
  await setImmediate();
  assert.equal(inbox.hidden, false);
  assert.equal(select('#feedback-count').textContent, '1 sent annotation');
  assert.ok(actions.every(({ action }) => action === 'status'));
  inbox.open = true;
  inbox.toggle();
  await setImmediate();
  assert.deepEqual(actions.at(-1), { action: 'feedback-list' });
  assert.deepEqual(select('#feedback-notes').children[0].children.map(node => node.textContent),
    ['Demo · https://example.test/ · #title', '<script>not markup</script>']);
  state.feedbackCount = 0;
  fixture.poll();
  await setImmediate();
  assert.equal(inbox.hidden, true);
  assert.equal(inbox.open, false);
  assert.equal(select('#feedback-notes').children.length, 0);
});

test('sent annotations offer one trusted recall action that closes the popup only on success', async () => {
  const fixture = popup('chrome');
  const { state, select, actions, permissionActions } = fixture;
  const inbox = select('#feedback-inbox');
  const button = select('#feedback-recall');
  state.connected = true;
  state.feedbackCount = 2;
  await setImmediate();
  fixture.poll();
  await setImmediate();
  await button.click({ isTrusted: true });
  inbox.open = true;
  inbox.toggle();
  await setImmediate();
  await button.click({ isTrusted: false });
  assert.ok(actions.every(({ action }) => action !== 'feedback-recall'));
  fixture.feedbackError = 'This page already has unsent drafts.';
  await button.click({ isTrusted: true });
  assert.equal(select('#feedback-status').textContent, fixture.feedbackError);
  assert.deepEqual(permissionActions, []);
  fixture.feedbackError = undefined;
  await button.click({ isTrusted: true });
  assert.deepEqual(actions.at(-1), { action: 'feedback-recall' });
  assert.deepEqual(permissionActions, [['close']]);
});

test('JavaScript mode is saved only on a trusted submit, even when the bridge is stopped', async () => {
  const fixture = popup('firefox');
  const { select, state, actions } = fixture;
  await setImmediate();
  const mode = select('#eval-mode');
  const save = select('#eval-mode-save');
  const submit = isTrusted => select('#eval-settings-form').submit({ isTrusted, preventDefault() {} });
  assert.equal(mode.value, 'ask');
  assert.equal(save.disabled, true);
  mode.value = 'allow';
  mode.change();
  fixture.poll();
  await setImmediate();
  assert.equal(mode.value, 'allow');
  assert.equal(save.disabled, false);
  submit(false);
  assert.equal(state.evalMode, 'ask');
  fixture.failSave = true;
  submit(true);
  await setImmediate();
  assert.match(select('#eval-settings-status').textContent, /Storage unavailable/);
  assert.equal(state.evalMode, 'ask');
  fixture.failSave = false;
  submit(true);
  await setImmediate();
  assert.deepEqual(actions.slice(-2), [{ action: 'set-eval-mode', evalMode: 'allow' }, { action: 'status' }]);
  assert.equal(state.evalMode, 'allow');
  assert.equal(save.disabled, true);
  assert.equal(select('#eval-settings-status').textContent, '');
});

test('popup displays the exact eval request for one trusted approve or deny decision', async () => {
  for (const browser of ['chrome', 'firefox']) {
    const fixture = popup(browser);
    const { state, select, actions } = fixture;
    state.connected = true;
    state.evalApproval = { token: 'first', origin: 'https://example.test', expression: '\u202e<test>' };
    await setImmediate();
    fixture.poll();
    await setImmediate();
    assert.equal(select('#eval-approval').hidden, false);
    assert.equal(select('#eval-origin').textContent, state.evalApproval.origin);
    assert.equal(select('#eval-expression').textContent, '\\u{202e}<test>');
    await select('#eval-allow').click({ isTrusted: false });
    assert.ok(actions.every(({ action }) => action === 'status'));
    await select('#eval-allow').click({ isTrusted: true });
    await setImmediate();
    assert.deepEqual(actions.slice(-2), [{ action: 'eval-approve', token: 'first' }, { action: 'status' }]);
    assert.equal(select('#eval-approval').hidden, true);
    assert.match(select('#eval-status').textContent, /Retry the same/);
    state.evalApproval = { token: 'second', origin: 'https://example.test', expression: '1 + 1' };
    fixture.poll();
    await setImmediate();
    assert.equal(select('#eval-expression').textContent, '1 + 1');
    await select('#eval-deny').click({ isTrusted: true });
    await setImmediate();
    assert.deepEqual(actions.slice(-2), [{ action: 'eval-deny', token: 'second' }, { action: 'status' }]);
    assert.equal(select('#eval-approval').hidden, true);
    assert.match(select('#eval-status').textContent, /denied/);
  }
});

test('Chrome popup connects for tab approvals and requires a trusted click with a pending token', async () => {
  const fixture = popup('chrome');
  const { select, channel, decisions } = fixture;
  assert.equal(fixture.approvals, 0); // Wait for the background to identify itself.
  await setImmediate();
  assert.equal(fixture.approvals, 1);
  select('#allow').click({ isTrusted: true });
  channel.onMessage.fire({ state: 'pending', request: { tab: 7, origin: 'https://example.test', token: 'test-token' } });
  assert.equal(select('#approval').hidden, false);
  select('#allow').click({ isTrusted: false });
  assert.deepEqual(decisions, []);
  select('#allow').click({ isTrusted: true });
  assert.deepEqual(decisions, [{ token: 'test-token', decision: 'allow' }]);
  channel.onDisconnect.fire();
  assert.equal(select('#approval').hidden, true);
});
