import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { parseDevice, parseGesture, gesturePoints, parseViewport, viewportInPage } from '../extension/shared/viewport.mjs';

test('viewport accepts only bounded CSS dimensions or reset', () => {
  assert.deepEqual(parseViewport(['390', '844']), { width: 390, height: 844 });
  assert.equal(parseViewport(['reset']), null);
  for (const args of [[], ['1'], ['reset', '2'], ['0', '1'], ['1', '4097'], ['1e3', '5'], ['1', '2.5'], ['1', '2', '3']]) {
    assert.throws(() => parseViewport(args), /Usage/);
  }
});

test('device profiles are fixed, independently rotated and strictly parsed', () => {
  const rotated = parseDevice(['pixel-8', '--landscape']);
  const portrait = parseDevice(['pixel-8']);
  assert.deepEqual([rotated.width, rotated.height], [portrait.height, portrait.width]);
  assert.equal(rotated.devicePixelRatio, 2.625);
  for (const command of ['list', 'status', 'reset']) assert.deepEqual(parseDevice([command]), { [command]: true });
  for (const terms of [[], ['constructor'], ['list', '--landscape'], ['pixel-8', 'foo'], ['pixel-8', '--landscape', 'extra']]) {
    assert.throws(() => parseDevice(terms), /Usage/);
  }
});

test('touch targets and directional paths stay within the measured CSS viewport', () => {
  assert.deepEqual(parseGesture('tap', ['@r2']), { ref: '@r2' });
  assert.deepEqual(gesturePoints(parseGesture('tap', ['0', '1']), 320, 480), [{ x: 0, y: 1 }]);
  for (const direction of ['left', 'right', 'up', 'down']) {
    const path = gesturePoints(parseGesture('swipe', [direction]), 320, 480);
    assert.equal(path.length, 9);
    const axis = ['left', 'right'].includes(direction) ? 'x' : 'y';
    const sign = ['left', 'up'].includes(direction) ? -1 : 1;
    assert.ok(path.slice(1).every((point, i) => (point[axis] - path[i][axis]) * sign > 0));
  }
  assert.deepEqual(gesturePoints(parseGesture('swipe', ['right', '300', '10']), 320, 480).at(-1), { x: 319, y: 10 });
  assert.throws(() => gesturePoints({ x: 320, y: 0 }, 320, 480), /outside/);
  assert.throws(() => gesturePoints({ direction: 'up', x: 5, y: 0 }, 320, 480), /room/);
  for (const args of [['tap', '@r0'], ['tap', '-1', '1'], ['swipe', 'forward'], ['swipe', 'left', '2']]) {
    assert.throws(() => parseGesture(args[0], args.slice(1)), /Usage/);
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
