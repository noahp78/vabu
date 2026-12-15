export function parseViewport(terms) {
  if (terms.length === 1 && terms[0] === 'reset') return null;
  if (terms.length !== 2 || !terms.every(n => /^[1-9]\d{0,3}$/.test(n) && Number(n) <= 4096)) {
    throw new Error('Usage: viewport WIDTH HEIGHT (1–4096 CSS pixels each) | viewport reset');
  }
  return { width: Number(terms[0]), height: Number(terms[1]) };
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
