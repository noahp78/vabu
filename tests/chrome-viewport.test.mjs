import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const source = await readFile(new URL('../extension/chrome/worker.js', import.meta.url), 'utf8');
const implementation = source.slice(source.indexOf('async function runViewport('), source.indexOf('\nasync function runCapture('));

function fixture(size) {
  const calls = [];
  const state = { valid: true, owned: true };
  const scope = {
    parent: { documentId: 'selected' },
    assertCurrent() { if (!state.valid) throw new Error('selection expired'); },
    async verify() { calls.push('verify'); scope.assertCurrent(); },
  };
  const context = {
    parseViewport: () => size,
    viewportInPage() {},
    requireOwnedSelection: () => { if (!state.owned) throw new Error('not owned'); return { id: 7 }; },
    ownedDocumentScope: () => scope,
    chrome: { tabs: { get: async () => ({ url: 'https://example.test/' }) },
      scripting: { executeScript: async ({ target, args }) => {
        assert.equal(target.tabId, 7);
        assert.equal(target.documentIds[0], 'selected');
        calls.push(args[1] ? 'after' : 'before');
        return [{ documentId: 'selected', frameId: 0, result: state.measured ?? size ?? { width: 900, height: 600 } }];
      } },
      debugger: { sendCommand: async (...args) => { calls.push(args); } } },
  };
  const run = vm.runInNewContext(`(${implementation})`, context);
  let beforeReply;
  return { calls, state, scope, run: () => run({}, [], (...callbacks) => { beforeReply = callbacks; }),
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
    assert.deepEqual(JSON.parse(JSON.stringify(f.calls)), ['verify', 'before', [{ tabId: 7 }, method, params], 'verify', 'after']);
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
