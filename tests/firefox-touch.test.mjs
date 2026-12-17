import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { install } from '../extension/firefox/content.mjs';
import { interactionInPage } from '../extension/shared/interaction.mjs';
import { deviceInPage, gesturePoints } from '../extension/shared/viewport.mjs';

test('Firefox touch plans bind the snapshot ref and recheck every swipe pixel before dispatch', async () => {
  const location = new URL('https://example.test/');
  const window = { origin: location.origin };
  window.top = window;
  const node = () => ({ style: { setProperty() {} }, setAttribute() {}, append(first) { this.firstElementChild = first; },
    isConnected: true, attachShadow: node });
  const document = { title: 'Fixture', documentElement: node(), createElement: node, createElementNS: node };
  const button = { isConnected: true, ownerDocument: document, closest: () => null, checkVisibility: () => true,
    getBoundingClientRect: () => ({ left: 10, top: 20, right: 21, bottom: 31 }), contains: el => el === button,
    scrollIntoView() {}, getAttribute: () => null, localName: 'button', innerText: 'Tap' };
  const frame = { ...button, closest: selector => selector.includes('iframe') ? frame : null };
  document.querySelectorAll = () => [button];
  document.elementFromPoint = () => button;
  let connect, receive, reply;
  const runtime = { id: 'test', onConnect: { addListener(fn) { connect = fn; } } };
  vm.runInNewContext(`(${install})(${interactionInPage}, null, null, null, null, null, ${deviceInPage})`, {
    browser: { runtime }, document, window, location, origin: location.origin, innerWidth: 100, innerHeight: 100,
    screen: { width: 100, height: 100, orientation: { type: 'portrait-primary' } },
    devicePixelRatio: 2, navigator: { userAgent: 'Firefox' }, addEventListener() {}, matchMedia: () => ({ matches: false }),
  });
  connect({ name: 'vabu-selected-document', sender: { id: 'test' }, onDisconnect: { addListener() {} },
    onMessage: { addListener(fn) { receive = fn; } }, postMessage(message) { reply = structuredClone(message.result); } });
  async function page(op, ...args) {
    await receive({ id: 1, op, args });
    if (!reply.ok) throw new Error(reply.error);
    return reply.value;
  }
  await page('init', location.href, location.origin, 'key');
  assert.equal((await page('device')).devicePixelRatio, 2);
  await page('snapshot');
  const tap = () => page('touchPreview', 'ticket', [{ ref: '@r1' }]);
  const commit = () => page('touchCommit', 'ticket');
  await tap();
  assert.deepEqual(await commit(), [{ x: 15, y: 25 }]);
  await assert.rejects(commit(), /expired/);
  await tap();
  await page('snapshot');
  await assert.rejects(commit(), /Snapshot changed/);
  document.elementFromPoint = () => ({ ...button });
  await assert.rejects(tap(), /covered/);

  const points = gesturePoints({ direction: 'up' }, 100, 100);
  const swipe = () => page('touchPreview', 'ticket', points);
  document.elementFromPoint = (_, y) => y === points[3].y ? frame : button;
  await assert.rejects(swipe(), /protected/);
  document.elementFromPoint = () => button;
  await swipe();
  document.elementFromPoint = (_, y) => y === points[4].y ? { ...button } : button;
  await assert.rejects(commit(), /Target changed/);
  document.elementFromPoint = () => button;
  await swipe();
  assert.deepEqual(await commit(), points);
});
