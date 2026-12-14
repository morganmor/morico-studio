/**
 * Pure, platform-agnostic high-acutance image processing kernels for Moriko
 * Studio's multi-variant wallpaper pipeline.
 *
 * Used by:
 * - Client Web Worker / fallback processor (OffscreenCanvas / Canvas RGBA buffers)
 * - Server metadata & validation helpers (`server/wallpaperStore.ts`)
 * - Node unit tests (`test/wallpaperStore.test.ts`)
 */

export const WALLPAPER_VARIANT_NAMES = [
  'display-sharp',
  'display-blur',
  'preview-sharp',
  'preview-blur',
] as const;

export type WallpaperVariantName = (typeof WALLPAPER_VARIANT_NAMES)[number];

export const WALLPAPER_PIPELINE_VERSION = 1;

export const DISPLAY_SHARP_MAX_W = 2560;
export const DISPLAY_SHARP_MAX_H = 1440;
export const DISPLAY_BLUR_MAX_EDGE = 512;
export const PREVIEW_SHARP_MIN_W = 960;
export const PREVIEW_SHARP_MAX_W = 1280;
export const PREVIEW_BLUR_MAX_EDGE = 320;

export const USM_DEFAULTS = {
  amount: 0.55,
  radius: 0.6,
  threshold: 2,
} as const;

export interface ImageDimensions {
  width: number;
  height: number;
}

export interface UnsharpMaskOptions {
  amount?: number;
  radius?: number;
  threshold?: number;
}

export function isWallpaperVariantName(value: unknown): value is WallpaperVariantName {
  return (
    typeof value === 'string' &&
    (WALLPAPER_VARIANT_NAMES as readonly string[]).includes(value)
  );
}

/**
 * Computes aspect-ratio-safe target dimensions for the main workspace sharp
 * wallpaper (`display-sharp`), capped to physical screen pixels (and safely
 * bounded to 2560x1440 so 4K/5K masters never allocate bloated RGBA textures
 * on iGPUs). Never upscales beyond the original source resolution.
 */
export function computeDisplaySharpDims(
  srcWidth: number,
  srcHeight: number,
  screenPhysWidth: number,
  screenPhysHeight: number,
): ImageDimensions {
  const sw = Math.max(1, Math.round(srcWidth));
  const sh = Math.max(1, Math.round(srcHeight));
  const targetW = Math.min(DISPLAY_SHARP_MAX_W, Math.max(1280, Math.round(screenPhysWidth || 1920)));
  const targetH = Math.min(DISPLAY_SHARP_MAX_H, Math.max(720, Math.round(screenPhysHeight || 1080)));

  // Match `object-fit: cover` physical coverage without upscaling.
  const coverScale = Math.max(targetW / sw, targetH / sh);
  let scale = Math.min(1, coverScale);

  // Enforce a hard pixel-area budget and max edge cap for extreme aspect ratios.
  const maxPixels = Math.min(
    DISPLAY_SHARP_MAX_W * DISPLAY_SHARP_MAX_H,
    Math.max(targetW * targetH * 1.35, 1920 * 1080),
  );
  const scaledPixels = sw * scale * (sh * scale);
  if (scaledPixels > maxPixels) {
    scale *= Math.sqrt(maxPixels / scaledPixels);
  }

  const longest = Math.max(sw * scale, sh * scale);
  if (longest > DISPLAY_SHARP_MAX_W) {
    scale *= DISPLAY_SHARP_MAX_W / longest;
  }

  return {
    width: Math.max(1, Math.min(sw, Math.round(sw * scale))),
    height: Math.max(1, Math.min(sh, Math.round(sh * scale))),
  };
}

/**
 * Computes aspect-ratio-safe target dimensions for the Settings preview card
 * (`preview-sharp`), sized tightly to its physical rendered size (~960–1280px).
 */
export function computePreviewSharpDims(
  srcWidth: number,
  srcHeight: number,
  dpr = 1,
): ImageDimensions {
  const sw = Math.max(1, Math.round(srcWidth));
  const sh = Math.max(1, Math.round(srcHeight));
  const clampedDpr = Math.max(1, Math.min(3, Number.isFinite(dpr) ? dpr : 1));
  const targetW = Math.min(
    PREVIEW_SHARP_MAX_W,
    Math.max(PREVIEW_SHARP_MIN_W, Math.round(640 * clampedDpr)),
  );
  const targetH = Math.round((targetW * 7.5) / 16);

  const coverScale = Math.max(targetW / sw, targetH / sh);
  let scale = Math.min(1, coverScale);

  const longest = Math.max(sw * scale, sh * scale);
  if (longest > targetW) {
    scale *= targetW / longest;
  }

  return {
    width: Math.max(1, Math.min(sw, Math.round(sw * scale))),
    height: Math.max(1, Math.min(sh, Math.round(sh * scale))),
  };
}

/**
 * Computes aspect-ratio-safe downscaled dimensions for pre-baked blur variants
 * (`display-blur` <= 512px, `preview-blur` <= 320px). Never upscales.
 */
export function computeBlurDims(
  srcWidth: number,
  srcHeight: number,
  maxEdge: number,
): ImageDimensions {
  const sw = Math.max(1, Math.round(srcWidth));
  const sh = Math.max(1, Math.round(srcHeight));
  const cap = Math.max(32, Math.round(maxEdge));
  const longest = Math.max(sw, sh);
  if (longest <= cap) {
    return { width: sw, height: sh };
  }
  const scale = cap / longest;
  return {
    width: Math.max(1, Math.round(sw * scale)),
    height: Math.max(1, Math.round(sh * scale)),
  };
}

/**
 * Converts a full-viewport blur radius (in CSS px, e.g. 22px) into the
 * equivalent Gaussian sigma on the downscaled blur texture so that stretching
 * the low-res texture via GPU bilinear filtering visually matches real-time
 * full-resolution CSS `filter: blur(focusBlurPx)`.
 */
export function computeScaledBlurSigma(
  focusBlurPx: number,
  blurWidth: number,
  blurHeight: number,
  refViewportWidth: number,
  refViewportHeight: number,
): number {
  const clampedFocus = Math.max(1, Math.min(80, Number.isFinite(focusBlurPx) ? focusBlurPx : 22));
  const vw = Math.max(320, refViewportWidth || 1440);
  const vh = Math.max(180, refViewportHeight || 900);
  // Under `object-fit: cover`, CSS scale from texture pixels to CSS viewport pixels is:
  // cssPerTexPx = max(vw / blurWidth, vh / blurHeight)
  // => texPxPerCssPx = min(blurWidth / vw, blurHeight / vh)
  const texPerCss = Math.min(blurWidth / vw, blurHeight / vh);
  return Math.max(1.2, clampedFocus * texPerCss);
}

function lanczos3Weight(x: number): number {
  const ax = Math.abs(x);
  if (ax < 1e-6) return 1;
  if (ax >= 3) return 0;
  const pix = Math.PI * ax;
  const pix3 = pix / 3;
  return (Math.sin(pix) * Math.sin(pix3)) / (pix * pix3);
}

interface AxisKernel {
  starts: Int32Array;
  counts: Uint16Array;
  offsets: Int32Array;
  weights: Float32Array;
}

function buildLanczos3AxisKernel(srcLen: number, dstLen: number): AxisKernel {
  const ratio = srcLen / dstLen;
  const filterScale = ratio > 1 ? ratio : 1;
  const support = 3 * filterScale;
  const maxTaps = Math.ceil(support * 2) + 2;

  const starts = new Int32Array(dstLen);
  const counts = new Uint16Array(dstLen);
  const offsets = new Int32Array(dstLen);
  const weights = new Float32Array(dstLen * maxTaps);

  let writeCursor = 0;
  for (let dst = 0; dst < dstLen; dst += 1) {
    const center = (dst + 0.5) * ratio - 0.5;
    const left = Math.max(0, Math.floor(center - support));
    const right = Math.min(srcLen - 1, Math.ceil(center + support));

    starts[dst] = left;
    offsets[dst] = writeCursor;

    let sum = 0;
    let count = 0;
    for (let src = left; src <= right; src += 1) {
      const w = lanczos3Weight((src - center) / filterScale);
      if (w !== 0) {
        weights[writeCursor + count] = w;
        sum += w;
        count += 1;
      } else if (count > 0 && src > center) {
        break;
      } else if (count === 0) {
        starts[dst] = src + 1;
      }
    }

    if (count === 0) {
      const clamped = Math.max(0, Math.min(srcLen - 1, Math.round(center)));
      starts[dst] = clamped;
      weights[writeCursor] = 1;
      counts[dst] = 1;
      writeCursor += 1;
    } else {
      const invSum = 1 / sum;
      for (let i = 0; i < count; i += 1) {
        weights[writeCursor + i] *= invSum;
      }
      counts[dst] = count;
      writeCursor += count;
    }
  }

  return {
    starts,
    counts,
    offsets,
    weights: weights.subarray(0, writeCursor),
  };
}

function isOpaqueRgba(rgba: Uint8ClampedArray): boolean {
  for (let i = 3; i < rgba.length; i += 4) {
    if (rgba[i] !== 255) return false;
  }
  return true;
}

function resampleLanczos3SinglePass(
  src: Uint8ClampedArray,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
): Uint8ClampedArray {
  const opaque = isOpaqueRgba(src);
  const hKernel = buildLanczos3AxisKernel(srcW, dstW);
  const vKernel = buildLanczos3AxisKernel(srcH, dstH);

  // Pass 1: Horizontal into Float32 buffer to preserve Lanczos negative lobes cleanly.
  const channels = opaque ? 3 : 4;
  const tmp = new Float32Array(dstW * srcH * channels);
  const hStarts = hKernel.starts;
  const hCounts = hKernel.counts;
  const hOffsets = hKernel.offsets;
  const hWeights = hKernel.weights;

  if (opaque) {
    for (let y = 0; y < srcH; y += 1) {
      const srcRowBase = y * srcW * 4;
      const tmpRowBase = y * dstW * 3;
      for (let x = 0; x < dstW; x += 1) {
        const start = hStarts[x];
        const count = hCounts[x];
        const wOff = hOffsets[x];
        let r = 0;
        let g = 0;
        let b = 0;
        let srcIdx = srcRowBase + start * 4;
        for (let k = 0; k < count; k += 1) {
          const w = hWeights[wOff + k];
          r += src[srcIdx] * w;
          g += src[srcIdx + 1] * w;
          b += src[srcIdx + 2] * w;
          srcIdx += 4;
        }
        const outIdx = tmpRowBase + x * 3;
        tmp[outIdx] = r;
        tmp[outIdx + 1] = g;
        tmp[outIdx + 2] = b;
      }
    }
  } else {
    for (let y = 0; y < srcH; y += 1) {
      const srcRowBase = y * srcW * 4;
      const tmpRowBase = y * dstW * 4;
      for (let x = 0; x < dstW; x += 1) {
        const start = hStarts[x];
        const count = hCounts[x];
        const wOff = hOffsets[x];
        let r = 0;
        let g = 0;
        let b = 0;
        let a = 0;
        let srcIdx = srcRowBase + start * 4;
        for (let k = 0; k < count; k += 1) {
          const w = hWeights[wOff + k];
          r += src[srcIdx] * w;
          g += src[srcIdx + 1] * w;
          b += src[srcIdx + 2] * w;
          a += src[srcIdx + 3] * w;
          srcIdx += 4;
        }
        const outIdx = tmpRowBase + x * 4;
        tmp[outIdx] = r;
        tmp[outIdx + 1] = g;
        tmp[outIdx + 2] = b;
        tmp[outIdx + 3] = a;
      }
    }
  }

  // Pass 2: Vertical into final Uint8ClampedArray RGBA buffer.
  const dst = new Uint8ClampedArray(dstW * dstH * 4);
  const vStarts = vKernel.starts;
  const vCounts = vKernel.counts;
  const vOffsets = vKernel.offsets;
  const vWeights = vKernel.weights;
  const tmpStride = dstW * channels;

  if (opaque) {
    for (let y = 0; y < dstH; y += 1) {
      const startY = vStarts[y];
      const count = vCounts[y];
      const wOff = vOffsets[y];
      const dstRowBase = y * dstW * 4;
      for (let x = 0; x < dstW; x += 1) {
        let r = 0;
        let g = 0;
        let b = 0;
        let tmpIdx = startY * tmpStride + x * 3;
        for (let k = 0; k < count; k += 1) {
          const w = vWeights[wOff + k];
          r += tmp[tmpIdx] * w;
          g += tmp[tmpIdx + 1] * w;
          b += tmp[tmpIdx + 2] * w;
          tmpIdx += tmpStride;
        }
        const outIdx = dstRowBase + x * 4;
        dst[outIdx] = r;
        dst[outIdx + 1] = g;
        dst[outIdx + 2] = b;
        dst[outIdx + 3] = 255;
      }
    }
  } else {
    for (let y = 0; y < dstH; y += 1) {
      const startY = vStarts[y];
      const count = vCounts[y];
      const wOff = vOffsets[y];
      const dstRowBase = y * dstW * 4;
      for (let x = 0; x < dstW; x += 1) {
        let r = 0;
        let g = 0;
        let b = 0;
        let a = 0;
        let tmpIdx = startY * tmpStride + x * 4;
        for (let k = 0; k < count; k += 1) {
          const w = vWeights[wOff + k];
          r += tmp[tmpIdx] * w;
          g += tmp[tmpIdx + 1] * w;
          b += tmp[tmpIdx + 2] * w;
          a += tmp[tmpIdx + 3] * w;
          tmpIdx += tmpStride;
        }
        const outIdx = dstRowBase + x * 4;
        dst[outIdx] = r;
        dst[outIdx + 1] = g;
        dst[outIdx + 2] = b;
        dst[outIdx + 3] = a;
      }
    }
  }

  return dst;
}

/**
 * Separable Lanczos-3 resampling (with multi-stage step-down whenever the
 * downscale factor exceeds 3.5x so kernel tap width stays fast even for 8K
 * sources while preserving high-frequency detail and edge acutance).
 */
export function resampleLanczos3(
  src: Uint8ClampedArray,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
): Uint8ClampedArray {
  if (srcW === dstW && srcH === dstH) {
    return new Uint8ClampedArray(src);
  }

  let cur = src;
  let cw = srcW;
  let ch = srcH;

  // Step down in <=2.5x stages for extreme ratios (e.g. 4K -> 320px).
  while (cw / dstW > 3.5 || ch / dstH > 3.5) {
    const nextW = cw / dstW > 3.5 ? Math.max(dstW, Math.round(cw * 0.5)) : cw;
    const nextH = ch / dstH > 3.5 ? Math.max(dstH, Math.round(ch * 0.5)) : ch;
    cur = resampleLanczos3SinglePass(cur, cw, ch, nextW, nextH);
    cw = nextW;
    ch = nextH;
  }

  return resampleLanczos3SinglePass(cur, cw, ch, dstW, dstH);
}

function buildGaussianKernel1D(sigma: number): Float32Array {
  const safeSigma = Math.max(0.2, sigma);
  const radius = Math.max(1, Math.ceil(safeSigma * 2.5));
  const size = radius * 2 + 1;
  const kernel = new Float32Array(size);
  const denom = 2 * safeSigma * safeSigma;
  let sum = 0;
  for (let i = -radius; i <= radius; i += 1) {
    const w = Math.exp(-(i * i) / denom);
    kernel[i + radius] = w;
    sum += w;
  }
  const inv = 1 / sum;
  for (let i = 0; i < size; i += 1) {
    kernel[i] *= inv;
  }
  return kernel;
}

/**
 * Applies a subtle Luminance-only Unsharp Mask (USM) pass in-place to restore
 * micro-contrast and edge acutance after high-acutance downscaling without
 * introducing RGB chroma fringing or amplifying flat-area noise.
 *
 * Defaults: amount = 0.55, radius = 0.6px, threshold = 2 (0..255 scale).
 */
export function applyLuminanceUnsharpMask(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  opts: UnsharpMaskOptions = USM_DEFAULTS,
): Uint8ClampedArray {
  const amount = opts.amount ?? USM_DEFAULTS.amount;
  const radius = opts.radius ?? USM_DEFAULTS.radius;
  const threshold = opts.threshold ?? USM_DEFAULTS.threshold;
  if (amount <= 0 || width < 2 || height < 2) return rgba;

  const total = width * height;
  const luma = new Float32Array(total);
  for (let p = 0, i = 0; p < total; p += 1, i += 4) {
    // Rec.709 perceptual luminance
    luma[p] = 0.2126 * rgba[i] + 0.7152 * rgba[i + 1] + 0.0722 * rgba[i + 2];
  }

  const kernel = buildGaussianKernel1D(radius);
  const kRad = (kernel.length - 1) >> 1;
  const blurH = new Float32Array(total);

  // Horizontal pass on luminance (edge-clamped)
  for (let y = 0; y < height; y += 1) {
    const rowBase = y * width;
    for (let x = 0; x < width; x += 1) {
      let acc = 0;
      for (let k = -kRad; k <= kRad; k += 1) {
        const sx = x + k < 0 ? 0 : x + k >= width ? width - 1 : x + k;
        acc += luma[rowBase + sx] * kernel[k + kRad];
      }
      blurH[rowBase + x] = acc;
    }
  }

  // Vertical pass + luminance delta boost applied uniformly to R, G, B
  for (let y = 0; y < height; y += 1) {
    const rowBase = y * width;
    for (let x = 0; x < width; x += 1) {
      let blurred = 0;
      for (let k = -kRad; k <= kRad; k += 1) {
        const sy = y + k < 0 ? 0 : y + k >= height ? height - 1 : y + k;
        blurred += blurH[sy * width + x] * kernel[k + kRad];
      }
      const p = rowBase + x;
      const diff = luma[p] - blurred;
      const absDiff = diff < 0 ? -diff : diff;
      if (absDiff <= threshold) continue;

      // Soft-thresholded boost avoids harsh step transitions while strictly
      // ignoring flat regions where |diff| <= threshold.
      const boost = (diff > 0 ? absDiff - threshold : -(absDiff - threshold)) * amount;
      const i = p * 4;
      rgba[i] = rgba[i] + boost;
      rgba[i + 1] = rgba[i + 1] + boost;
      rgba[i + 2] = rgba[i + 2] + boost;
    }
  }

  return rgba;
}

/**
 * Separable edge-clamped Gaussian blur on an RGBA buffer.
 * Edge replication eliminates dark/transparent border bleeding completely so
 * the pre-baked blur layer aligns 1:1 with the sharp layer without scaling.
 */
export function applySeparableGaussianBlur(
  src: Uint8ClampedArray,
  width: number,
  height: number,
  sigma: number,
): Uint8ClampedArray {
  if (sigma <= 0.25 || width < 2 || height < 2) {
    return new Uint8ClampedArray(src);
  }

  const kernel = buildGaussianKernel1D(sigma);
  const kRad = (kernel.length - 1) >> 1;
  const opaque = isOpaqueRgba(src);
  const channels = opaque ? 3 : 4;
  const tmp = new Float32Array(width * height * channels);
  const dst = new Uint8ClampedArray(width * height * 4);

  if (opaque) {
    for (let y = 0; y < height; y += 1) {
      const srcRow = y * width * 4;
      const tmpRow = y * width * 3;
      for (let x = 0; x < width; x += 1) {
        let r = 0;
        let g = 0;
        let b = 0;
        for (let k = -kRad; k <= kRad; k += 1) {
          const sx = x + k < 0 ? 0 : x + k >= width ? width - 1 : x + k;
          const w = kernel[k + kRad];
          const si = srcRow + sx * 4;
          r += src[si] * w;
          g += src[si + 1] * w;
          b += src[si + 2] * w;
        }
        const ti = tmpRow + x * 3;
        tmp[ti] = r;
        tmp[ti + 1] = g;
        tmp[ti + 2] = b;
      }
    }

    for (let y = 0; y < height; y += 1) {
      const dstRow = y * width * 4;
      for (let x = 0; x < width; x += 1) {
        let r = 0;
        let g = 0;
        let b = 0;
        for (let k = -kRad; k <= kRad; k += 1) {
          const sy = y + k < 0 ? 0 : y + k >= height ? height - 1 : y + k;
          const w = kernel[k + kRad];
          const ti = (sy * width + x) * 3;
          r += tmp[ti] * w;
          g += tmp[ti + 1] * w;
          b += tmp[ti + 2] * w;
        }
        const di = dstRow + x * 4;
        dst[di] = r;
        dst[di + 1] = g;
        dst[di + 2] = b;
        dst[di + 3] = 255;
      }
    }
  } else {
    for (let y = 0; y < height; y += 1) {
      const srcRow = y * width * 4;
      const tmpRow = y * width * 4;
      for (let x = 0; x < width; x += 1) {
        let r = 0;
        let g = 0;
        let b = 0;
        let a = 0;
        for (let k = -kRad; k <= kRad; k += 1) {
          const sx = x + k < 0 ? 0 : x + k >= width ? width - 1 : x + k;
          const w = kernel[k + kRad];
          const si = srcRow + sx * 4;
          r += src[si] * w;
          g += src[si + 1] * w;
          b += src[si + 2] * w;
          a += src[si + 3] * w;
        }
        const ti = tmpRow + x * 4;
        tmp[ti] = r;
        tmp[ti + 1] = g;
        tmp[ti + 2] = b;
        tmp[ti + 3] = a;
      }
    }

    for (let y = 0; y < height; y += 1) {
      const dstRow = y * width * 4;
      for (let x = 0; x < width; x += 1) {
        let r = 0;
        let g = 0;
        let b = 0;
        let a = 0;
        for (let k = -kRad; k <= kRad; k += 1) {
          const sy = y + k < 0 ? 0 : y + k >= height ? height - 1 : y + k;
          const w = kernel[k + kRad];
          const ti = (sy * width + x) * 4;
          r += tmp[ti] * w;
          g += tmp[ti + 1] * w;
          b += tmp[ti + 2] * w;
          a += tmp[ti + 3] * w;
        }
        const di = dstRow + x * 4;
        dst[di] = r;
        dst[di + 1] = g;
        dst[di + 2] = b;
        dst[di + 3] = a;
      }
    }
  }

  return dst;
}
