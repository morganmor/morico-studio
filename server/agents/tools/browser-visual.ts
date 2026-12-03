import type { Page } from 'playwright-core';
import type { AgentToolContext, HarnessToolResult, ToolImage } from './shared.js';
import { bool, num, str } from './shared.js';
import { browserManager } from '../browser/manager.js';
import { resolveBrowserTabPage } from './browser-cdp.js';

export async function settleScrollAt(page: Page, y: number, settleMs = 150): Promise<number> {
  const waitMs = Math.max(0, Math.round(settleMs));
  const actual = (await page.evaluate(
    `(async () => {
      const nextFrame = (fallbackMs) => new Promise((resolve) => {
        let done = false;
        const finish = () => { if (!done) { done = true; resolve(); } };
        const timer = setTimeout(finish, fallbackMs);
        requestAnimationFrame(() => { clearTimeout(timer); finish(); });
      });
      const root = document.documentElement;
      const prevBehavior = root ? root.style.getPropertyValue('scroll-behavior') : '';
      const prevPriority = root ? root.style.getPropertyPriority('scroll-behavior') : '';
      try {
        if (root) root.style.setProperty('scroll-behavior', 'auto', 'important');
        window.scrollTo({ top: ${Number(y)}, behavior: 'instant' });
        await nextFrame(60);
        if (${waitMs} > 0) {
          await new Promise((r) => setTimeout(r, ${waitMs}));
          await nextFrame(60);
        }
        return Math.round(window.scrollY);
      } finally {
        if (root) {
          if (prevBehavior) root.style.setProperty('scroll-behavior', prevBehavior, prevPriority);
          else root.style.removeProperty('scroll-behavior');
        }
      }
    })()`,
  )) as number;
  return Number.isFinite(actual) ? actual : Math.round(y);
}

export interface VisualDiffCompositeResult {
  resized: { baseline: { w: number; h: number }; current: { w: number; h: number } } | null;
  diffPixels: number;
  totalPixels: number;
  structuralSimilarityPct: number;
  divergingRegions: string[];
  outputWidth: number;
  outputHeight: number;
  scaleMode: 'full' | 'downscale';
  layout: 'side-by-side' | 'overlay' | 'both';
  pngDataUrl: string | null;
}

export async function renderVisualDiffComposite(params: {
  hostPage: Page;
  baselinePng: Buffer;
  currentPng: Buffer;
  leftLabel: string;
  rightLabel: string;
  layout: 'side-by-side' | 'overlay' | 'both';
  scaleMode: 'full' | 'downscale';
  maxRegions?: number;
}): Promise<VisualDiffCompositeResult> {
  const { hostPage, baselinePng, currentPng, leftLabel, rightLabel, layout, scaleMode, maxRegions } = params;
  const raw = (await hostPage.evaluate(
    `(async (aUrl, bUrl, cfg) => {
      const load = (src) => new Promise((res, rej) => {
        const i = new Image();
        i.onload = () => res(i);
        i.onerror = () => rej(new Error('image decode failed'));
        i.src = src;
      });
      const A = await load(aUrl);
      const B = await load(bUrl);
      const sameSize = A.naturalWidth === B.naturalWidth && A.naturalHeight === B.naturalHeight;
      const resized = sameSize
        ? null
        : { baseline: { w: A.naturalWidth, h: A.naturalHeight }, current: { w: B.naturalWidth, h: B.naturalHeight } };

      const cmpW = Math.min(A.naturalWidth, B.naturalWidth);
      const cmpH = Math.min(A.naturalHeight, B.naturalHeight);
      const workA = document.createElement('canvas');
      workA.width = cmpW; workA.height = cmpH;
      const gA = workA.getContext('2d');
      gA.drawImage(A, 0, 0, cmpW, cmpH);
      const da = gA.getImageData(0, 0, cmpW, cmpH).data;

      const workB = document.createElement('canvas');
      workB.width = cmpW; workB.height = cmpH;
      const gB = workB.getContext('2d');
      gB.drawImage(B, 0, 0, cmpW, cmpH);
      const db = gB.getImageData(0, 0, cmpW, cmpH).data;

      const overlayCanvas = document.createElement('canvas');
      overlayCanvas.width = cmpW; overlayCanvas.height = cmpH;
      const gOv = overlayCanvas.getContext('2d');
      const out = gOv.createImageData(cmpW, cmpH);
      let diffPixels = 0;
      for (let i = 0; i < da.length; i += 4) {
        const d = Math.abs(da[i] - db[i]) + Math.abs(da[i + 1] - db[i + 1]) + Math.abs(da[i + 2] - db[i + 2]);
        if (d > 30) {
          diffPixels += 1;
          out.data[i] = 255; out.data[i + 1] = 40; out.data[i + 2] = 40; out.data[i + 3] = 255;
        } else {
          out.data[i] = da[i] >> 1; out.data[i + 1] = da[i + 1] >> 1; out.data[i + 2] = da[i + 2] >> 1; out.data[i + 3] = 255;
        }
      }
      gOv.putImageData(out, 0, 0);

      const COLS = 6, ROWS = 4;
      const cellW = Math.max(1, Math.floor(cmpW / COLS));
      const cellH = Math.max(1, Math.floor(cmpH / ROWS));
      const rowNames = ['top', 'upper-mid', 'lower-mid', 'bottom'];
      const colNames = ['far-left', 'left', 'center-left', 'center-right', 'right', 'far-right'];
      let lumSimilaritySum = 0;
      const regionDiffs = [];
      for (let r = 0; r < ROWS; r += 1) {
        for (let c = 0; c < COLS; c += 1) {
          let sumA = 0, sumB = 0, cnt = 0;
          const y0 = r * cellH, y1 = Math.min(cmpH, y0 + cellH);
          const x0 = c * cellW, x1 = Math.min(cmpW, x0 + cellW);
          for (let y = y0; y < y1; y += 2) {
            for (let x = x0; x < x1; x += 2) {
              const idx = (y * cmpW + x) * 4;
              sumA += 0.299 * da[idx] + 0.587 * da[idx + 1] + 0.114 * da[idx + 2];
              sumB += 0.299 * db[idx] + 0.587 * db[idx + 1] + 0.114 * db[idx + 2];
              cnt += 1;
            }
          }
          const avgA = cnt ? sumA / cnt : 0;
          const avgB = cnt ? sumB / cnt : 0;
          const delta = Math.abs(avgA - avgB) / 255;
          lumSimilaritySum += (1 - delta);
          if (delta > 0.08) regionDiffs.push({ name: rowNames[r] + '-' + colNames[c], delta });
        }
      }
      const structuralSimilarityPct = Math.round((lumSimilaritySum / (COLS * ROWS)) * 1000) / 10;
      regionDiffs.sort((x, y) => y.delta - x.delta);
      const divergingRegions = (cfg.maxRegions === 0 ? regionDiffs : regionDiffs.slice(0, cfg.maxRegions || 5)).map((r) => r.name + ' (' + Math.round(r.delta * 100) + '% lum drift)');

      const isDown = cfg.scaleMode === 'downscale';
      const scaleFactor = (w) => (isDown && w > 640 ? 640 / w : 1);
      const bannerH = 28;
      const gap = 6;

      const drawLabel = (ctx, text, x, y, w) => {
        ctx.fillStyle = '#111827';
        ctx.fillRect(x, y, w, bannerH);
        ctx.fillStyle = '#f8fafc';
        ctx.font = 'bold 13px monospace';
        ctx.textBaseline = 'middle';
        ctx.fillText(text, x + 10, y + bannerH / 2, w - 20);
      };

      const outCanvas = document.createElement('canvas');
      if (cfg.layout === 'overlay') {
        const s = scaleFactor(cmpW);
        const w = Math.max(1, Math.round(cmpW * s));
        const h = Math.max(1, Math.round(cmpH * s));
        outCanvas.width = w;
        outCanvas.height = h;
        const g = outCanvas.getContext('2d');
        g.drawImage(overlayCanvas, 0, 0, w, h);
      } else {
        const sA = scaleFactor(A.naturalWidth);
        const sB = scaleFactor(B.naturalWidth);
        const wA = Math.max(1, Math.round(A.naturalWidth * sA));
        const hA = Math.max(1, Math.round(A.naturalHeight * sA));
        const wB = Math.max(1, Math.round(B.naturalWidth * sB));
        const hB = Math.max(1, Math.round(B.naturalHeight * sB));
        const topH = Math.max(hA, hB) + bannerH;
        const totalW = wA + gap + wB;
        let totalH = topH;
        let ovW = 0, ovH = 0;
        if (cfg.layout === 'both') {
          const ovScale = Math.min(1, totalW / cmpW);
          ovW = Math.max(1, Math.round(cmpW * ovScale));
          ovH = Math.max(1, Math.round(cmpH * ovScale));
          totalH = topH + gap + bannerH + ovH;
        }
        outCanvas.width = totalW;
        outCanvas.height = totalH;
        const g = outCanvas.getContext('2d');
        g.fillStyle = '#090d16';
        g.fillRect(0, 0, totalW, totalH);
        drawLabel(g, cfg.leftLabel, 0, 0, wA);
        g.drawImage(A, 0, bannerH, wA, hA);
        drawLabel(g, cfg.rightLabel, wA + gap, 0, wB);
        g.drawImage(B, wA + gap, bannerH, wB, hB);
        if (cfg.layout === 'both') {
          const yOff = topH + gap;
          drawLabel(g, 'PIXEL DIFF OVERLAY (red = changed, dimmed = unchanged)', 0, yOff, totalW);
          g.drawImage(overlayCanvas, Math.round((totalW - ovW) / 2), yOff + bannerH, ovW, ovH);
        }
      }

      return {
        resized,
        diffPixels,
        totalPixels: cmpW * cmpH,
        structuralSimilarityPct,
        divergingRegions,
        outputWidth: outCanvas.width,
        outputHeight: outCanvas.height,
        scaleMode: cfg.scaleMode,
        layout: cfg.layout,
        pngDataUrl: outCanvas.toDataURL('image/png'),
      };
    })('data:image/png;base64,${baselinePng.toString('base64')}', 'data:image/png;base64,${currentPng.toString('base64')}', ${JSON.stringify({ leftLabel, rightLabel, layout, scaleMode, maxRegions: maxRegions !== undefined ? Math.max(0, Math.round(maxRegions)) : 5 })})`,
  )) as VisualDiffCompositeResult;
  return raw;
}

export async function browserScrollSequenceTool(
  args: Record<string, unknown>,
  ctx: AgentToolContext,
): Promise<HarnessToolResult> {
  const sid = ctx.sessionId;
  try {
    const page = await resolveBrowserTabPage(args, sid);
    await page.bringToFront?.().catch(() => undefined);
    const steps = Math.max(1, Math.round(num(args, 'steps') ?? 6));
    const settleMs = Math.max(0, Math.round(num(args, 'settleMs') ?? 180));
    const tileWidthArg = num(args, 'tileWidth');
    const customTileWidth = tileWidthArg !== undefined && tileWidthArg > 0 ? Math.round(tileWidthArg) : 520;
    const selector = str(args, 'selector').trim() || null;
    const restoreScroll = args.restoreScroll !== false;
    const rawScale = str(args, 'scale').trim().toLowerCase();
    const scaleMode: 'full' | 'downscale' =
      rawScale === 'downscale' || bool(args, 'downscale')
        ? 'downscale'
        : rawScale === 'full' || bool(args, 'full')
          ? 'full'
          : 'downscale';

    const metrics = (await page.evaluate(
      `(() => {
        const vh = window.innerHeight;
        if (!(vh > 0)) {
          throw new Error('Page reported non-positive window.innerHeight (' + String(vh) + ').');
        }
        return {
          initialY: Math.round(window.scrollY),
          vh,
          maxY: Math.max(0, (document.documentElement.scrollHeight || 0) - vh),
        };
      })()`,
    )) as { initialY: number; vh: number; maxY: number };

    const startY = Math.max(0, Math.round(num(args, 'startY') ?? 0));
    const defaultEndY = Math.min(metrics.maxY, startY + metrics.vh * 2);
    const endY = Math.max(startY, Math.min(metrics.maxY || startY + metrics.vh * 2, Math.round(num(args, 'endY') ?? defaultEndY)));

    const stops: number[] = [];
    for (let i = 0; i < steps; i += 1) {
      const ratio = steps === 1 ? 0 : i / (steps - 1);
      stops.push(Math.round(startY + (endY - startY) * ratio));
    }

    const frames: Array<{
      index: number;
      targetY: number;
      actualY: number;
      b64: string;
      rootVars: Record<string, string>;
      activeAnimations: number;
      targetState: Record<string, unknown> | null;
    }> = [];

    for (let i = 0; i < stops.length; i += 1) {
      const targetY = stops[i];
      const actualY = await settleScrollAt(page, targetY, settleMs);
      const snap = (await page.evaluate(
        `((sel) => {
          const rootVars = {};
          const rs = document.documentElement.style;
          for (let k = 0; k < rs.length; k += 1) {
            const name = rs[k];
            if (name.startsWith('--')) rootVars[name] = rs.getPropertyValue(name).trim();
          }
          let activeAnimations = 0;
          try {
            activeAnimations = document.getAnimations().filter((a) => a.playState === 'running').length;
          } catch {}
          let targetState = null;
          if (sel) {
            const el = document.querySelector(sel);
            if (el) {
              const cs = getComputedStyle(el);
              const r = el.getBoundingClientRect();
              targetState = {
                top: Math.round(r.top),
                left: Math.round(r.left),
                w: Math.round(r.width),
                h: Math.round(r.height),
                opacity: cs.opacity,
                transform: cs.transform,
                position: cs.position,
                visibility: cs.visibility,
              };
            }
          }
          return { rootVars, activeAnimations, targetState };
        })(${JSON.stringify(selector)})`,
      )) as { rootVars: Record<string, string>; activeAnimations: number; targetState: Record<string, unknown> | null };
      const png = await page.screenshot({ type: 'png' });
      frames.push({
        index: i + 1,
        targetY,
        actualY,
        b64: png.toString('base64'),
        rootVars: snap.rootVars,
        activeAnimations: snap.activeAnimations,
        targetState: snap.targetState,
      });
    }

    if (restoreScroll) {
      await settleScrollAt(page, metrics.initialY, 40).catch(() => undefined);
    }

    const filmstrip = (await page.evaluate(
      `(async (items, mode, customTileW) => {
        const load = (b64) => new Promise((res, rej) => {
          const img = new Image();
          img.onload = () => res(img);
          img.onerror = () => rej(new Error('frame decode failed'));
          img.src = 'data:image/png;base64,' + b64;
        });
        const imgs = await Promise.all(items.map((f) => load(f.b64)));
        const cols = items.length <= 1 ? 1 : items.length <= 4 ? 2 : items.length <= 9 ? 3 : 4;
        const rows = Math.ceil(items.length / cols);
        const srcW = imgs[0]?.naturalWidth;
        const srcH = imgs[0]?.naturalHeight;
        if (!(srcW > 0) || !(srcH > 0)) {
          throw new Error('Captured scroll frame has invalid dimensions: ' + String(srcW) + 'x' + String(srcH));
        }
        const tileW = mode === 'full' ? srcW : Math.min(srcW, customTileW);
        const tileH = Math.max(1, Math.round(srcH * (tileW / srcW)));
        const pad = 6;
        const canvas = document.createElement('canvas');
        canvas.width = cols * tileW + (cols + 1) * pad;
        canvas.height = rows * tileH + (rows + 1) * pad;
        const g = canvas.getContext('2d');
        g.fillStyle = '#090d16';
        g.fillRect(0, 0, canvas.width, canvas.height);
        for (let i = 0; i < imgs.length; i += 1) {
          const col = i % cols;
          const row = Math.floor(i / cols);
          const x = pad + col * (tileW + pad);
          const y = pad + row * (tileH + pad);
          g.drawImage(imgs[i], x, y, tileW, tileH);
          const badge = '#' + items[i].index + ' y=' + items[i].actualY + 'px';
          g.font = 'bold 13px monospace';
          const bw = Math.ceil(g.measureText(badge).width) + 14;
          g.fillStyle = 'rgba(9, 13, 22, 0.86)';
          g.fillRect(x + 6, y + 6, bw, 22);
          g.strokeStyle = 'rgba(148, 163, 184, 0.5)';
          g.strokeRect(x + 6, y + 6, bw, 22);
          g.fillStyle = '#f8fafc';
          g.textBaseline = 'middle';
          g.fillText(badge, x + 13, y + 17);
        }
        return { width: canvas.width, height: canvas.height, dataUrl: canvas.toDataURL('image/png') };
      })(${JSON.stringify(frames.map((f) => ({ index: f.index, actualY: f.actualY, b64: f.b64 })))}, ${JSON.stringify(scaleMode)}, ${customTileWidth})`,
    )) as { width: number; height: number; dataUrl: string };

    browserManager.logAction('scroll_sequence', `${steps} frames y=${startY}..${endY} (${filmstrip.width}x${filmstrip.height})`, sid);

    const telemetryLines = frames.map((f) => {
      const vars = Object.entries(f.rootVars).map(([k, v]) => `${k}=${v}`).join(', ');
      const target = f.targetState ? ` | target=${JSON.stringify(f.targetState)}` : '';
      return `  #${f.index} y=${f.actualY}px (target ${f.targetY}px) | runningAnims=${f.activeAnimations}${vars ? ` | rootVars={${vars}}` : ''}${target}`;
    });
    const images: ToolImage[] = [{ mime: 'image/png', dataUrl: filmstrip.dataUrl }];
    return {
      ok: true,
      isError: false,
      text: `Captured ${steps}-frame scroll filmstrip (${filmstrip.width}×${filmstrip.height}, scale=${scaleMode}) on ${page.url()} from y=${startY}px to y=${endY}px:${restoreScroll ? ` (restored scrollY=${metrics.initialY}px)` : ''}\n${telemetryLines.join('\n')}`,
      images,
    };
  } catch (error) {
    return {
      ok: false,
      isError: true,
      text: `browser_scroll_sequence failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}
