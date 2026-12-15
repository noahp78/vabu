import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { parseViewport, viewportInPage } from '../extension/shared/viewport.mjs';

test('viewport accepts only bounded CSS dimensions or reset', () => {
  assert.deepEqual(parseViewport(['390', '844']), { width: 390, height: 844 });
  assert.equal(parseViewport(['reset']), null);
  for (const args of [[], ['1'], ['reset', '2'], ['0', '1'], ['1', '4097'], ['1e3', '5'], ['1', '2.5'], ['1', '2', '3']]) {
    assert.throws(() => parseViewport(args), /Usage/);
  }
});

test('only a deferred resize in the selected hidden document needs a notification', () => {
  const location = new URL('https://fixture.test/');
  const window = new EventTarget();
  window.top = window;
  window.origin = location.origin;
  const page = {
    window, Event, location, document: { hidden: true }, innerWidth: 800, innerHeight: 600,
    addEventListener: window.addEventListener.bind(window),
    removeEventListener: window.removeEventListener.bind(window),
  };
  const measure = vm.runInNewContext(`(${viewportInPage})`, page);
  let events = 0;
  window.addEventListener('resize', () => { events++; });
  function change(width, notify) {
    measure(location.href, false);
    page.innerWidth = width;
    if (notify) window.dispatchEvent(new Event('resize'));
    assert.equal(measure(location.href, true).width, width);
  }
  change(390);
  assert.equal(events, 1);
  change(390);
  assert.equal(events, 1);
  change(768, true);
  assert.equal(events, 2);
  page.document.hidden = false;
  change(800);
  assert.equal(events, 2);
  assert.equal(measure('https://fixture.test/changed', true), null);
});
