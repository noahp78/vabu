import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { deviceInPage, deviceProfiles, parseDevice, viewportInPage } from '../extension/shared/viewport.mjs';

const source = await readFile(new URL('../extension/chrome/worker.js', import.meta.url), 'utf8');
const implementation = source.slice(source.indexOf('async function runEmulation('), source.indexOf('\nasync function runCapture('));

function fixture(size) {
  const calls = [];
  const state = { valid: true, owned: true };
  const scope = {
    parent: { documentId: 'selected' },
    assertCurrent() { if (!state.valid) throw new Error('selection expired'); },
    async verify() { calls.push('verify'); scope.assertCurrent(); },
  };
  const workspace = { tabs: new Set([7]) };
  const selected = { id: 7, workspace, origin: 'https://example.test' };
  const bridge = { workspaces: new Map([['test', workspace]]), ownedTabs: new Set([7]) };
  const context = {
    bridge, session: selected, webUrl: url => new URL(url), isFrameInspection: () => false,
    manageOwnedTab: async (_api, _verb, _args, owns, _assertBridge, release) => {
      assert.ok(owns(7));
      await release(7);
    },
    parseViewport: () => size, parseDevice, deviceProfiles, deviceInPage, viewportInPage,
    detach: async s => { assert.equal(s, selected); state.detached = true; },
    requireOwnedSelection: () => { if (!state.owned) throw new Error('not owned'); return selected; },
    ownedDocumentScope: () => scope,
    chrome: { tabs: { get: async () => ({ url: 'https://example.test/' }) },
      scripting: { executeScript: async ({ target, args, func, world }) => {
        assert.equal(world, 'ISOLATED');
        assert.equal(args[0], 'https://example.test/');
        if (func === deviceInPage) return [{ documentId: 'selected', frameId: 0, result: state.deviceMeasurement }];
        assert.equal(func, viewportInPage);
        assert.equal(target.tabId, 7);
        assert.equal(target.documentIds[0], 'selected');
        calls.push(args[1] ? 'after' : 'before');
        return [{ documentId: 'selected', frameId: 0, result: state.measured ?? size ?? { width: 900, height: 600 } }];
      } },
      debugger: { sendCommand: async (...args) => { calls.push(args); state.onCommand?.(args[1]); } } },
  };
  const { run, command } = vm.runInNewContext(`${implementation}
    ${source.slice(source.indexOf('async function command('))}
    ;({ run: runEmulation, command })`, context);
  let beforeReply;
  const execute = (verb, args) => run({}, verb, args, (...callbacks) => { beforeReply = callbacks; });
  return { calls, state, scope, bridge, scoped: (...args) => command(bridge, ['--session', 'test', ...args], assert.fail),
    run: () => execute('viewport', []), device: (...args) => execute('device', args),
    reply: async () => { await beforeReply[0](); beforeReply[1](); } };
}

test('Chromium viewport sets and resets metrics on the owned debugger target', async () => {
  for (const [size, method, params, response] of [
    [{ width: 800, height: 600 }, 'Emulation.setDeviceMetricsOverride',
      { width: 800, height: 600, deviceScaleFactor: 0, mobile: false, dontSetVisibleSize: true }, { width: 800, height: 600 }],
    [null, 'Emulation.clearDeviceMetricsOverride', {}, { reset: true }],
  ]) {
    const f = fixture(size);
    assert.deepEqual(JSON.parse(JSON.stringify(await f.run())), response);
    assert.deepEqual(JSON.parse(JSON.stringify(f.calls)), ['verify', 'before', 'verify', [{ tabId: 7 }, method, params], 'verify', 'after']);
    assert.equal(f.scope.parent.url, 'https://example.test/');
    await f.reply();
    assert.equal(f.calls.at(-1), 'verify');
  }
});

test('Chromium refuses a successful protocol response with the wrong CSS viewport', async () => {
  const f = fixture({ width: 390, height: 844 });
  f.state.measured = { width: 800, height: 600 };
  await assert.rejects(f.run(), /did not apply/);
});

test('Chromium viewport refuses unowned or changed documents and rechecks before reply', async () => {
  const unowned = fixture(null);
  unowned.state.owned = false;
  await assert.rejects(unowned.run(), /not owned/);
  assert.deepEqual(unowned.calls, []);
  const stale = fixture(null);
  stale.state.valid = false;
  await assert.rejects(stale.run(), /selection expired/);
  assert.deepEqual(stale.calls, ['verify']);
  const changed = fixture(null);
  await changed.run();
  changed.state.valid = false;
  await assert.rejects(changed.reply(), /selection expired/);
});

const plain = value => JSON.parse(JSON.stringify(value));
const profile = parseDevice(['pixel-8', '--landscape']);
const measured = { width: 980, height: 441, devicePixelRatio: profile.devicePixelRatio, userAgent: profile.userAgent,
  maxTouchPoints: 5, coarsePointer: true, hover: false };

test('device list needs no selection; status measures the owned document without modifying it', async () => {
  const f = fixture();
  f.state.owned = false;
  assert.deepEqual(plain(await f.device('list')), { devices: deviceProfiles });
  await assert.rejects(f.device('status'), /not owned/);
  await assert.rejects(f.device('pixel-8'), /not owned/);
  assert.deepEqual(f.calls, []);
  f.state.owned = true;
  f.state.deviceMeasurement = measured;
  assert.deepEqual(plain(await f.device('status')), { device: null, measured, mobileLayout: false });
  assert.deepEqual(f.calls, ['verify']);
  f.state.valid = false;
  await assert.rejects(f.reply(), /selection expired/);
});

test('mobile metrics survive status; reset and plain viewport both remove UA and touch overrides', async () => {
  for (const size of [null, { width: 600, height: 450 }]) {
    const f = fixture(size);
    f.state.deviceMeasurement = measured;
    const response = { device: profile, measured, mobileLayout: true };
    assert.deepEqual(plain(await f.device('pixel-8', '--landscape')), response);
    assert.deepEqual(plain(await f.device('status')), response);
    f.state.deviceMeasurement = { ...measured, userAgent: 'desktop' };
    assert.deepEqual(plain(await f.device('status')), { device: null, measured: f.state.deviceMeasurement, mobileLayout: false });
    const target = { tabId: 7 };
    assert.deepEqual(plain(f.calls.filter(Array.isArray)), [
      [target, 'Emulation.setUserAgentOverride', { userAgent: profile.userAgent }],
      [target, 'Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 }],
      [target, 'Emulation.setDeviceMetricsOverride', { width: profile.width, height: profile.height,
        screenWidth: profile.width, screenHeight: profile.height, deviceScaleFactor: profile.devicePixelRatio,
        mobile: true, dontSetVisibleSize: true, screenOrientation: { type: 'landscapePrimary', angle: 90 } }],
    ]);
    f.calls.length = 0;
    assert.deepEqual(plain(await (size ? f.run() : f.device('reset'))), size ?? { reset: true });
    assert.deepEqual(plain(f.calls.filter(Array.isArray)), [
      [target, 'Emulation.setUserAgentOverride', { userAgent: '' }],
      [target, 'Emulation.setTouchEmulationEnabled', { enabled: false }],
      size ? [target, 'Emulation.setDeviceMetricsOverride', { ...size, deviceScaleFactor: 0, mobile: false, dontSetVisibleSize: true }]
        : [target, 'Emulation.clearDeviceMetricsOverride', {}],
    ]);
    assert.equal((await f.device('status')).device, null);
  }
});

test('partial or ineffective device overrides detach rather than issuing unsafe cleanup commands', async () => {
  const stale = fixture();
  stale.state.onCommand = () => { stale.state.valid = false; };
  await assert.rejects(stale.device('pixel-8'), /selection expired/);
  assert.equal(stale.calls.filter(Array.isArray).length, 1);
  assert.equal(stale.state.detached, true);
  const mismatch = fixture();
  mismatch.state.deviceMeasurement = { ...measured, maxTouchPoints: 0 };
  await assert.rejects(mismatch.device('pixel-8'), /did not apply/);
  assert.equal(mismatch.state.detached, true);
});

test('device attachment survives only same-origin tab navigation', async () => {
  const f = fixture();
  f.state.deviceMeasurement = measured;
  await f.device('pixel-8');
  await f.scoped('tab-navigate', '7', 'https://example.test/next');
  assert.equal(f.state.detached, undefined);
  await f.scoped('tab-navigate', '7', 'https://other.test/next');
  assert.equal(f.state.detached, true);
});

test('session-end resets the device before relinquishing ownership and refuses failed cleanup', async () => {
  for (const fail of [true, false]) {
    const f = fixture();
    f.state.deviceMeasurement = measured;
    await f.device('pixel-8');
    f.state.onCommand = method => {
      assert.ok(f.bridge.ownedTabs.has(7));
      if (fail) throw new Error('cannot reset');
    };
    if (fail) await assert.rejects(f.scoped('session-end'), /cannot reset/);
    else {
      assert.deepEqual(plain(await f.scoped('session-end')), { ended: true });
      assert.equal(f.calls.filter(Array.isArray).at(-1)[1], 'Emulation.clearDeviceMetricsOverride');
    }
    assert.equal(f.state.detached, true);
    assert.equal(f.bridge.workspaces.has('test'), fail);
    assert.equal(f.bridge.ownedTabs.has(7), fail);
  }
});
