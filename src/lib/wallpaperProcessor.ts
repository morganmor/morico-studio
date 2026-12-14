import {
  applyLuminanceUnsharpMask,
  applySeparableGaussianBlur,
  computeBlurDims,
  computeDisplaySharpDims,
  computePreviewSharpDims,
  computeScaledBlurSigma,
  DISPLAY_BLUR_MAX_EDGE,
  PREVIEW_BLUR_MAX_EDGE,
  resampleLanczos3,
  USM_DEFAULTS,
  WALLPAPER_PIPELINE_VERSION,
  WALLPAPER_VARIANT_NAMES,
} from '../../shared/wallpaperImageOps';
import type { WallpaperAsset } from '../types';
import type {
  GeneratedWallpaperVariant,
  WallpaperWorkerRequest,
  WallpaperWorkerResponse,
} from './wallpaperWorker';

export type { GeneratedWallpaperVariant };

export interface WallpaperViewportProfile {
  screenPhysWidth: number;
  screenPhysHeight: number;
  viewportWidth: number;
  viewportHeight: number;
  dpr: number;
}

export function getWallpaperViewportProfile(): WallpaperViewportProfile {
  if (typeof window === 'undefined') {
    return {
      screenPhysWidth: 1920,
      screenPhysHeight: 1080,
      viewportWidth: 1440,
      viewportHeight: 900,
      dpr: 1,
    };
  }
  const dpr = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
  const screenW = window.screen?.width || window.innerWidth || 1920;
  const screenH = window.screen?.height || window.innerHeight || 1080;
  return {
    screenPhysWidth: Math.round(screenW * dpr),
    screenPhysHeight: Math.round(screenH * dpr),
    viewportWidth: Math.max(640, window.innerWidth || screenW),
    viewportHeight: Math.max(360, window.innerHeight || screenH),
    dpr,
  };
}

/**
 * Checks whether an existing stored wallpaper is missing any derived variant,
 * uses an older pipeline version, or has stale pre-baked blur radius.
 */
export function wallpaperVariantSyncMode(
  asset: WallpaperAsset | null,
  focusBlur: number,
): 'none' | 'blur-only' | 'all' {
  if (!asset) return 'none';
  const variants = asset.variants;
  if (!variants) return 'all';

  for (const name of WALLPAPER_VARIANT_NAMES) {
    const entry = variants[name];
    if (!entry || !entry.url || entry.pipelineVersion !== WALLPAPER_PIPELINE_VERSION) {
      return 'all';
    }
  }

  const targetBlur = Math.max(8, Math.min(40, Math.round(focusBlur || 22)));
  const displayBlur = variants['display-blur'];
  const previewBlur = variants['preview-blur'];
  if (displayBlur?.blurRadius !== targetBlur || previewBlur?.blurRadius !== targetBlur) {
    return 'blur-only';
  }

  return 'none';
}

interface PendingJob {
  resolve: (value: {
    srcWidth: number;
    srcHeight: number;
    variants: GeneratedWallpaperVariant[];
  }) => void;
  reject: (reason: Error) => void;
}

let sharedWorker: Worker | null = null;
let workerUnavailable = false;
let nextJobId = 1;
const pendingJobs = new Map<number, PendingJob>();

function resetWorker(reason: Error): void {
  if (sharedWorker) {
    try {
      sharedWorker.terminate();
    } catch {
    }
    sharedWorker = null;
  }
  for (const job of pendingJobs.values()) {
    job.reject(reason);
  }
  pendingJobs.clear();
}

function getWorker(): Worker | null {
  if (workerUnavailable) return null;
  if (typeof Worker === 'undefined' || typeof OffscreenCanvas === 'undefined') {
    workerUnavailable = true;
    return null;
  }
  if (sharedWorker) return sharedWorker;
  try {
    const worker = new Worker(new URL('./wallpaperWorker.ts', import.meta.url), {
      type: 'module',
    });
    worker.onmessage = (event: MessageEvent<WallpaperWorkerResponse>) => {
      const msg = event.data;
      const pending = pendingJobs.get(msg.jobId);
      if (!pending) return;
      pendingJobs.delete(msg.jobId);
      if (msg.ok && msg.variants && msg.srcWidth && msg.srcHeight) {
        pending.resolve({
          srcWidth: msg.srcWidth,
          srcHeight: msg.srcHeight,
          variants: msg.variants,
        });
      } else {
        pending.reject(new Error(msg.error || 'Wallpaper worker processing failed'));
      }
    };
    worker.onerror = () => {
      workerUnavailable = true;
      resetWorker(new Error('Wallpaper worker crashed; falling back to canvas'));
    };
    sharedWorker = worker;
    return worker;
  } catch {
    workerUnavailable = true;
    return null;
  }
}

async function encodeDomCanvas(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  quality: number,
): Promise<Blob> {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D context unavailable');
  const imageData = ctx.createImageData(width, height);
  imageData.data.set(rgba);
  ctx.putImageData(imageData, 0, 0);

  const toBlob = (mime: string, q: number): Promise<Blob | null> =>
    new Promise((resolve) => {
      canvas.toBlob((blob) => resolve(blob), mime, q);
    });

  const webp = await toBlob('image/webp', quality);
  if (webp && webp.type === 'image/webp' && webp.size > 0) {
    canvas.width = 1;
    canvas.height = 1;
    return webp;
  }
  const jpeg = await toBlob('image/jpeg', Math.min(0.95, quality + 0.02));
  canvas.width = 1;
  canvas.height = 1;
  if (!jpeg) throw new Error('Failed to encode wallpaper variant');
  return jpeg;
}

async function decodeToRgbaDom(blob: Blob): Promise<{
  rgba: Uint8ClampedArray;
  width: number;
  height: number;
}> {
  if (typeof createImageBitmap === 'function') {
    const bitmap = await createImageBitmap(blob, { imageOrientation: 'from-image' });
    const width = bitmap.width;
    const height = bitmap.height;
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) {
      bitmap.close();
      throw new Error('Canvas 2D context unavailable');
    }
    ctx.drawImage(bitmap, 0, 0, width, height);
    bitmap.close();
    const rgba = ctx.getImageData(0, 0, width, height).data;
    canvas.width = 1;
    canvas.height = 1;
    return { rgba, width, height };
  }

  const objectUrl = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Failed to decode wallpaper image'));
      el.src = objectUrl;
    });
    const width = img.naturalWidth;
    const height = img.naturalHeight;
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('Canvas 2D context unavailable');
    ctx.drawImage(img, 0, 0, width, height);
    const rgba = ctx.getImageData(0, 0, width, height).data;
    canvas.width = 1;
    canvas.height = 1;
    return { rgba, width, height };
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

async function runFallbackPipeline(
  req: Omit<WallpaperWorkerRequest, 'jobId'>,
): Promise<{ srcWidth: number; srcHeight: number; variants: GeneratedWallpaperVariant[] }> {
  const { rgba: srcData, width: srcW, height: srcH } = await decodeToRgbaDom(req.blob);
  const focusBlur = Math.max(8, Math.min(40, Math.round(req.focusBlur || 22)));
  const variants: GeneratedWallpaperVariant[] = [];

  if (req.mode === 'blur-only') {
    const displayBlurDims = computeBlurDims(srcW, srcH, DISPLAY_BLUR_MAX_EDGE);
    const previewBlurDims = computeBlurDims(srcW, srcH, PREVIEW_BLUR_MAX_EDGE);
    const displayBlurBase = resampleLanczos3(
      srcData,
      srcW,
      srcH,
      displayBlurDims.width,
      displayBlurDims.height,
    );
    const previewBlurBase = resampleLanczos3(
      displayBlurBase,
      displayBlurDims.width,
      displayBlurDims.height,
      previewBlurDims.width,
      previewBlurDims.height,
    );
    const displaySigma = computeScaledBlurSigma(
      focusBlur,
      displayBlurDims.width,
      displayBlurDims.height,
      req.viewportWidth,
      req.viewportHeight,
    );
    const previewSigma = computeScaledBlurSigma(
      focusBlur * 0.55,
      previewBlurDims.width,
      previewBlurDims.height,
      560,
      262,
    );
    const [displayBlurBlob, previewBlurBlob] = await Promise.all([
      encodeDomCanvas(
        applySeparableGaussianBlur(
          displayBlurBase,
          displayBlurDims.width,
          displayBlurDims.height,
          displaySigma,
        ),
        displayBlurDims.width,
        displayBlurDims.height,
        0.86,
      ),
      encodeDomCanvas(
        applySeparableGaussianBlur(
          previewBlurBase,
          previewBlurDims.width,
          previewBlurDims.height,
          previewSigma,
        ),
        previewBlurDims.width,
        previewBlurDims.height,
        0.84,
      ),
    ]);
    variants.push(
      {
        name: 'display-blur',
        blob: displayBlurBlob,
        width: displayBlurDims.width,
        height: displayBlurDims.height,
        blurRadius: focusBlur,
        pipelineVersion: WALLPAPER_PIPELINE_VERSION,
      },
      {
        name: 'preview-blur',
        blob: previewBlurBlob,
        width: previewBlurDims.width,
        height: previewBlurDims.height,
        blurRadius: focusBlur,
        pipelineVersion: WALLPAPER_PIPELINE_VERSION,
      },
    );
    return { srcWidth: srcW, srcHeight: srcH, variants };
  }

  const displaySharpDims = computeDisplaySharpDims(
    srcW,
    srcH,
    req.screenPhysWidth,
    req.screenPhysHeight,
  );
  const previewSharpDims = computePreviewSharpDims(srcW, srcH, req.dpr);
  const displayBlurDims = computeBlurDims(srcW, srcH, DISPLAY_BLUR_MAX_EDGE);
  const previewBlurDims = computeBlurDims(srcW, srcH, PREVIEW_BLUR_MAX_EDGE);

  const displayBase = resampleLanczos3(
    srcData,
    srcW,
    srcH,
    displaySharpDims.width,
    displaySharpDims.height,
  );
  const previewFromDisplay =
    previewSharpDims.width <= displaySharpDims.width &&
    previewSharpDims.height <= displaySharpDims.height;
  const previewSharpRgba = previewFromDisplay
    ? resampleLanczos3(
        displayBase,
        displaySharpDims.width,
        displaySharpDims.height,
        previewSharpDims.width,
        previewSharpDims.height,
      )
    : resampleLanczos3(srcData, srcW, srcH, previewSharpDims.width, previewSharpDims.height);
  if (previewSharpDims.width < srcW || previewSharpDims.height < srcH) {
    applyLuminanceUnsharpMask(
      previewSharpRgba,
      previewSharpDims.width,
      previewSharpDims.height,
      USM_DEFAULTS,
    );
  }

  const displayBlurBase = resampleLanczos3(
    displayBase,
    displaySharpDims.width,
    displaySharpDims.height,
    displayBlurDims.width,
    displayBlurDims.height,
  );
  const previewBlurBase = resampleLanczos3(
    displayBlurBase,
    displayBlurDims.width,
    displayBlurDims.height,
    previewBlurDims.width,
    previewBlurDims.height,
  );
  const displaySigma = computeScaledBlurSigma(
    focusBlur,
    displayBlurDims.width,
    displayBlurDims.height,
    req.viewportWidth,
    req.viewportHeight,
  );
  const previewSigma = computeScaledBlurSigma(
    focusBlur * 0.55,
    previewBlurDims.width,
    previewBlurDims.height,
    560,
    262,
  );
  const displayBlurRgba = applySeparableGaussianBlur(
    displayBlurBase,
    displayBlurDims.width,
    displayBlurDims.height,
    displaySigma,
  );
  const previewBlurRgba = applySeparableGaussianBlur(
    previewBlurBase,
    previewBlurDims.width,
    previewBlurDims.height,
    previewSigma,
  );
  if (displaySharpDims.width < srcW || displaySharpDims.height < srcH) {
    applyLuminanceUnsharpMask(
      displayBase,
      displaySharpDims.width,
      displaySharpDims.height,
      USM_DEFAULTS,
    );
  }

  const [displaySharpBlob, displayBlurBlob, previewSharpBlob, previewBlurBlob] = await Promise.all([
    encodeDomCanvas(displayBase, displaySharpDims.width, displaySharpDims.height, 0.92),
    encodeDomCanvas(displayBlurRgba, displayBlurDims.width, displayBlurDims.height, 0.86),
    encodeDomCanvas(previewSharpRgba, previewSharpDims.width, previewSharpDims.height, 0.9),
    encodeDomCanvas(previewBlurRgba, previewBlurDims.width, previewBlurDims.height, 0.84),
  ]);

  variants.push(
    {
      name: 'display-sharp',
      blob: displaySharpBlob,
      width: displaySharpDims.width,
      height: displaySharpDims.height,
      pipelineVersion: WALLPAPER_PIPELINE_VERSION,
    },
    {
      name: 'display-blur',
      blob: displayBlurBlob,
      width: displayBlurDims.width,
      height: displayBlurDims.height,
      blurRadius: focusBlur,
      pipelineVersion: WALLPAPER_PIPELINE_VERSION,
    },
    {
      name: 'preview-sharp',
      blob: previewSharpBlob,
      width: previewSharpDims.width,
      height: previewSharpDims.height,
      pipelineVersion: WALLPAPER_PIPELINE_VERSION,
    },
    {
      name: 'preview-blur',
      blob: previewBlurBlob,
      width: previewBlurDims.width,
      height: previewBlurDims.height,
      blurRadius: focusBlur,
      pipelineVersion: WALLPAPER_PIPELINE_VERSION,
    },
  );

  return { srcWidth: srcW, srcHeight: srcH, variants };
}

/**
 * Processes a wallpaper master (or `display-sharp` for `blur-only`) into
 * high-acutance sharp and pre-baked blur WebP variants off the main thread
 * using a dedicated Web Worker with automatic DOM Canvas fallback.
 */
export async function generateWallpaperVariants(
  blob: Blob,
  opts: { mode: 'all' | 'blur-only'; focusBlur: number },
): Promise<{ srcWidth: number; srcHeight: number; variants: GeneratedWallpaperVariant[] }> {
  const profile = getWallpaperViewportProfile();
  const payload: Omit<WallpaperWorkerRequest, 'jobId'> = {
    mode: opts.mode,
    blob,
    screenPhysWidth: profile.screenPhysWidth,
    screenPhysHeight: profile.screenPhysHeight,
    viewportWidth: profile.viewportWidth,
    viewportHeight: profile.viewportHeight,
    dpr: profile.dpr,
    focusBlur: opts.focusBlur,
  };

  const worker = getWorker();
  if (worker) {
    try {
      return await new Promise((resolve, reject) => {
        const jobId = nextJobId++;
        pendingJobs.set(jobId, { resolve, reject });
        worker.postMessage({ ...payload, jobId } satisfies WallpaperWorkerRequest);
      });
    } catch {
      // Fall back transparently to main-thread canvas if worker encoding fails.
    }
  }

  return runFallbackPipeline(payload);
}
