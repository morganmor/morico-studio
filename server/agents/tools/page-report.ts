

export interface CaptureElement {
  n: number;
  role: string;
  text: string;
  box: [number, number, number, number];
  sel: string;
}

export interface CaptureReport {
  title: string;
  scrollY: number;
  viewport: { w: number; h: number; dpr: number };
  timing: { fcp: number; ttfb: number; lcp: number };
  interactive: CaptureElement[];
}

export function buildCaptureScript(options?: { maxElements?: number; maxTextChars?: number }): string {
  const maxElements = options?.maxElements && options.maxElements > 0 ? Math.floor(options.maxElements) : null;
  const maxTextChars = options?.maxTextChars && options.maxTextChars > 0 ? Math.floor(options.maxTextChars) : null;
  return `((cfg) => {
  const rect = (el) => {
    const r = el.getBoundingClientRect();
    return [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)];
  };
  const isVisible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width <= 1 || r.height <= 1) return false;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse') return false;
    if (Number.parseFloat(cs.opacity || '1') <= 0) return false;
    if (el.offsetParent === null && cs.position !== 'fixed' && cs.position !== 'sticky') {
      let cur = el.parentElement;
      while (cur) {
        const pcs = getComputedStyle(cur);
        if (pcs.display === 'none' || pcs.visibility === 'hidden') return false;
        if (pcs.position === 'fixed' || pcs.position === 'sticky') return true;
        cur = cur.parentElement;
      }
      return false;
    }
    return true;
  };
  const matched = Array.from(document.querySelectorAll(
    'a[href], button, input:not([type=hidden]), select, textarea, [role=button], [role=link], [role=tab], [role=checkbox], [role=switch], [role=menuitem], [aria-haspopup], summary, [contenteditable="true"], [onclick]'
  )).filter(isVisible);
  const capped = cfg.maxElements ? matched.slice(0, cfg.maxElements) : matched;
  const interactive = capped.map((el, i) => {
    const role = el.getAttribute('role') || (el.tagName === 'A' ? 'link' : el.tagName.toLowerCase());
    const rawText = (el.innerText || el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('name') || '').trim().replace(/\\s+/g, ' ');
    const text = cfg.maxTextChars ? rawText.slice(0, cfg.maxTextChars) : rawText;
    const id = el.id ? '#' + el.id : '';
    const cls = typeof el.className === 'string' && el.className ? '.' + el.className.trim().split(/\\s+/).slice(0, 2).join('.') : '';
    return { n: i + 1, role, text, box: rect(el), sel: el.tagName.toLowerCase() + id + cls };
  });
  const paints = performance.getEntriesByType('paint');
  const nav = performance.getEntriesByType('navigation')[0];
  const lcpList = performance.getEntriesByType('largest-contentful-paint');
  const fcpEntry = paints ? paints.find((p) => p.name === 'first-contentful-paint') : null;
  return {
    title: document.title,
    scrollY: Math.round(window.scrollY),
    viewport: { w: window.innerWidth, h: window.innerHeight, dpr: window.devicePixelRatio },
    timing: {
      fcp: fcpEntry ? Math.round(fcpEntry.startTime) : -1,
      ttfb: nav ? Math.round(nav.responseStart) : -1,
      lcp: lcpList && lcpList.length ? Math.round(lcpList[lcpList.length - 1].startTime) : -1,
    },
    interactive,
  };
})(${JSON.stringify({ maxElements, maxTextChars })})`;
}

export const CAPTURE_SCRIPT = buildCaptureScript();
