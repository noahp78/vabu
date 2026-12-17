import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

// Exercise the same page, CLI contract and network observations in both browsers.
export function mobileFixture() {
  const events = [];
  function serve(req, res) {
    if (req.url === '/mobile' || req.url === '/mobile?next') {
      if (req.url === '/mobile?next') events.push({ path: req.url, ua: req.headers['user-agent'] });
      res.setHeader('Content-Type', 'text/html');
      res.end(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
        <title>Mobile fixture</title><style>body { touch-action:none; height:100vh }</style>
        <button>Tap fixture</button><script>
          for (const type of ['pointerdown', 'pointermove', 'pointerup']) {
            addEventListener(type, e => {
              if (e.isTrusted && e.pointerType === 'touch') fetch('/touch/' + type + '/' + e.target.tagName);
            });
          }
        </script>`);
    } else if (req.url.startsWith('/touch/')) {
      events.push({ path: req.url, ua: req.headers['user-agent'] });
      res.end('ok');
    } else return false;
    return true;
  }
  async function check(scoped, url, until, chromium, dir) {
    const { tab } = await scoped('open', url + 'mobile');
    await until(() => scoped('use', String(tab)).catch(() => null), 'select mobile fixture');
    const before = await scoped('device', 'status');
    const { device, measured, mobileLayout } = await scoped('device', 'iphone-15');
    assert.equal(mobileLayout, chromium);
    assert.equal(measured.width, 393);
    assert.equal(measured.height, 852);
    assert.equal(measured.devicePixelRatio, 3);
    assert.deepEqual([measured.screenWidth, measured.screenHeight], [393, 852]);
    if (!chromium) assert.equal(measured.orientation, 'portrait-primary');
    assert.equal(measured.userAgent, device.userAgent);
    if (chromium) assert.ok(measured.maxTouchPoints > 0);
    const path = join(dir, 'mobile.png');
    await scoped('screenshot', path);
    const png = await readFile(path);
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [393 * 3, 852 * 3]);
    await scoped('tab-navigate', String(tab), url + 'mobile?next');
    await until(() => events.some(e => e.path === '/mobile?next'), 'navigation with mobile UA');
    await until(() => scoped('use', String(tab)).catch(() => null), 'reselect mobile fixture');
    assert.equal((await scoped('device', 'status')).device?.name, device.name);
    if (chromium) await scoped('tab-show', String(tab));
    assert.equal((await scoped('device', 'status')).measured.orientation, 'portrait-primary');
    const { controls } = await scoped('snapshot');
    await scoped('tap', controls.find(control => control.name === 'Tap fixture').ref);
    await until(() => events.some(e => e.path === '/touch/pointerdown/BUTTON'), 'trusted tap');
    await scoped('swipe', 'up');
    await until(() => events.some(e => e.path.startsWith('/touch/pointermove/')), 'trusted swipe');
    assert.ok(events.every(e => e.ua === device.userAgent));
    const rotated = await scoped('device', 'pixel-8', '--landscape');
    assert.equal(rotated.measured.width, 915);
    assert.equal(rotated.measured.height, 412);
    assert.deepEqual([rotated.measured.screenWidth, rotated.measured.screenHeight, rotated.measured.orientation],
      [915, 412, 'landscape-primary']);
    assert.ok(Math.abs(rotated.measured.devicePixelRatio - 2.625) < 0.02);
    assert.deepEqual(await scoped('device', 'reset'), { reset: true });
    const after = await scoped('device', 'status');
    assert.equal(after.device, null);
    assert.deepEqual(after.measured, before.measured);
  }
  return { serve, check };
}
