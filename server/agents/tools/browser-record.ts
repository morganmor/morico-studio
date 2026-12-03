import fs from 'node:fs';
import path from 'node:path';
import type { Page, Route } from 'playwright-core';
import type { AgentToolContext, HarnessToolResult } from './shared.js';
import { bool, num, requireWorkspace, str } from './shared.js';
import { browserManager } from '../browser/manager.js';
import { resolveBrowserTab } from './browser-cdp.js';
import { settleScrollAt } from './browser-visual.js';
import { isInsideRoot } from '../workspace.js';

function takeoverRefusal(sessionId?: string): HarnessToolResult {
  return {
    ok: false,
    isError: true,
    errorCode: 'browser_takeover',
    text: browserManager.takeoverNotice(sessionId),
  };
}

function resolveWorkspaceOut(ctx: AgentToolContext, rel: string): { root: string; abs: string; relNorm: string } {
  const { root } = requireWorkspace(ctx);
  const abs = path.resolve(root, rel);
  if (!isInsideRoot(abs, root)) {
    throw new Error(`Path "${rel}" escapes the active workspace root — refused.`);
  }
  return { root, abs, relNorm: path.relative(root, abs).replace(/\\/g, '/') };
}

function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  message = 'Aborted because user took over control.',
): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error(message));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error(message));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

function parseStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).map((v) => v.trim());
}

interface CanvasMetric {
  index: number;
  id?: string;
  selector: string;
  width: number;
  height: number;
  clientWidth: number;
  clientHeight: number;
  sampleWidth: number;
  sampleHeight: number;
  source: 'raf-drawImage' | 'compositor-screenshot';
  meanAlpha: number;
  meanLuminance: number;
  thresholdsPct: Record<string, number>;
  colorSplitPct: { warm: number; cool: number; neutral: number };
  spatialGrid5x4: number[][];
}

async function sampleCanvasMetricsOnPage(page: Page): Promise<CanvasMetric[]> {
  const initial = (await page.evaluate(
    `(async () => {
      const nextFrame = (fallbackMs = 80) => new Promise((resolve) => {
        let done = false;
        const finish = () => { if (!done) { done = true; resolve(); } };
        const timer = setTimeout(finish, fallbackMs);
        requestAnimationFrame(() => { clearTimeout(timer); finish(); });
      });
      const canvases = Array.from(document.querySelectorAll('canvas'));
      const results = [];
      const thresholds = [8, 20, 40, 80, 140, 200];
      const analyzeData = (data, w, h) => {
        const total = w * h;
        if (total <= 0) return null;
        const counts = new Array(thresholds.length).fill(0);
        let alphaSum = 0;
        let lumSum = 0;
        let warm = 0, cool = 0, neutral = 0, colored = 0;
        const COLS = 5, ROWS = 4;
        const gridSums = Array.from({ length: ROWS }, () => new Array(COLS).fill(0));
        const gridCounts = Array.from({ length: ROWS }, () => new Array(COLS).fill(0));
        for (let y = 0; y < h; y += 1) {
          const gr = Math.min(ROWS - 1, Math.floor((y / h) * ROWS));
          for (let x = 0; x < w; x += 1) {
            const idx = (y * w + x) * 4;
            const r = data[idx], g = data[idx + 1], b = data[idx + 2], a = data[idx + 3];
            const af = a / 255;
            alphaSum += af;
            const lum = (0.299 * r + 0.587 * g + 0.114 * b) * af;
            lumSum += lum;
            const gc = Math.min(COLS - 1, Math.floor((x / w) * COLS));
            gridCounts[gr][gc] += 1;
            if (lum > 20) gridSums[gr][gc] += 1;
            for (let t = 0; t < thresholds.length; t += 1) {
              if (lum >= thresholds[t]) counts[t] += 1;
            }
            if (lum >= 20) {
              colored += 1;
              const rg = r - b;
              if (rg > 18) warm += 1;
              else if (rg < -18) cool += 1;
              else neutral += 1;
            }
          }
        }
        const thresholdsPct = {};
        for (let t = 0; t < thresholds.length; t += 1) {
          thresholdsPct['gt' + thresholds[t]] = Math.round((counts[t] / total) * 10000) / 100;
        }
        const spatialGrid5x4 = gridSums.map((row, rIdx) =>
          row.map((sum, cIdx) => {
            const cnt = gridCounts[rIdx][cIdx] || 1;
            return Math.round((sum / cnt) * 10000) / 100;
          }),
        );
        return {
          meanAlpha: Math.round((alphaSum / total) * 1000) / 1000,
          meanLuminance: Math.round((lumSum / total) * 100) / 100,
          thresholdsPct,
          colorSplitPct: {
            warm: colored ? Math.round((warm / colored) * 1000) / 10 : 0,
            cool: colored ? Math.round((cool / colored) * 1000) / 10 : 0,
            neutral: colored ? Math.round((neutral / colored) * 1000) / 10 : 0,
          },
          spatialGrid5x4,
        };
      };
      for (let i = 0; i < canvases.length; i += 1) {
        const el = canvases[i];
        const r = el.getBoundingClientRect();
        if (r.width <= 1 || r.height <= 1 || el.width <= 0 || el.height <= 0) continue;
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden') continue;
        const scale = el.width > 320 ? 320 / el.width : 1;
        const sw = Math.max(1, Math.round(el.width * scale));
        const sh = Math.max(1, Math.round(el.height * scale));
        const work = document.createElement('canvas');
        work.width = sw; work.height = sh;
        const ctx2d = work.getContext('2d');
        let metrics = null;
        let needsFallback = false;
        try {
          for (let attempt = 0; attempt < 4; attempt += 1) {
            if (attempt > 0) await nextFrame();
            ctx2d.clearRect(0, 0, sw, sh);
            ctx2d.drawImage(el, 0, 0, sw, sh);
            const imgData = ctx2d.getImageData(0, 0, sw, sh).data;
            const m = analyzeData(imgData, sw, sh);
            metrics = m;
            if (m && (m.meanLuminance > 0.05 || m.meanAlpha > 0.01)) break;
          }
          if (!metrics || (metrics.meanLuminance === 0 && metrics.meanAlpha === 0)) needsFallback = true;
        } catch {
          needsFallback = true;
        }
        const id = el.id || '';
        const selector = id ? '#' + CSS.escape(id) : 'canvas:nth-of-type(' + (i + 1) + ')';
        results.push({
          index: i,
          ...(id ? { id } : {}),
          selector,
          width: el.width,
          height: el.height,
          clientWidth: Math.round(r.width),
          clientHeight: Math.round(r.height),
          sampleWidth: sw,
          sampleHeight: sh,
          needsFallback,
          metrics,
        });
      }
      return results;
    })()`,
  )) as Array<{
    index: number;
    id?: string;
    selector: string;
    width: number;
    height: number;
    clientWidth: number;
    clientHeight: number;
    sampleWidth: number;
    sampleHeight: number;
    needsFallback: boolean;
    metrics: Omit<CanvasMetric, 'index' | 'id' | 'selector' | 'width' | 'height' | 'clientWidth' | 'clientHeight' | 'sampleWidth' | 'sampleHeight' | 'source'> | null;
  }>;

  const out: CanvasMetric[] = [];
  for (const item of initial) {
    if (!item.needsFallback && item.metrics) {
      out.push({
        index: item.index,
        ...(item.id ? { id: item.id } : {}),
        selector: item.selector,
        width: item.width,
        height: item.height,
        clientWidth: item.clientWidth,
        clientHeight: item.clientHeight,
        sampleWidth: item.sampleWidth,
        sampleHeight: item.sampleHeight,
        source: 'raf-drawImage',
        ...item.metrics,
      });
      continue;
    }
    try {
      const png = await Promise.race([
        page.locator('canvas').nth(item.index).screenshot({ type: 'png', timeout: 5_000 }),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('canvas screenshot timed out')), 5_500)),
      ]);
      const dataUrl = `data:image/png;base64,${png.toString('base64')}`;
      const fallback = (await page.evaluate(
        `(async (srcUrl, sw, sh) => {
          const img = await new Promise((res, rej) => {
            const im = new Image();
            im.onload = () => res(im);
            im.onerror = () => rej(new Error('decode failed'));
            im.src = srcUrl;
          });
          const work = document.createElement('canvas');
          work.width = sw; work.height = sh;
          const g = work.getContext('2d');
          g.drawImage(img, 0, 0, sw, sh);
          const data = g.getImageData(0, 0, sw, sh).data;
          const total = sw * sh;
          const thresholds = [8, 20, 40, 80, 140, 200];
          const counts = new Array(thresholds.length).fill(0);
          let alphaSum = 0, lumSum = 0, warm = 0, cool = 0, neutral = 0, colored = 0;
          const COLS = 5, ROWS = 4;
          const gridSums = Array.from({ length: ROWS }, () => new Array(COLS).fill(0));
          const gridCounts = Array.from({ length: ROWS }, () => new Array(COLS).fill(0));
          for (let y = 0; y < sh; y += 1) {
            const gr = Math.min(ROWS - 1, Math.floor((y / sh) * ROWS));
            for (let x = 0; x < sw; x += 1) {
              const idx = (y * sw + x) * 4;
              const r = data[idx], grn = data[idx + 1], b = data[idx + 2], a = data[idx + 3];
              const af = a / 255;
              alphaSum += af;
              const lum = (0.299 * r + 0.587 * grn + 0.114 * b) * af;
              lumSum += lum;
              const gc = Math.min(COLS - 1, Math.floor((x / sw) * COLS));
              gridCounts[gr][gc] += 1;
              if (lum > 20) gridSums[gr][gc] += 1;
              for (let t = 0; t < thresholds.length; t += 1) {
                if (lum >= thresholds[t]) counts[t] += 1;
              }
              if (lum >= 20) {
                colored += 1;
                const rg = r - b;
                if (rg > 18) warm += 1;
                else if (rg < -18) cool += 1;
                else neutral += 1;
              }
            }
          }
          const thresholdsPct = {};
          for (let t = 0; t < thresholds.length; t += 1) {
            thresholdsPct['gt' + thresholds[t]] = Math.round((counts[t] / total) * 10000) / 100;
          }
          const spatialGrid5x4 = gridSums.map((row, rIdx) =>
            row.map((sum, cIdx) => Math.round((sum / (gridCounts[rIdx][cIdx] || 1)) * 10000) / 100),
          );
          return {
            meanAlpha: Math.round((alphaSum / total) * 1000) / 1000,
            meanLuminance: Math.round((lumSum / total) * 100) / 100,
            thresholdsPct,
            colorSplitPct: {
              warm: colored ? Math.round((warm / colored) * 1000) / 10 : 0,
              cool: colored ? Math.round((cool / colored) * 1000) / 10 : 0,
              neutral: colored ? Math.round((neutral / colored) * 1000) / 10 : 0,
            },
            spatialGrid5x4,
          };
        })(${JSON.stringify(dataUrl)}, ${item.sampleWidth}, ${item.sampleHeight})`,
      )) as Omit<CanvasMetric, 'index' | 'id' | 'selector' | 'width' | 'height' | 'clientWidth' | 'clientHeight' | 'sampleWidth' | 'sampleHeight' | 'source'>;
      out.push({
        index: item.index,
        ...(item.id ? { id: item.id } : {}),
        selector: item.selector,
        width: item.width,
        height: item.height,
        clientWidth: item.clientWidth,
        clientHeight: item.clientHeight,
        sampleWidth: item.sampleWidth,
        sampleHeight: item.sampleHeight,
        source: 'compositor-screenshot',
        ...fallback,
      });
    } catch {
      if (item.metrics) {
        out.push({
          index: item.index,
          ...(item.id ? { id: item.id } : {}),
          selector: item.selector,
          width: item.width,
          height: item.height,
          clientWidth: item.clientWidth,
          clientHeight: item.clientHeight,
          sampleWidth: item.sampleWidth,
          sampleHeight: item.sampleHeight,
          source: 'raf-drawImage',
          ...item.metrics,
        });
      }
    }
  }
  return out;
}

/**
 * RECORD ONE — agent__browser_record_activity
 * Sweeps a page vertically (top-to-bottom or custom range), recording every
 * observable style/layout/CSS-var/animation/DOM-mutation/canvas/network change
 * chronologically and writing the complete JSON trace to the workspace.
 */
export async function browserRecordActivityTool(
  args: Record<string, unknown>,
  ctx: AgentToolContext,
): Promise<HarnessToolResult> {
  const sid = ctx.sessionId;
  if (browserManager.isTakeover(sid)) return takeoverRefusal(sid);
  const tracker = browserManager.trackAgentAbort(sid, ctx.signal);
  try {
    const outPathRaw = str(args, 'outPath').trim() || str(args, 'path').trim();
    if (!outPathRaw) {
      return {
        ok: false,
        isError: true,
        errorCode: 'schema_error',
        text: 'browser_record_activity needs "outPath" (workspace-relative .json path, e.g. "recon/scroll-activity.json").',
      };
    }
    const { abs: outAbs, relNorm: outRel } = resolveWorkspaceOut(ctx, outPathRaw);
    const framesDirRaw = str(args, 'framesDir').trim();
    const framesOut = framesDirRaw ? resolveWorkspaceOut(ctx, framesDirRaw) : null;
    if (framesOut) fs.mkdirSync(framesOut.abs, { recursive: true });

    const { page, tabId } = await resolveBrowserTab(args, sid);
    const startY = Math.max(0, Math.round(num(args, 'startY') ?? 0));
    const explicitEndY = num(args, 'endY');
    const explicitSteps = num(args, 'steps');
    const explicitStepPx = num(args, 'stepPx');
    const settleMs = Math.max(0, Math.round(num(args, 'settleMs') ?? 220));
    const trackSelectors = parseStringArray(args.trackSelectors);
    const includeCanvasMetrics = args.includeCanvasMetrics !== false;
    const includeAnimations = args.includeAnimations !== false;
    const includeNetwork = args.includeNetwork !== false;
    const includeDomMutations = args.includeDomMutations !== false;
    const restoreScroll = args.restoreScroll !== false;

    const pageMetrics = (await page.evaluate(
      `(() => {
        const vh = window.innerHeight || 0;
        const vw = window.innerWidth || 0;
        const sh = document.documentElement.scrollHeight || document.body?.scrollHeight || 0;
        return {
          url: location.href,
          title: document.title || '',
          vw,
          vh,
          dpr: window.devicePixelRatio || 1,
          initialY: Math.round(window.scrollY),
          scrollHeight: sh,
          maxY: Math.max(0, sh - vh),
        };
      })()`,
    )) as {
      url: string;
      title: string;
      vw: number;
      vh: number;
      dpr: number;
      initialY: number;
      scrollHeight: number;
      maxY: number;
    };

    if (pageMetrics.vh <= 0) {
      return { ok: false, isError: true, text: `browser_record_activity: page reported invalid viewport height (${pageMetrics.vh}).` };
    }

    // Install recorder observer & disable smooth-scrolling temporarily
    await page.evaluate(
      `((includeDom) => {
        const root = document.documentElement;
        window.__MORIKO_REC1_ORIG_SCROLL__ = {
          val: root ? root.style.getPropertyValue('scroll-behavior') : '',
          pri: root ? root.style.getPropertyPriority('scroll-behavior') : '',
        };
        if (root) root.style.setProperty('scroll-behavior', 'auto', 'important');

        const describeNode = (el) => {
          if (!el || el.nodeType !== 1) return String(el?.nodeName || '#text').toLowerCase();
          const tag = el.tagName.toLowerCase();
          const id = el.id ? '#' + el.id : '';
          const cls = typeof el.className === 'string' && el.className.trim()
            ? '.' + el.className.trim().split(/\\s+/).slice(0, 3).join('.')
            : '';
          return tag + id + cls;
        };

        const mutBuf = { added: [], removed: [], attrChanges: [], textChanges: 0, totalEvents: 0 };
        window.__MORIKO_REC1_MUTS__ = mutBuf;
        if (includeDom && root) {
          const obs = new MutationObserver((list) => {
            mutBuf.totalEvents += list.length;
            for (const m of list) {
              if (m.type === 'childList') {
                for (const n of m.addedNodes) {
                  if (n.nodeType === 1) {
                    mutBuf.added.push({
                      target: describeNode(m.target),
                      node: describeNode(n),
                      text: (n.textContent || '').trim().slice(0, 140) || undefined,
                    });
                  }
                }
                for (const n of m.removedNodes) {
                  if (n.nodeType === 1) {
                    mutBuf.removed.push({ target: describeNode(m.target), node: describeNode(n) });
                  }
                }
              } else if (m.type === 'attributes' && m.attributeName && m.target && m.target.nodeType === 1) {
                const el = m.target;
                const nextVal = el.getAttribute(m.attributeName);
                if (nextVal !== m.oldValue) {
                  mutBuf.attrChanges.push({
                    node: describeNode(el),
                    attr: m.attributeName,
                    from: m.oldValue,
                    to: nextVal,
                  });
                }
              } else if (m.type === 'characterData') {
                mutBuf.textChanges += 1;
              }
            }
          });
          obs.observe(root, { childList: true, subtree: true, attributes: true, attributeOldValue: true, characterData: true });
          window.__MORIKO_REC1_STOP__ = () => { try { obs.disconnect(); } catch {} };
        }
      })(${JSON.stringify(includeDomMutations)})`,
    );

    const capturePageState = async () =>
      (await page.evaluate(
        `((trackSelectors, includeAnims) => {
          const vh = window.innerHeight || 1;
          const vw = window.innerWidth || 1;
          const scrollY = Math.round(window.scrollY);
          const scrollHeight = document.documentElement.scrollHeight || document.body?.scrollHeight || 0;

          const buildPath = (el) => {
            if (el.id) return '#' + el.id;
            const parts = [];
            let cur = el;
            while (cur && cur.nodeType === 1 && cur !== document.documentElement) {
              let seg = cur.tagName.toLowerCase();
              if (cur.id) { parts.unshift('#' + cur.id); break; }
              const parent = cur.parentElement;
              if (parent) {
                const sameTag = Array.from(parent.children).filter((c) => c.tagName === cur.tagName);
                if (sameTag.length > 1) seg += ':nth-of-type(' + (sameTag.indexOf(cur) + 1) + ')';
              }
              parts.unshift(seg);
              cur = parent;
              if (parts.length >= 5) break;
            }
            return parts.join(' > ');
          };

          const readInlineVars = (el) => {
            const vars = {};
            const st = el.style;
            if (!st) return vars;
            for (let i = 0; i < st.length; i += 1) {
              const name = st[i];
              if (name.startsWith('--')) vars[name] = st.getPropertyValue(name).trim();
            }
            return vars;
          };

          const rootVars = readInlineVars(document.documentElement);
          const bodyVars = document.body ? readInlineVars(document.body) : {};
          for (const [k, v] of Object.entries(bodyVars)) {
            if (!(k in rootVars)) rootVars['body:' + k] = v;
          }

          const seen = new Set();
          const candidates = [];
          const addEl = (el, explicit) => {
            if (!el || el.nodeType !== 1 || seen.has(el)) return;
            seen.add(el);
            candidates.push({ el, explicit });
          };
          for (const sel of trackSelectors) {
            try {
              for (const el of document.querySelectorAll(sel)) addEl(el, true);
            } catch {}
          }
          const autoQuery = 'header,nav,main,section,article,aside,footer,figure,canvas,video,svg,h1,h2,h3,h4,[id],[style*="--"],[data-state],[aria-expanded],[aria-selected]';
          for (const el of document.querySelectorAll(autoQuery)) addEl(el, false);
          // Also capture any fixed/sticky elements not matched above
          for (const el of document.querySelectorAll('div,button,a')) {
            if (seen.has(el)) continue;
            const pos = getComputedStyle(el).position;
            if (pos === 'fixed' || pos === 'sticky') addEl(el, false);
          }

          const elements = {};
          for (const { el, explicit } of candidates) {
            const cs = getComputedStyle(el);
            const r = el.getBoundingClientRect();
            const inlineVars = readInlineVars(el);
            const dataAttrs = {};
            for (const a of el.attributes) {
              if (a.name.startsWith('data-') || a.name.startsWith('aria-') || a.name === 'hidden') {
                dataAttrs[a.name] = a.value;
              }
            }
            const key = buildPath(el);
            const inViewport = r.bottom > 0 && r.top < vh && r.right > 0 && r.left < vw && cs.display !== 'none' && cs.visibility !== 'hidden';
            elements[key] = {
              explicit,
              tag: el.tagName.toLowerCase(),
              id: el.id || undefined,
              classes: typeof el.className === 'string' ? el.className.trim() : '',
              rect: { top: Math.round(r.top), left: Math.round(r.left), width: Math.round(r.width), height: Math.round(r.height) },
              inViewport,
              opacity: cs.opacity,
              visibility: cs.visibility,
              display: cs.display,
              position: cs.position,
              zIndex: cs.zIndex,
              transform: cs.transform,
              translate: cs.translate || 'none',
              backgroundColor: cs.backgroundColor,
              inlineVars,
              dataAttrs,
              textPreview: (el.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 100) || undefined,
            };
          }

          let animations = [];
          if (includeAnims) {
            try {
              animations = document.getAnimations().map((a) => {
                const effect = a.effect;
                const targetEl = effect && 'target' in effect ? effect.target : null;
                const timing = effect && typeof effect.getTiming === 'function' ? effect.getTiming() : {};
                return {
                  name: a.animationName || a.id || '(waapi)',
                  playState: a.playState,
                  currentTime: typeof a.currentTime === 'number' ? Math.round(a.currentTime) : null,
                  duration: timing.duration ?? null,
                  target: targetEl && targetEl.nodeType === 1 ? buildPath(targetEl) : undefined,
                };
              });
            } catch {}
          }

          const muts = window.__MORIKO_REC1_MUTS__ || { added: [], removed: [], attrChanges: [], textChanges: 0, totalEvents: 0 };
          const flushedMutations = {
            totalEvents: muts.totalEvents,
            added: muts.added.splice(0, muts.added.length),
            removed: muts.removed.splice(0, muts.removed.length),
            attrChanges: muts.attrChanges.splice(0, muts.attrChanges.length),
            textChanges: muts.textChanges,
          };
          muts.totalEvents = 0;
          muts.textChanges = 0;

          return { scrollY, scrollHeight, rootVars, elements, animations, mutations: flushedMutations };
        })(${JSON.stringify(trackSelectors)}, ${JSON.stringify(includeAnimations)})`,
      )) as {
        scrollY: number;
        scrollHeight: number;
        rootVars: Record<string, string>;
        elements: Record<string, Record<string, unknown>>;
        animations: Array<Record<string, unknown>>;
        mutations: {
          totalEvents: number;
          added: Array<Record<string, unknown>>;
          removed: Array<Record<string, unknown>>;
          attrChanges: Array<Record<string, unknown>>;
          textChanges: number;
        };
      };

    type StopRecord = {
      stop: number;
      targetY: number;
      actualY: number;
      scrollHeight: number;
      progressPct: number;
      frameFile?: string;
      rootVars: Record<string, string>;
      rootVarDeltas: Record<string, { from: string | undefined; to: string | undefined }>;
      activeAnimationsCount: number;
      animations: Array<Record<string, unknown>>;
      styleAndVisibilityChanges: Array<{ key: string; changes: Record<string, { from: unknown; to: unknown }> }>;
      trackedElements?: Record<string, unknown>;
      viewportEntered: string[];
      viewportExited: string[];
      domMutations: {
        totalEvents: number;
        added: Array<Record<string, unknown>>;
        removed: Array<Record<string, unknown>>;
        attrChanges: Array<Record<string, unknown>>;
        textChanges: number;
      };
      canvasMetrics?: CanvasMetric[];
      networkTriggered?: Array<{ status: number; method: string; resourceType: string; mimeType: string; bytes: number; url: string }>;
      diagnostics?: Array<{ kind: string; text: string }>;
    };

    const timeline: StopRecord[] = [];
    const allNetworkTriggered: Array<{ stop: number; y: number; status: number; method: string; resourceType: string; url: string }> = [];
    let prevRootVars: Record<string, string> | null = null;
    let prevElements: Record<string, Record<string, unknown>> | null = null;
    let lastNetSeq = browserManager.getNetworkCursor(sid);
    let lastDiagSeq = browserManager.getDiagnosticsCursor(sid);
    let finalScrollHeight = pageMetrics.scrollHeight;
    let abortedEarly = false;

    const targetEndYInitial = explicitEndY !== undefined
      ? Math.max(startY, Math.round(explicitEndY))
      : Math.max(startY, pageMetrics.maxY);

    const stopQueue: number[] = [];
    if (explicitSteps !== undefined && explicitSteps >= 1) {
      const count = Math.max(1, Math.round(explicitSteps));
      for (let i = 0; i < count; i += 1) {
        const ratio = count === 1 ? 0 : i / (count - 1);
        stopQueue.push(Math.round(startY + (targetEndYInitial - startY) * ratio));
      }
    } else {
      const stepPx = Math.max(1, Math.round(explicitStepPx ?? Math.round(pageMetrics.vh * 0.5)));
      for (let y = startY; y < targetEndYInitial; y += stepPx) {
        stopQueue.push(y);
      }
      if (stopQueue.length === 0 || stopQueue[stopQueue.length - 1] !== targetEndYInitial) {
        stopQueue.push(targetEndYInitial);
      }
    }

    const dynamicStepPx = Math.max(1, Math.round(explicitStepPx ?? Math.round(pageMetrics.vh * 0.5)));
    const DIFF_PROPS = ['opacity', 'visibility', 'display', 'position', 'zIndex', 'transform', 'translate', 'classes', 'backgroundColor'] as const;

    try {
      for (let idx = 0; idx < stopQueue.length; idx += 1) {
        if (tracker.signal.aborted) {
          abortedEarly = true;
          break;
        }
        const targetY = stopQueue[idx];
        const actualY = await raceWithAbort(settleScrollAt(page, targetY, settleMs), tracker.signal);
        const state = await raceWithAbort(capturePageState(), tracker.signal);
        finalScrollHeight = Math.max(finalScrollHeight, state.scrollHeight);

        // If endY was not explicitly fixed and lazy-loading grew scrollHeight, append extra stops.
        if (explicitEndY === undefined && explicitSteps === undefined && idx === stopQueue.length - 1) {
          const newMaxY = Math.max(0, state.scrollHeight - pageMetrics.vh);
          if (newMaxY > targetY + 10) {
            for (let ny = targetY + dynamicStepPx; ny < newMaxY; ny += dynamicStepPx) {
              stopQueue.push(ny);
            }
            if (stopQueue[stopQueue.length - 1] !== newMaxY) stopQueue.push(newMaxY);
          }
        }

        const rootVarDeltas: Record<string, { from: string | undefined; to: string | undefined }> = {};
        if (prevRootVars) {
          const allKeys = new Set([...Object.keys(prevRootVars), ...Object.keys(state.rootVars)]);
          for (const k of allKeys) {
            if (prevRootVars[k] !== state.rootVars[k]) {
              rootVarDeltas[k] = { from: prevRootVars[k], to: state.rootVars[k] };
            }
          }
        }

        const styleAndVisibilityChanges: Array<{ key: string; changes: Record<string, { from: unknown; to: unknown }> }> = [];
        const viewportEntered: string[] = [];
        const viewportExited: string[] = [];
        const trackedElements: Record<string, unknown> = {};

        for (const [key, cur] of Object.entries(state.elements)) {
          if (cur.explicit) trackedElements[key] = cur;
          if (!prevElements) continue;
          const prev = prevElements[key];
          if (!prev) {
            if (cur.inViewport) viewportEntered.push(key);
            styleAndVisibilityChanges.push({ key, changes: { appearedInDom: { from: false, to: true } } });
            continue;
          }
          if (!prev.inViewport && cur.inViewport) viewportEntered.push(key);
          if (prev.inViewport && !cur.inViewport) viewportExited.push(key);
          const changes: Record<string, { from: unknown; to: unknown }> = {};
          for (const prop of DIFF_PROPS) {
            if (prev[prop] !== cur[prop]) { changes[prop] = { from: prev[prop], to: cur[prop] }; }
          }
          const prevVars = (prev.inlineVars as Record<string, string>) || {};
          const curVars = (cur.inlineVars as Record<string, string>) || {};
          for (const vk of new Set([...Object.keys(prevVars), ...Object.keys(curVars)])) {
            if (prevVars[vk] !== curVars[vk]) {
              changes[`var:${vk}`] = { from: prevVars[vk], to: curVars[vk] };
            }
          }
          const prevData = (prev.dataAttrs as Record<string, string>) || {};
          const curData = (cur.dataAttrs as Record<string, string>) || {};
          for (const dk of new Set([...Object.keys(prevData), ...Object.keys(curData)])) {
            if (prevData[dk] !== curData[dk]) {
              changes[`attr:${dk}`] = { from: prevData[dk], to: curData[dk] };
            }
          }
          if (Object.keys(changes).length > 0) {
            styleAndVisibilityChanges.push({ key, changes });
          }
        }

        const canvasMetrics = includeCanvasMetrics
          ? await raceWithAbort(sampleCanvasMetricsOnPage(page), tracker.signal)
          : undefined;

        let networkTriggered: StopRecord['networkTriggered'];
        if (includeNetwork) {
          const netEntries = browserManager.getNetworkSinceSeq(lastNetSeq, { tabId }, sid);
          if (netEntries.length > 0) {
            lastNetSeq = netEntries[netEntries.length - 1].seq;
            networkTriggered = netEntries.map((n) => ({
              status: n.status,
              method: n.method,
              resourceType: n.resourceType,
              mimeType: n.mimeType,
              bytes: n.bytes,
              url: n.url,
            }));
            for (const n of netEntries) {
              allNetworkTriggered.push({ stop: idx + 1, y: actualY, status: n.status, method: n.method, resourceType: n.resourceType, url: n.url });
            }
          }
        }

        const diagEntries = browserManager.getDiagnosticsSinceSeq(lastDiagSeq, { tabId }, sid);
        let diagnostics: StopRecord['diagnostics'];
        if (diagEntries.length > 0) {
          lastDiagSeq = diagEntries[diagEntries.length - 1].seq;
          diagnostics = diagEntries.map((d) => ({ kind: d.kind, text: d.text }));
        }

        let frameFile: string | undefined;
        if (framesOut) {
          const fname = `stop-${String(idx + 1).padStart(3, '0')}-y${actualY}.png`;
          const fAbs = path.join(framesOut.abs, fname);
          const buf = await raceWithAbort(page.screenshot({ type: 'png' }), tracker.signal);
          fs.writeFileSync(fAbs, buf);
          frameFile = `${framesOut.relNorm}/${fname}`;
        }

        const denom = Math.max(1, finalScrollHeight - pageMetrics.vh);
        timeline.push({
          stop: idx + 1,
          targetY,
          actualY,
          scrollHeight: state.scrollHeight,
          progressPct: Math.round((actualY / denom) * 1000) / 10,
          ...(frameFile ? { frameFile } : {}),
          rootVars: state.rootVars,
          rootVarDeltas,
          activeAnimationsCount: state.animations.filter((a) => a.playState === 'running').length,
          animations: state.animations,
          styleAndVisibilityChanges,
          ...(Object.keys(trackedElements).length ? { trackedElements } : {}),
          viewportEntered,
          viewportExited,
          domMutations: state.mutations,
          ...(canvasMetrics && canvasMetrics.length ? { canvasMetrics } : {}),
          ...(networkTriggered ? { networkTriggered } : {}),
          ...(diagnostics ? { diagnostics } : {}),
        });

        prevRootVars = state.rootVars;
        prevElements = state.elements;
      }
    } finally {
      await page.evaluate(
        `(() => {
          try { if (typeof window.__MORIKO_REC1_STOP__ === 'function') window.__MORIKO_REC1_STOP__(); } catch {}
          delete window.__MORIKO_REC1_STOP__;
          delete window.__MORIKO_REC1_MUTS__;
          const orig = window.__MORIKO_REC1_ORIG_SCROLL__;
          const root = document.documentElement;
          if (root && orig) {
            if (orig.val) root.style.setProperty('scroll-behavior', orig.val, orig.pri || '');
            else root.style.removeProperty('scroll-behavior');
          }
          delete window.__MORIKO_REC1_ORIG_SCROLL__;
        })()`,
      ).catch(() => undefined);
      if (restoreScroll) {
        await settleScrollAt(page, pageMetrics.initialY, 40).catch(() => undefined);
      }
    }

    if (abortedEarly && browserManager.isTakeover(sid)) return takeoverRefusal(sid);

    const hotspots = timeline
      .map((t) => ({
        stop: t.stop,
        y: t.actualY,
        styleChanges: t.styleAndVisibilityChanges.length,
        rootVarChanges: Object.keys(t.rootVarDeltas).length,
        domMutations: t.domMutations.totalEvents,
        networkCount: t.networkTriggered?.length ?? 0,
        canvasGt20Pct: t.canvasMetrics?.[0]?.thresholdsPct?.gt20,
        score: t.styleAndVisibilityChanges.length * 2 + Object.keys(t.rootVarDeltas).length * 3 + t.domMutations.totalEvents + (t.networkTriggered?.length ?? 0) * 2,
      }))
      .filter((h) => h.score > 0 || h.canvasGt20Pct !== undefined)
      .sort((a, b) => b.score - a.score);

    const report = {
      recorder: 'record_one_activity',
      recordedAt: new Date().toISOString(),
      url: pageMetrics.url,
      title: pageMetrics.title,
      tabId,
      viewport: { width: pageMetrics.vw, height: pageMetrics.vh, dpr: pageMetrics.dpr },
      scrollRange: {
        startY,
        endY: timeline.length ? timeline[timeline.length - 1].actualY : startY,
        initialScrollHeight: pageMetrics.scrollHeight,
        finalScrollHeight,
      },
      totalStops: timeline.length,
      abortedEarly,
      summary: {
        totalStyleAndVisibilityChanges: timeline.reduce((acc, t) => acc + t.styleAndVisibilityChanges.length, 0),
        totalDomMutationEvents: timeline.reduce((acc, t) => acc + t.domMutations.totalEvents, 0),
        totalNetworkTriggered: allNetworkTriggered.length,
        canvasCount: timeline[0]?.canvasMetrics?.length ?? 0,
      },
      hotspots,
      networkTriggered: allNetworkTriggered,
      timeline,
    };

    fs.mkdirSync(path.dirname(outAbs), { recursive: true });
    fs.writeFileSync(outAbs, JSON.stringify(report, null, 2), 'utf8');
    const fileSize = fs.statSync(outAbs).size;
    browserManager.logAction('record_activity', `${timeline.length} stops -> ${outRel} (${fileSize} bytes)`, sid);

    const topHotspots = hotspots.slice(0, 10).map(
      (h) => `  - stop #${h.stop} y=${h.y}px: styleDeltas=${h.styleChanges}, rootVars=${h.rootVarChanges}, domMuts=${h.domMutations}, net=${h.networkCount}${h.canvasGt20Pct !== undefined ? `, canvas(>20)=${h.canvasGt20Pct}%` : ''}`,
    );
    return {
      ok: true,
      isError: false,
      diff: `A\t${outRel}`,
      text:
        `Recorded full page scroll activity (${timeline.length} stop(s), y=${startY}..${report.scrollRange.endY}px, scrollHeight=${finalScrollHeight}px) → **${outRel}** (${fileSize} bytes).` +
        (framesOut ? ` Frames saved in **${framesOut.relNorm}/**.` : '') +
        `\nSummary: ${report.summary.totalStyleAndVisibilityChanges} style/visibility delta(s), ${report.summary.totalDomMutationEvents} DOM mutation event(s), ${report.summary.totalNetworkTriggered} lazy network request(s), ${report.summary.canvasCount} canvas(es).` +
        (topHotspots.length ? `\nTop activity hotspots:\n${topHotspots.join('\n')}` : ''),
    };
  } catch (error) {
    if (tracker.signal.aborted && browserManager.isTakeover(sid)) return takeoverRefusal(sid);
    return {
      ok: false,
      isError: true,
      text: `browser_record_activity failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  } finally {
    tracker.dispose();
  }
}

/**
 * RECORD TWO — agent__browser_record_interactions
 * Automatically discovers safe interactive controls (buttons, tabs, menuitems,
 * dropdown triggers, switches, accordions, selects), probes hover + click with
 * a navigation/popup guard, records full DOM/attribute/panel/SVG/network diffs,
 * and writes the complete UI State-Flow Map to the workspace.
 */
export async function browserRecordInteractionsTool(
  args: Record<string, unknown>,
  ctx: AgentToolContext,
): Promise<HarnessToolResult> {
  const sid = ctx.sessionId;
  if (browserManager.isTakeover(sid)) return takeoverRefusal(sid);
  const tracker = browserManager.trackAgentAbort(sid, ctx.signal);
  try {
    const outPathRaw = str(args, 'outPath').trim() || str(args, 'path').trim();
    if (!outPathRaw) {
      return {
        ok: false,
        isError: true,
        errorCode: 'schema_error',
        text: 'browser_record_interactions needs "outPath" (workspace-relative .json path, e.g. "recon/interactions-map.json").',
      };
    }
    const { abs: outAbs, relNorm: outRel } = resolveWorkspaceOut(ctx, outPathRaw);
    const screenshotsDirRaw = str(args, 'screenshotsDir').trim();
    const shotsOut = screenshotsDirRaw ? resolveWorkspaceOut(ctx, screenshotsDirRaw) : null;
    if (shotsOut) fs.mkdirSync(shotsOut.abs, { recursive: true });

    const { page, tabId } = await resolveBrowserTab(args, sid);
    const scopeSelector = str(args, 'scopeSelector').trim() || 'body';
    const includeSelectors = parseStringArray(args.includeSelectors);
    const excludeSelectors = parseStringArray(args.excludeSelectors);
    const explicitMax = num(args, 'maxInteractions');
    const maxInteractions = explicitMax !== undefined && explicitMax > 0 ? Math.round(explicitMax) : null;
    const includeHover = args.includeHover !== false;
    const allowNavigation = bool(args, 'allowNavigation') === true;
    const resetStateAfterEach = args.resetStateAfterEach !== false;
    const settleMs = Math.max(0, Math.round(num(args, 'settleMs') ?? 280));
    const restoreScroll = args.restoreScroll !== false;

    const baseUrl = page.url();
    const baseUrlObj = (() => { try { return new URL(baseUrl); } catch { return null; } })();
    const initialScrollY = (await page.evaluate('Math.round(window.scrollY)')) as number;

    // Discover interactive targets cleanly (handles position:fixed elements accurately)
    const discovery = (await page.evaluate(
      `((cfg) => {
        const root = document.querySelector(cfg.scopeSelector) || document.body;
        if (!root) return { error: 'scopeSelector not found: ' + cfg.scopeSelector };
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
        const buildSelector = (el) => {
          if (el.id) return '#' + CSS.escape(el.id);
          const parts = [];
          let cur = el;
          while (cur && cur.nodeType === 1 && cur !== document.body && cur !== document.documentElement) {
            let seg = cur.tagName.toLowerCase();
            if (cur.id) { parts.unshift('#' + CSS.escape(cur.id)); break; }
            const parent = cur.parentElement;
            if (parent) {
              const sameTag = Array.from(parent.children).filter((c) => c.tagName === cur.tagName);
              if (sameTag.length > 1) seg += ':nth-of-type(' + (sameTag.indexOf(cur) + 1) + ')';
            }
            parts.unshift(seg);
            cur = parent;
          }
          return parts.join(' > ');
        };

        const baseQuery = 'button, [role="tab"], [role="button"], [role="menuitem"], [role="switch"], [role="checkbox"], [role="radio"], [aria-haspopup], [aria-expanded], [aria-controls], summary, select, input[type="checkbox"], input[type="radio"], a[href^="#"]';
        const seen = new Set();
        const rawNodes = [];
        const add = (el, forced) => {
          if (!el || el.nodeType !== 1 || seen.has(el)) return;
          seen.add(el);
          rawNodes.push({ el, forced });
        };
        for (const sel of cfg.includeSelectors) {
          try { for (const el of root.querySelectorAll(sel)) add(el, true); } catch {}
        }
        for (const el of root.querySelectorAll(baseQuery)) add(el, false);

        const DANGEROUS_RE = /\\b(log\\s*out|sign\\s*out|delete\\s*account|remove\\s*account|checkout|purchase|pay\\s*now|unsubscribe|destroy)\\b/i;
        const targets = [];
        const skipped = [];
        let idx = 0;
        for (const { el, forced } of rawNodes) {
          const selector = buildSelector(el);
          const tag = el.tagName.toLowerCase();
          const role = el.getAttribute('role') || tag;
          const text = (el.innerText || el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('name') || '').trim().replace(/\\s+/g, ' ');
          if (!forced && cfg.excludeSelectors.some((ex) => { try { return el.matches(ex); } catch { return false; } })) {
            skipped.push({ selector, tag, role, text, reason: 'excluded_by_selector' });
            continue;
          }
          if (!isVisible(el)) {
            skipped.push({ selector, tag, role, text, reason: 'not_visible' });
            continue;
          }
          if (el.disabled === true || el.getAttribute('aria-disabled') === 'true') {
            skipped.push({ selector, tag, role, text, reason: 'disabled' });
            continue;
          }
          if (tag === 'input' && el.getAttribute('type') === 'file') {
            skipped.push({ selector, tag, role, text, reason: 'file_input' });
            continue;
          }
          if (tag === 'a') {
            const href = (el.getAttribute('href') || '').trim();
            const isTrigger = el.hasAttribute('aria-haspopup') || el.hasAttribute('aria-expanded') || el.hasAttribute('aria-controls') || href.startsWith('#') || href === '' || href.toLowerCase().startsWith('javascript:');
            if (!forced && !isTrigger) {
              skipped.push({ selector, tag, role, text, href, reason: 'external_or_page_link' });
              continue;
            }
          }
          if (!forced && DANGEROUS_RE.test(text)) {
            skipped.push({ selector, tag, role, text, reason: 'safety_destructive_or_auth_keyword' });
            continue;
          }
          const tablist = el.closest('[role="tablist"]');
          const tablistKey = tablist ? buildSelector(tablist) : undefined;
          const r = el.getBoundingClientRect();
          idx += 1;
          el.setAttribute('data-moriko-rec2-id', String(idx));
          targets.push({
            id: idx,
            selector,
            tag,
            role,
            text,
            ariaControls: el.getAttribute('aria-controls') || undefined,
            ariaExpanded: el.getAttribute('aria-expanded') || undefined,
            ariaSelected: el.getAttribute('aria-selected') || undefined,
            ariaHaspopup: el.getAttribute('aria-haspopup') || undefined,
            tablistKey,
            docY: Math.round(r.top + window.scrollY),
          });
        }
        return { targets, skipped };
      })(${JSON.stringify({ scopeSelector, includeSelectors, excludeSelectors })})`,
    )) as {
      error?: string;
      targets?: Array<{
        id: number;
        selector: string;
        tag: string;
        role: string;
        text: string;
        ariaControls?: string;
        ariaExpanded?: string;
        ariaSelected?: string;
        ariaHaspopup?: string;
        tablistKey?: string;
        docY: number;
      }>;
      skipped?: Array<Record<string, unknown>>;
    };

    if (discovery.error) {
      return { ok: false, isError: true, text: `browser_record_interactions: ${discovery.error}` };
    }
    const discoveredTargets = discovery.targets ?? [];
    const skipped = discovery.skipped ?? [];
    const queue = maxInteractions ? discoveredTargets.slice(0, maxInteractions) : discoveredTargets;

    // Set up navigation, popup, and dialog guards
    const attemptedNavigations: string[] = [];
    const attemptedPopups: string[] = [];
    const prevDialogPolicy = browserManager.getDialogPolicy(sid);
    if (!prevDialogPolicy) browserManager.setDialogPolicy({ action: 'dismiss' }, sid);

    const routeHandler = async (route: Route) => {
      const req = route.request();
      const isNav = typeof req.isNavigationRequest === 'function'
        ? req.isNavigationRequest()
        : (typeof req.resourceType === 'function' ? req.resourceType() === 'document' : false);
      const isMainFrame = typeof req.frame === 'function' && typeof page.mainFrame === 'function'
        ? req.frame() === page.mainFrame()
        : true;
      if (!allowNavigation && isNav && isMainFrame) {
        const reqUrl = req.url();
        if (reqUrl !== baseUrl) {
          attemptedNavigations.push(reqUrl);
          await route.abort('aborted').catch(() => undefined);
          return;
        }
      }
      await route.continue().catch(() => undefined);
    };
    const pageContext = page.context();
    const popupHandler = (newPage: Page) => {
      if (newPage === page) return;
      const popupUrl = newPage.url() || '(about:blank)';
      attemptedPopups.push(popupUrl);
      if (!allowNavigation) void newPage.close().catch(() => undefined);
    };

    if (!allowNavigation) {
      await page.route('**/*', routeHandler);
      pageContext.on('page', popupHandler);
      await page.evaluate(
        `(() => {
          window.__MORIKO_REC2_POPUPS__ = [];
          window.__MORIKO_REC2_ORIG_OPEN__ = window.open;
          window.open = function(u) {
            window.__MORIKO_REC2_POPUPS__.push(String(u || ''));
            return null;
          };
        })()`,
      );
    }

    const snapshotUiState = async (recId: number, ariaControls?: string) =>
      (await page.evaluate(
        `((recId, ariaControls) => {
          const el = document.querySelector('[data-moriko-rec2-id="' + recId + '"]');
          const isVis = (n) => {
            if (!n || n.nodeType !== 1) return false;
            const r = n.getBoundingClientRect();
            if (r.width <= 1 || r.height <= 1) return false;
            const cs = getComputedStyle(n);
            return cs.display !== 'none' && cs.visibility !== 'hidden' && Number.parseFloat(cs.opacity || '1') > 0;
          };
          const desc = (n) => {
            const tag = n.tagName.toLowerCase();
            const id = n.id ? '#' + n.id : '';
            const role = n.getAttribute('role') || '';
            return tag + id + (role ? '[role=' + role + ']' : '');
          };
          const attrs = {};
          if (el) {
            for (const a of el.attributes) {
              if (a.name !== 'data-moriko-rec2-id') attrs[a.name] = a.value;
            }
          }
          const overlays = [];
          for (const n of document.querySelectorAll('[role="dialog"], [role="menu"], [role="listbox"], [role="tabpanel"], [popover], dialog[open], [data-state="open"]')) {
            if (!isVis(n)) continue;
            const links = Array.from(n.querySelectorAll('a[href]')).map((a) => ({
              text: (a.textContent || '').trim(),
              href: a.getAttribute('href'),
            }));
            overlays.push({
              key: desc(n),
              role: n.getAttribute('role') || n.tagName.toLowerCase(),
              text: (n.innerText || n.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 800),
              svgCount: n.querySelectorAll('svg').length,
              tableCount: n.querySelectorAll('table').length,
              links,
            });
          }
          let controlledPanel = null;
          if (ariaControls) {
            const target = document.getElementById(ariaControls);
            if (target) {
              const svgs = Array.from(target.querySelectorAll('svg')).map((s) => ({
                viewBox: s.getAttribute('viewBox') || undefined,
                paths: s.querySelectorAll('path').length,
                circles: s.querySelectorAll('circle').length,
                texts: Array.from(s.querySelectorAll('text')).map((t) => (t.textContent || '').trim()).filter(Boolean),
              }));
              controlledPanel = {
                id: ariaControls,
                visible: isVis(target),
                text: (target.innerText || target.textContent || '').trim().replace(/\\s+/g, ' '),
                svgSummary: svgs,
                tableCount: target.querySelectorAll('table').length,
              };
            }
          }
          const container = el ? (el.closest('section, article, main, [role="region"]') || el.parentElement) : null;
          const containerSummary = container ? {
            textLen: (container.innerText || '').trim().length,
            textPreview: (container.innerText || '').trim().replace(/\\s+/g, ' ').slice(0, 600),
            svgCount: container.querySelectorAll('svg').length,
            svgTextSignature: Array.from(container.querySelectorAll('svg text')).map((t) => (t.textContent || '').trim()).filter(Boolean).join('|'),
          } : null;
          return {
            url: location.href,
            hash: location.hash,
            exists: Boolean(el),
            attrs,
            overlays,
            controlledPanel,
            containerSummary,
          };
        })(${recId}, ${JSON.stringify(ariaControls ?? null)})`,
      )) as {
        url: string;
        hash: string;
        exists: boolean;
        attrs: Record<string, string>;
        overlays: Array<{ key: string; role: string; text: string; svgCount: number; tableCount: number; links: Array<{ text: string; href: string | null }> }>;
        controlledPanel: Record<string, unknown> | null;
        containerSummary: { textLen: number; textPreview: string; svgCount: number; svgTextSignature: string } | null;
      };

    const interactions: Array<Record<string, unknown>> = [];
    const initialTabByGroup = new Map<string, number>();
    for (const t of queue) {
      if (t.tablistKey && t.ariaSelected === 'true' && !initialTabByGroup.has(t.tablistKey)) {
        initialTabByGroup.set(t.tablistKey, t.id);
      }
    }
    const tabGroupLastIdx = new Map<string, number>();
    queue.forEach((t, i) => { if (t.tablistKey) tabGroupLastIdx.set(t.tablistKey, i); });

    let abortedEarly = false;
    try {
      for (let i = 0; i < queue.length; i += 1) {
        if (tracker.signal.aborted) {
          abortedEarly = true;
          break;
        }
        const target = queue[i];
        const recSel = `[data-moriko-rec2-id="${target.id}"]`;
        const navBefore = attemptedNavigations.length;
        const popBefore = attemptedPopups.length;
        const netSeqBefore = browserManager.getNetworkCursor(sid);
        const diagSeqBefore = browserManager.getDiagnosticsCursor(sid);

        try {
          // Scroll target smoothly-disabled into center
          await page.evaluate(
            `((sel) => {
              const el = document.querySelector(sel);
              if (el) el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
            })(${JSON.stringify(recSel)})`,
          );
          await page.evaluate('new Promise((r) => { let d = false; const f = () => { if (!d) { d = true; r(); } }; const t = setTimeout(f, 80); requestAnimationFrame(() => { clearTimeout(t); f(); }); })');

          const preState = await snapshotUiState(target.id, target.ariaControls);
          if (!preState.exists) {
            interactions.push({ id: target.id, selector: target.selector, role: target.role, text: target.text, status: 'detached_before_probe' });
            continue;
          }

          // Install short-lived per-action MutationObserver
          await page.evaluate(
            `(() => {
              if (window.__MORIKO_REC2_OBS__) { try { window.__MORIKO_REC2_OBS__.disconnect(); } catch {} }
              const buf = { total: 0, added: [], removed: [], attrs: [] };
              window.__MORIKO_REC2_BUF__ = buf;
              const obs = new MutationObserver((list) => {
                buf.total += list.length;
                for (const m of list) {
                  if (m.type === 'childList') {
                    for (const n of m.addedNodes) {
                      if (n.nodeType === 1) buf.added.push({ tag: n.tagName.toLowerCase(), id: n.id || undefined, role: n.getAttribute('role') || undefined, text: (n.textContent || '').trim().slice(0, 140) || undefined });
                    }
                    for (const n of m.removedNodes) {
                      if (n.nodeType === 1) buf.removed.push({ tag: n.tagName.toLowerCase(), id: n.id || undefined });
                    }
                  } else if (m.type === 'attributes' && m.attributeName && m.target && m.target.nodeType === 1) {
                    const el = m.target;
                    const nextV = el.getAttribute(m.attributeName);
                    if (nextV !== m.oldValue) {
                      buf.attrs.push({ tag: el.tagName.toLowerCase(), id: el.id || undefined, attr: m.attributeName, from: m.oldValue, to: nextV });
                    }
                  }
                }
              });
              obs.observe(document.body, { childList: true, subtree: true, attributes: true, attributeOldValue: true });
              window.__MORIKO_REC2_OBS__ = obs;
            })()`,
          );

          // Optional hover probe
          let hoverAppeared: Array<Record<string, unknown>> = [];
          if (includeHover) {
            try {
              const loc = page.locator(recSel).first();
              const hoverPromise = typeof loc.hover === 'function'
                ? loc.hover({ timeout: 3_000 })
                : page.hover(recSel, { timeout: 3_000 });
              await raceWithAbort(hoverPromise, tracker.signal);
              if (settleMs > 0) await raceWithAbort(page.waitForTimeout(settleMs), tracker.signal);
              const hoverState = await snapshotUiState(target.id, target.ariaControls);
              const preKeys = new Set(preState.overlays.map((o) => `${o.key}|${o.text.slice(0, 80)}`));
              hoverAppeared = hoverState.overlays.filter((o) => !preKeys.has(`${o.key}|${o.text.slice(0, 80)}`));
            } catch {
              // hover best-effort
            }
          }

          // Perform click or select inspection
          let selectOptions: string[] | undefined;
          if (target.tag === 'select') {
            selectOptions = (await page.evaluate(
              `((sel) => {
                const s = document.querySelector(sel);
                return s ? Array.from(s.options).map((o) => o.value + ':' + o.textContent.trim()) : [];
              })(${JSON.stringify(recSel)})`,
            )) as string[];
          } else {
            const loc = page.locator(recSel).first();
            await raceWithAbort(loc.click({ timeout: 5_000 }), tracker.signal);
          }

          if (settleMs > 0) await raceWithAbort(page.waitForTimeout(settleMs), tracker.signal);
          await page.evaluate('new Promise((r) => { let d = false; const f = () => { if (!d) { d = true; r(); } }; const t = setTimeout(f, 120); requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(t); f(); })); })');

          const postState = await snapshotUiState(target.id, target.ariaControls);
          const muts = (await page.evaluate(
            `(() => {
              if (window.__MORIKO_REC2_OBS__) { try { window.__MORIKO_REC2_OBS__.disconnect(); } catch {} delete window.__MORIKO_REC2_OBS__; }
              const b = window.__MORIKO_REC2_BUF__ || { total: 0, added: [], removed: [], attrs: [] };
              delete window.__MORIKO_REC2_BUF__;
              const pagePopups = Array.isArray(window.__MORIKO_REC2_POPUPS__) ? window.__MORIKO_REC2_POPUPS__.splice(0) : [];
              return { ...b, pagePopups };
            })()`,
          )) as { total: number; added: unknown[]; removed: unknown[]; attrs: unknown[]; pagePopups: string[] };

          const attrDeltas: Record<string, { from: string | undefined; to: string | undefined }> = {};
          for (const k of new Set([...Object.keys(preState.attrs), ...Object.keys(postState.attrs)])) {
            if (preState.attrs[k] !== postState.attrs[k]) {
              attrDeltas[k] = { from: preState.attrs[k], to: postState.attrs[k] };
            }
          }

          const preOverlayKeys = new Set(preState.overlays.map((o) => `${o.key}|${o.text.slice(0, 80)}`));
          const postOverlayKeys = new Set(postState.overlays.map((o) => `${o.key}|${o.text.slice(0, 80)}`));
          const appearedOverlays = postState.overlays.filter((o) => !preOverlayKeys.has(`${o.key}|${o.text.slice(0, 80)}`));
          const disappearedOverlays = preState.overlays.filter((o) => !postOverlayKeys.has(`${o.key}|${o.text.slice(0, 80)}`)).map((o) => o.key);

          const containerChanged = Boolean(
            preState.containerSummary && postState.containerSummary &&
            (preState.containerSummary.textPreview !== postState.containerSummary.textPreview ||
              preState.containerSummary.svgCount !== postState.containerSummary.svgCount ||
              preState.containerSummary.svgTextSignature !== postState.containerSummary.svgTextSignature),
          );

          const netTriggered = browserManager.getNetworkSinceSeq(netSeqBefore, { tabId }, sid).map((n) => ({
            status: n.status, method: n.method, resourceType: n.resourceType, url: n.url,
          }));
          const diagTriggered = browserManager.getDiagnosticsSinceSeq(diagSeqBefore, { tabId }, sid).map((d) => ({
            kind: d.kind, text: d.text,
          }));
          const navBlocked = attemptedNavigations.slice(navBefore);
          const popupsBlocked = [...attemptedPopups.slice(popBefore), ...muts.pagePopups];

          const stateChanged = Boolean(
            Object.keys(attrDeltas).length > 0 ||
            appearedOverlays.length > 0 ||
            disappearedOverlays.length > 0 ||
            hoverAppeared.length > 0 ||
            containerChanged ||
            muts.total > 0 ||
            preState.url !== postState.url ||
            netTriggered.length > 0 ||
            navBlocked.length > 0 ||
            popupsBlocked.length > 0,
          );

          let screenshotFile: string | undefined;
          if (shotsOut && stateChanged) {
            const sname = `interaction-${String(target.id).padStart(3, '0')}.png`;
            const sAbs = path.join(shotsOut.abs, sname);
            const buf = await page.screenshot({ type: 'png' }).catch(() => null);
            if (buf) {
              fs.writeFileSync(sAbs, buf);
              screenshotFile = `${shotsOut.relNorm}/${sname}`;
            }
          }

          interactions.push({
            id: target.id,
            selector: target.selector,
            tag: target.tag,
            role: target.role,
            text: target.text,
            ...(target.tablistKey ? { tablistKey: target.tablistKey } : {}),
            ...(selectOptions ? { selectOptions } : {}),
            stateChanged,
            ...(screenshotFile ? { screenshotFile } : {}),
            ...(hoverAppeared.length ? { hoverAppeared } : {}),
            ...(Object.keys(attrDeltas).length ? { attrDeltas } : {}),
            ...(appearedOverlays.length ? { appearedOverlays } : {}),
            ...(disappearedOverlays.length ? { disappearedOverlays } : {}),
            ...(postState.controlledPanel ? { controlledPanel: postState.controlledPanel } : {}),
            ...(containerChanged ? { containerAfter: postState.containerSummary } : {}),
            domMutations: { total: muts.total, added: muts.added, removed: muts.removed, attrs: muts.attrs },
            ...(preState.url !== postState.url ? { urlChanged: { from: preState.url, to: postState.url } } : {}),
            ...(navBlocked.length ? { blockedNavigations: navBlocked } : {}),
            ...(popupsBlocked.length ? { blockedPopups: popupsBlocked } : {}),
            ...(netTriggered.length ? { networkTriggered: netTriggered } : {}),
            ...(diagTriggered.length ? { diagnostics: diagTriggered } : {}),
          });

          // Reset open modal/menu/popover so subsequent controls are never occluded
          if (resetStateAfterEach) {
            const openedOverlay = appearedOverlays.some((o) => o.role === 'dialog' || o.role === 'menu' || o.role === 'listbox') || attrDeltas['aria-expanded']?.to === 'true';
            if (openedOverlay) {
              await page.keyboard.press('Escape').catch(() => undefined);
              await page.waitForTimeout(80).catch(() => undefined);
              const afterEsc = await snapshotUiState(target.id, target.ariaControls).catch(() => null);
              if (afterEsc && afterEsc.attrs['aria-expanded'] === 'true') {
                await page.locator(recSel).first().click({ timeout: 2_000 }).catch(() => undefined);
              }
            }
            // Restore SPA hash/URL if navigation was only client-side and baseUrl matches origin
            if (!allowNavigation && postState.url !== baseUrl && baseUrlObj) {
              try {
                const curObj = new URL(postState.url);
                if (curObj.origin === baseUrlObj.origin) {
                  await page.evaluate(`history.replaceState(null, '', ${JSON.stringify(baseUrlObj.pathname + baseUrlObj.search + baseUrlObj.hash)})`).catch(() => undefined);
                }
              } catch {}
            }
            // If this was the last tab in a tablist group, restore the original active tab
            if (target.tablistKey && tabGroupLastIdx.get(target.tablistKey) === i) {
              const origTabId = initialTabByGroup.get(target.tablistKey);
              if (origTabId && origTabId !== target.id) {
                await page.locator(`[data-moriko-rec2-id="${origTabId}"]`).first().click({ timeout: 2_000 }).catch(() => undefined);
              }
            }
          }
        } catch (probeErr) {
          interactions.push({
            id: target.id,
            selector: target.selector,
            tag: target.tag,
            role: target.role,
            text: target.text,
            stateChanged: false,
            error: probeErr instanceof Error ? probeErr.message : String(probeErr),
          });
        }
      }
    } finally {
      if (!allowNavigation) {
        if (typeof page.unroute === 'function') {
          await page.unroute('**/*', routeHandler).catch(() => undefined);
        } else if (typeof page.unrouteAll === 'function') {
          await page.unrouteAll({ behavior: 'ignoreErrors' }).catch(() => undefined);
        }
        if (typeof pageContext.off === 'function') {
          pageContext.off('page', popupHandler);
        } else if (typeof pageContext.removeListener === 'function') {
          pageContext.removeListener('page', popupHandler);
        }
        await page.evaluate(
          `(() => {
            if (window.__MORIKO_REC2_ORIG_OPEN__) { window.open = window.__MORIKO_REC2_ORIG_OPEN__; delete window.__MORIKO_REC2_ORIG_OPEN__; }
            delete window.__MORIKO_REC2_POPUPS__;
          })()`,
        ).catch(() => undefined);
      }
      await page.evaluate(
        `(() => {
          if (window.__MORIKO_REC2_OBS__) { try { window.__MORIKO_REC2_OBS__.disconnect(); } catch {} delete window.__MORIKO_REC2_OBS__; }
          delete window.__MORIKO_REC2_BUF__;
          for (const el of document.querySelectorAll('[data-moriko-rec2-id]')) el.removeAttribute('data-moriko-rec2-id');
        })()`,
      ).catch(() => undefined);
      browserManager.setDialogPolicy(prevDialogPolicy, sid);
      if (restoreScroll) {
        await settleScrollAt(page, initialScrollY, 40).catch(() => undefined);
      }
    }

    if (abortedEarly && browserManager.isTakeover(sid)) return takeoverRefusal(sid);

    const changedList = interactions.filter((it) => it.stateChanged === true);
    const report = {
      recorder: 'record_two_interactions',
      recordedAt: new Date().toISOString(),
      url: baseUrl,
      tabId,
      scopeSelector,
      allowNavigation,
      discoveredCount: discoveredTargets.length,
      testedCount: interactions.length,
      skippedCount: skipped.length,
      stateChangedCount: changedList.length,
      abortedEarly,
      blockedNavigationsTotal: attemptedNavigations.length,
      blockedPopupsTotal: attemptedPopups.length,
      interactions,
      skipped,
    };

    fs.mkdirSync(path.dirname(outAbs), { recursive: true });
    fs.writeFileSync(outAbs, JSON.stringify(report, null, 2), 'utf8');
    const fileSize = fs.statSync(outAbs).size;
    browserManager.logAction('record_interactions', `${interactions.length} probed (${changedList.length} changed) -> ${outRel}`, sid);

    const changedLines = changedList.slice(0, 20).map((it) => {
      const overlays = Array.isArray(it.appearedOverlays) ? ` appeared=${it.appearedOverlays.length}` : '';
      const hover = Array.isArray(it.hoverAppeared) ? ` hover=${it.hoverAppeared.length}` : '';
      const attrs = it.attrDeltas && typeof it.attrDeltas === 'object' ? ` attrs=[${Object.keys(it.attrDeltas as Record<string, unknown>).join(',')}]` : '';
      const panel = it.controlledPanel ? ' panel=captured' : '';
      return `  - #${String(it.id)} [${String(it.role)}] "${String(it.text || '').slice(0, 60)}" (${String(it.selector)})${hover}${overlays}${attrs}${panel}`;
    });
    return {
      ok: true,
      isError: false,
      diff: `A\t${outRel}`,
      text:
        `Recorded UI interactions (${interactions.length}/${discoveredTargets.length} probed, ${changedList.length} changed state, ${skipped.length} skipped) → **${outRel}** (${fileSize} bytes).` +
        (attemptedNavigations.length || attemptedPopups.length
          ? ` Guard blocked ${attemptedNavigations.length} navigation(s) & ${attemptedPopups.length} popup(s).`
          : '') +
        (changedLines.length ? `\nInteractive controls that changed UI state:\n${changedLines.join('\n')}` : '\nNo probed controls produced observable DOM/state changes.'),
    };
  } catch (error) {
    if (tracker.signal.aborted && browserManager.isTakeover(sid)) return takeoverRefusal(sid);
    return {
      ok: false,
      isError: true,
      text: `browser_record_interactions failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  } finally {
    tracker.dispose();
  }
}
