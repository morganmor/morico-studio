import type { Accent, CustomAccentColor, PresetAccent } from '../types';

export const PRESET_ACCENTS: readonly PresetAccent[] = [
  'ember',
  'sakura',
  'matcha',
  'ocean',
  'violet',
  'amber',
  'crimson',
] as const;

export const DEFAULT_CUSTOM_ACCENT: CustomAccentColor = {
  r: 56,
  g: 189,
  b: 248,
  source: 'rgb',
};

export interface RgbColor {
  r: number;
  g: number;
  b: number;
}

export interface HsvColor {
  h: number;
  s: number;
  v: number;
}

export interface WallpaperCanvasSample {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

export interface ExtractedWallpaperSwatch extends RgbColor {
  hex: string;
  x: number;
  y: number;
}

export function isPresetAccent(value: unknown): value is PresetAccent {
  return typeof value === 'string' && (PRESET_ACCENTS as readonly string[]).includes(value);
}

export function isAccent(value: unknown): value is Accent {
  return value === 'custom' || isPresetAccent(value);
}

export function clampByte(value: unknown, fallback = 0): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.min(255, Math.round(value)));
}

export function normalizeCustomAccent(
  raw: unknown,
  fallback: CustomAccentColor = DEFAULT_CUSTOM_ACCENT,
): CustomAccentColor {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...fallback };
  }
  const rec = raw as Partial<CustomAccentColor>;
  return {
    r: clampByte(rec.r, fallback.r),
    g: clampByte(rec.g, fallback.g),
    b: clampByte(rec.b, fallback.b),
    source: rec.source === 'wallpaper' ? 'wallpaper' : 'rgb',
  };
}

export function rgbToCssChannels(color: RgbColor): string {
  return `${clampByte(color.r)} ${clampByte(color.g)} ${clampByte(color.b)}`;
}

export function rgbToHex(r: number, g: number, b: number): string {
  const hex = (n: number) => clampByte(n).toString(16).padStart(2, '0');
  return `#${hex(r)}${hex(g)}${hex(b)}`.toUpperCase();
}

export function hexToRgb(raw: string): RgbColor | null {
  const cleaned = raw.trim().replace(/^#/, '');
  if (/^[0-9a-fA-F]{3}$/.test(cleaned)) {
    return {
      r: parseInt(cleaned[0] + cleaned[0], 16),
      g: parseInt(cleaned[1] + cleaned[1], 16),
      b: parseInt(cleaned[2] + cleaned[2], 16),
    };
  }
  if (/^[0-9a-fA-F]{6}$/.test(cleaned)) {
    return {
      r: parseInt(cleaned.slice(0, 2), 16),
      g: parseInt(cleaned.slice(2, 4), 16),
      b: parseInt(cleaned.slice(4, 6), 16),
    };
  }
  return null;
}

function srgbToLinear(channel: number): number {
  const c = clampByte(channel) / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

export function relativeLuminance(r: number, g: number, b: number): number {
  return 0.2126 * srgbToLinear(r) + 0.7152 * srgbToLinear(g) + 0.0722 * srgbToLinear(b);
}

/** Picks dark or white ink channels (`"R G B"`) with WCAG contrast over the accent fill. */
export function computeAccentInk(r: number, g: number, b: number): string {
  return relativeLuminance(r, g, b) > 0.36 ? '20 16 14' : '255 255 255';
}

export function rgbToHsv(r: number, g: number, b: number): HsvColor {
  const rn = clampByte(r) / 255;
  const gn = clampByte(g) / 255;
  const bn = clampByte(b) / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const delta = max - min;
  let h = 0;
  if (delta > 0) {
    if (max === rn) h = 60 * (((gn - bn) / delta) % 6);
    else if (max === gn) h = 60 * ((bn - rn) / delta + 2);
    else h = 60 * ((rn - gn) / delta + 4);
    if (h < 0) h += 360;
  }
  const s = max === 0 ? 0 : delta / max;
  return { h, s, v: max };
}

export function hsvToRgb(h: number, s: number, v: number): RgbColor {
  const hue = ((h % 360) + 360) % 360;
  const sat = Math.max(0, Math.min(1, s));
  const val = Math.max(0, Math.min(1, v));
  const c = val * sat;
  const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
  const m = val - c;
  let rn = 0;
  let gn = 0;
  let bn = 0;
  if (hue < 60) [rn, gn, bn] = [c, x, 0];
  else if (hue < 120) [rn, gn, bn] = [x, c, 0];
  else if (hue < 180) [rn, gn, bn] = [0, c, x];
  else if (hue < 240) [rn, gn, bn] = [0, x, c];
  else if (hue < 300) [rn, gn, bn] = [x, 0, c];
  else [rn, gn, bn] = [c, 0, x];
  return {
    r: Math.round((rn + m) * 255),
    g: Math.round((gn + m) * 255),
    b: Math.round((bn + m) * 255),
  };
}

function rgbToHsl(r: number, g: number, b: number): { h: number; s: number; l: number } {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  const delta = max - min;
  if (delta === 0) return { h: 0, s: 0, l };
  const s = l > 0.5 ? delta / (2 - max - min) : delta / (max + min);
  let h = 0;
  if (max === rn) h = 60 * (((gn - bn) / delta) % 6);
  else if (max === gn) h = 60 * ((bn - rn) / delta + 2);
  else h = 60 * ((rn - gn) / delta + 4);
  if (h < 0) h += 360;
  return { h, s, l };
}

/** Perceptual weighted RGB distance (redmean). */
function colorDistance(a: RgbColor, b: RgbColor): number {
  const rMean = (a.r + b.r) / 2;
  const dr = a.r - b.r;
  const dg = a.g - b.g;
  const db = a.b - b.b;
  return Math.sqrt(
    (2 + rMean / 256) * dr * dr + 4 * dg * dg + (2 + (255 - rMean) / 256) * db * db,
  );
}

/** Decodes an image URL onto an offscreen canvas so pixels can be extracted and sampled. */
export async function loadWallpaperCanvasSample(
  imageUrl: string,
  maxEdge = 360,
): Promise<WallpaperCanvasSample> {
  const img = new Image();
  img.crossOrigin = 'anonymous';
  img.decoding = 'async';
  await new Promise<void>((resolve, reject) => {
    img.onload = () => resolve();
    img.onerror = () => reject(new Error('Failed to load background image for color sampling.'));
    img.src = imageUrl;
  });
  const natW = img.naturalWidth || img.width;
  const natH = img.naturalHeight || img.height;
  if (natW <= 0 || natH <= 0) {
    throw new Error('Background image has invalid dimensions.');
  }
  const scale = Math.min(1, maxEdge / Math.max(natW, natH));
  const width = Math.max(1, Math.round(natW * scale));
  const height = Math.max(1, Math.round(natH * scale));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('Canvas 2D context unavailable.');
  ctx.drawImage(img, 0, 0, width, height);
  const imgData = ctx.getImageData(0, 0, width, height);
  return { width, height, data: imgData.data };
}

/**
 * Extracts a visually diverse set of accent-friendly colors from the background image.
 * Favors vibrant, mid-luminance hues while falling back gracefully on muted/monochrome art.
 */
export function extractWallpaperPalette(
  sample: WallpaperCanvasSample,
  count = 8,
): ExtractedWallpaperSwatch[] {
  const { width, height, data } = sample;
  const totalPixels = width * height;
  if (totalPixels === 0) return [];

  const stride = Math.max(1, Math.floor(Math.sqrt(totalPixels / 4500)));
  const buckets = new Map<
    number,
    { rSum: number; gSum: number; bSum: number; count: number; xSum: number; ySum: number }
  >();

  for (let y = 0; y < height; y += stride) {
    for (let x = 0; x < width; x += stride) {
      const idx = (y * width + x) * 4;
      if (data[idx + 3] < 180) continue;
      const r = data[idx];
      const g = data[idx + 1];
      const b = data[idx + 2];
      // 5-bit per channel quantization key (32x32x32)
      const key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
      const existing = buckets.get(key);
      if (existing) {
        existing.rSum += r;
        existing.gSum += g;
        existing.bSum += b;
        existing.count += 1;
        existing.xSum += x / Math.max(1, width - 1);
        existing.ySum += y / Math.max(1, height - 1);
      } else {
        buckets.set(key, {
          rSum: r,
          gSum: g,
          bSum: b,
          count: 1,
          xSum: x / Math.max(1, width - 1),
          ySum: y / Math.max(1, height - 1),
        });
      }
    }
  }

  interface ScoredCandidate extends ExtractedWallpaperSwatch {
    score: number;
    sat: number;
    light: number;
  }

  const vibrantPool: ScoredCandidate[] = [];
  const fallbackPool: ScoredCandidate[] = [];

  for (const bucket of buckets.values()) {
    const r = Math.round(bucket.rSum / bucket.count);
    const g = Math.round(bucket.gSum / bucket.count);
    const b = Math.round(bucket.bSum / bucket.count);
    const { s, l } = rgbToHsl(r, g, b);
    const x = bucket.xSum / bucket.count;
    const y = bucket.ySum / bucket.count;
    const lightnessWeight = Math.max(0.12, 1 - Math.abs(l - 0.54) * 1.75);
    const baseScore = Math.sqrt(bucket.count) * (0.28 + s ** 1.35 * 1.8) * lightnessWeight;
    const candidate: ScoredCandidate = {
      r,
      g,
      b,
      hex: rgbToHex(r, g, b),
      x,
      y,
      score: baseScore,
      sat: s,
      light: l,
    };
    if (l >= 0.14 && l <= 0.88 && s >= 0.16) {
      vibrantPool.push(candidate);
    } else if (l >= 0.1 && l <= 0.92) {
      fallbackPool.push(candidate);
    }
  }

  vibrantPool.sort((a, b) => b.score - a.score);
  fallbackPool.sort((a, b) => b.score - a.score);

  const picked: ScoredCandidate[] = [];
  const pickFrom = (pool: ScoredCandidate[], minDist: number) => {
    for (const candidate of pool) {
      if (picked.length >= count) break;
      if (picked.every((existing) => colorDistance(existing, candidate) >= minDist)) {
        picked.push(candidate);
      }
    }
  };

  pickFrom(vibrantPool, 62);
  pickFrom(vibrantPool, 42);
  pickFrom(fallbackPool, 52);
  pickFrom(vibrantPool, 24);
  pickFrom(fallbackPool, 24);

  return picked.map(({ r, g, b, hex, x, y }) => ({ r, g, b, hex, x, y }));
}

/**
 * Samples a color from an `object-fit: cover` viewport at normalized pointer coordinates
 * (`normX`, `normY` in `[0, 1]`), honoring `object-position: focalX% focalY%` and averaging
 * a weighted 3×3 neighborhood to suppress compression speckle.
 */
export function sampleWallpaperColorAt(
  sample: WallpaperCanvasSample,
  normX: number,
  normY: number,
  containerAspect: number,
  focalX: number,
  focalY: number,
): RgbColor {
  const { width, height, data } = sample;
  const nx = Math.max(0, Math.min(1, normX));
  const ny = Math.max(0, Math.min(1, normY));
  const imgAspect = width / Math.max(1, height);
  const safeBoxAspect = Number.isFinite(containerAspect) && containerAspect > 0 ? containerAspect : imgAspect;

  let ix = nx;
  let iy = ny;
  if (imgAspect > safeBoxAspect) {
    const visibleW = safeBoxAspect / imgAspect;
    const startX = (1 - visibleW) * (Math.max(0, Math.min(100, focalX)) / 100);
    ix = startX + nx * visibleW;
  } else if (imgAspect < safeBoxAspect) {
    const visibleH = imgAspect / safeBoxAspect;
    const startY = (1 - visibleH) * (Math.max(0, Math.min(100, focalY)) / 100);
    iy = startY + ny * visibleH;
  }

  const cx = Math.max(0, Math.min(width - 1, Math.round(ix * (width - 1))));
  const cy = Math.max(0, Math.min(height - 1, Math.round(iy * (height - 1))));

  let rTotal = 0;
  let gTotal = 0;
  let bTotal = 0;
  let weightTotal = 0;

  for (let dy = -1; dy <= 1; dy += 1) {
    const py = cy + dy;
    if (py < 0 || py >= height) continue;
    for (let dx = -1; dx <= 1; dx += 1) {
      const px = cx + dx;
      if (px < 0 || px >= width) continue;
      const weight = dx === 0 && dy === 0 ? 4 : 1;
      const idx = (py * width + px) * 4;
      rTotal += data[idx] * weight;
      gTotal += data[idx + 1] * weight;
      bTotal += data[idx + 2] * weight;
      weightTotal += weight;
    }
  }

  if (weightTotal <= 0) return { r: 0, g: 0, b: 0 };
  return {
    r: Math.round(rTotal / weightTotal),
    g: Math.round(gTotal / weightTotal),
    b: Math.round(bTotal / weightTotal),
  };
}

/**
 * Maps normalized image coordinates `(ix, iy)` back to `object-fit: cover` container
 * coordinates; returns `null` when that pixel lies outside the visible cropped window.
 */
export function imageCoordToCoverCoord(
  sample: WallpaperCanvasSample,
  ix: number,
  iy: number,
  containerAspect: number,
  focalX: number,
  focalY: number,
): { x: number; y: number } | null {
  const imgAspect = sample.width / Math.max(1, sample.height);
  const safeBoxAspect = Number.isFinite(containerAspect) && containerAspect > 0 ? containerAspect : imgAspect;
  let x = ix;
  let y = iy;
  if (imgAspect > safeBoxAspect) {
    const visibleW = safeBoxAspect / imgAspect;
    const startX = (1 - visibleW) * (Math.max(0, Math.min(100, focalX)) / 100);
    x = (ix - startX) / visibleW;
  } else if (imgAspect < safeBoxAspect) {
    const visibleH = imgAspect / safeBoxAspect;
    const startY = (1 - visibleH) * (Math.max(0, Math.min(100, focalY)) / 100);
    y = (iy - startY) / visibleH;
  }
  if (x < 0.02 || x > 0.98 || y < 0.02 || y > 0.98) return null;
  return { x, y };
}
