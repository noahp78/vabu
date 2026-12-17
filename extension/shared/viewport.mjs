export function parseViewport(terms) {
  if (terms.length === 1 && terms[0] === 'reset') return null;
  if (terms.length !== 2 || !terms.every(n => /^[1-9]\d{0,3}$/.test(n) && Number(n) <= 4096)) {
    throw new Error('Usage: viewport WIDTH HEIGHT (1–4096 CSS pixels each) | viewport reset');
  }
  return { width: Number(terms[0]), height: Number(terms[1]) };
}

// Representative UA strings for testing server-side routing, not engine emulation.
const ios = 'AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const android = 'AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
export const deviceProfiles = [
  { name: 'iphone-15', width: 393, height: 852, devicePixelRatio: 3, tablet: false,
    userAgent: `Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) ${ios}` },
  { name: 'pixel-8', width: 412, height: 915, devicePixelRatio: 2.625, tablet: false,
    userAgent: `Mozilla/5.0 (Linux; Android 14; Pixel 8) ${android}` },
  { name: 'galaxy-s24', width: 360, height: 780, devicePixelRatio: 3, tablet: false,
    userAgent: `Mozilla/5.0 (Linux; Android 14; SM-S921B) ${android}` },
  { name: 'ipad-air', width: 820, height: 1180, devicePixelRatio: 2, tablet: true,
    userAgent: `Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) ${ios}` },
];

export function parseDevice(terms) {
  const [name, flag] = terms;
  if (terms.length === 1 && ['list', 'status', 'reset'].includes(name)) return { [name]: true };
  const profile = deviceProfiles.find(device => device.name === name);
  const landscape = flag === '--landscape';
  if (!profile || terms.length !== (landscape ? 2 : 1)) {
    throw new Error('Usage: device list | status | reset | NAME [--landscape]');
  }
  return landscape ? { ...profile, width: profile.height, height: profile.width, landscape }
    : { ...profile, landscape };
}

export function parseGesture(verb, terms) {
  if (verb === 'tap' && terms.length === 1 && /^@r[1-9]\d{0,2}$/.test(terms[0])) return { ref: terms[0] };
  const coords = verb === 'swipe' ? terms.slice(1) : terms;
  const point = coords.length === 2 && coords.every(n => /^\d{1,5}$/.test(n))
    ? { x: Number(coords[0]), y: Number(coords[1]) } : null;
  if (verb === 'tap' && point) return point;
  if (verb === 'swipe' && ['up', 'down', 'left', 'right'].includes(terms[0]) && (!coords.length || point)) {
    return { direction: terms[0], ...point };
  }
  throw new Error('Usage: tap @rN | tap X Y | swipe up|down|left|right [X Y]');
}

export function gesturePoints({ x, y, direction }, width, height) {
  const dx = direction === 'left' ? -1 : direction === 'right' ? 1 : 0;
  const dy = direction === 'up' ? -1 : direction === 'down' ? 1 : 0;
  x ??= Math.floor(width * (0.5 - dx * 0.25));
  y ??= Math.floor(height * (0.5 - dy * 0.25));
  if (![x, y].every(Number.isFinite) || x < 0 || y < 0 || x >= width || y >= height) {
    throw new Error('Coordinates outside the viewport');
  }
  if (!direction) return [{ x, y }];
  const available = dx ? (dx < 0 ? x : width - 1 - x) : (dy < 0 ? y : height - 1 - y);
  const distance = Math.min(available, Math.floor((dx ? width : height) / 2));
  if (distance < 8) throw new Error('Not enough room to swipe in that direction');
  return Array.from({ length: 9 }, (_, i) => {
    const offset = Math.round(distance * i / 8);
    return { x: x + dx * offset, y: y + dy * offset };
  });
}

export function deviceInPage(href) {
  if (window !== window.top || location.href !== href || window.origin !== location.origin) return null;
  return {
    width: innerWidth, height: innerHeight, devicePixelRatio, userAgent: navigator.userAgent,
    screenWidth: screen.width, screenHeight: screen.height, orientation: screen.orientation.type,
    maxTouchPoints: navigator.maxTouchPoints, coarsePointer: matchMedia('(pointer: coarse)').matches,
    hover: matchMedia('(hover: hover)').matches,
  };
}

// Runs in the selected document's isolated world. Hidden tabs can apply CSS
// immediately but defer native resize events until the tab becomes visible.
export function viewportInPage(href, finish) {
  if (window !== window.top || location.href !== href || window.origin !== location.origin) return null;
  const size = { width: innerWidth, height: innerHeight };
  const pending = globalThis.vabuViewportChange;
  if (pending) {
    removeEventListener('resize', pending.observe);
    delete globalThis.vabuViewportChange;
  }
  if (!finish && document.hidden) {
    const observe = () => { delete globalThis.vabuViewportChange; };
    globalThis.vabuViewportChange = { ...size, observe };
    addEventListener('resize', observe, { once: true });
  } else if (finish && document.hidden && pending
    && (pending.width !== size.width || pending.height !== size.height)) {
    window.dispatchEvent(new Event('resize'));
  }
  return size;
}
