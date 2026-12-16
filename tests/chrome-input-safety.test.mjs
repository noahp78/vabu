import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const source = await readFile(new URL('../extension/chrome/worker.js', import.meta.url), 'utf8');
const inPageSource = source.slice(source.indexOf('function inPage('), source.indexOf('\nasync function tabInfo('));

function fixture(hit) {
  const origin = 'https://example.test';
  const state = { key: 'key', host: { isConnected: true }, cursor: { firstElementChild: { setAttribute() {} }, style: { setProperty() {} } } };
  let listener;
  const document = { hidden: true, baseURI: origin + '/', elementFromPoint: () => hit,
    querySelector: () => null, addEventListener: (_name, fn) => { listener = fn; } };
  const window = { addEventListener() {} }; window.top = window;
  const context = vm.createContext({ window, document, location: { origin, href: origin + '/' }, origin, URL,
    innerWidth: 100, innerHeight: 100, AbortController, setTimeout: () => {}, Date, vabuCursorState: state });
  const inPage = vm.runInContext(`(${inPageSource})`, context);
  return { state, document, call: (operation, ...args) => inPage(origin, 'key', operation, ...args),
    fire: event => listener(event) };
}

function element({ tag = 'a', attrs = {}, parent, type, form } = {}) {
  return { localName: tag, namespaceURI: 'http://www.w3.org/1999/xhtml', type, form, isConnected: true,
    getAttribute: name => Object.hasOwn(attrs, name) ? attrs[name] : null,
    hasAttribute: name => Object.hasOwn(attrs, name),
    get href() { return new URL(attrs.href, 'https://example.test/').href; },
    closest(selector) {
      if (selector === 'a,area' || selector === 'a[href]') return tag === 'a' ? this : parent?.closest(selector);
      if (selector === 'button,input') return ['button', 'input'].includes(tag) ? this : parent?.closest(selector);
      if (selector === 'svg') return tag === 'svg' ? this : parent?.closest(selector);
      return null;
    }, matches: () => false, attrs };
}

function preview(f) { return f.call('click', 10, 10, false); }
function confirm(f) { return f.call('confirmClick', null, true, 'https://example.test/'); }

test('inactive button refs can hit exposed padding but never authorize the span itself', () => {
  const button = element({ tag: 'button', type: 'submit', form: { ...element({ tag: 'form' }), action: '/submit' } });
  const span = { ...element({ tag: 'span', parent: button }), parentElement: button };
  Object.assign(button, {
    checkVisibility: () => true,
    contains: node => node === button || node === span,
    getBoundingClientRect: () => ({ left: 0, right: 100, top: 0, bottom: 40 }),
  });
  const f = fixture(span);
  f.state.targets = [button];
  f.document.elementFromPoint = x => x < 12 ? button : span;
  const click = () => f.call('click', '@r1', null, false);
  assert.equal(click().ok, true);
  assert.equal(confirm(f).ok, true);
  f.call('click', 50, 20, false);
  assert.match(confirm(f).error, /unsupported or changed/);
  click();
  f.document.elementFromPoint = () => span;
  assert.match(confirm(f).error, /target changed/);
  click();
  assert.match(confirm(f).error, /unsupported or changed/);
});

test('inactive native links reject unsafe schemes and named targets and recheck mutations', () => {
  for (const attrs of [{ href: 'mailto:hello@example.test' }, { href: '/ok', target: 'existing' }, { href: '/ok', ping: '/audit' }]) {
    const f = fixture(element({ attrs }));
    assert.equal(preview(f).ok, true);
    assert.match(confirm(f).error, /unsupported or changed/);
  }
  const link = element({ attrs: { href: '/ok', download: '' } });
  const f = fixture(link);
  preview(f); link.attrs.target = 'existing';
  assert.match(confirm(f).error, /unsupported or changed/);
  delete link.attrs.target;
  preview(f); assert.equal(confirm(f).ok, true);
  let prevented = false;
  f.fire({ isTrusted: true, target: link, composedPath: () => [element(), link], button: 0, clientX: 10, clientY: 10,
    preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.match(f.call('clickReceipt').error, /not confirmed/);
});

test('inactive submitter overrides and SVG are checked before dispatch', () => {
  const form = { action: 'https://example.test/submit', method: 'get', enctype: 'application/x-www-form-urlencoded',
    getAttribute: () => null };
  const button = element({ tag: 'button', type: 'submit', form, attrs: { formaction: '/submit' } });
  Object.defineProperty(button, 'formAction', { get: () => new URL(button.attrs.formaction, 'https://example.test/').href });
  const f = fixture(button);
  preview(f); button.attrs.formaction = 'mailto:hello@example.test';
  assert.match(confirm(f).error, /unsupported or changed/);
  button.attrs.formaction = '/submit'; button.attrs.formtarget = 'other';
  preview(f); assert.match(confirm(f).error, /unsupported or changed/);
  const svg = fixture(element({ tag: 'svg' }));
  preview(svg); assert.match(confirm(svg).error, /unsupported or changed/);
});

test('type request binds the original focused editable and is single use', () => {
  const first = element({ tag: 'input', type: 'text' });
  const second = element({ tag: 'input', type: 'text' });
  const f = fixture(first);
  f.document.activeElement = first;
  assert.equal(f.call('type', 'token').ok, true);
  f.document.activeElement = second;
  assert.match(f.call('confirmType', 'token').error, /changed/);
  f.document.activeElement = first;
  assert.match(f.call('confirmType', 'token').error, /changed/);
  assert.equal(f.call('type', 'next').ok, true);
  assert.equal(f.call('confirmType', 'next').ok, true);
  assert.match(f.call('confirmType', 'next').error, /changed/);
});
