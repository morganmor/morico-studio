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
  type WallpaperVariantName,
} from '../../shared/wallpaperImageOps';

export interface WallpaperWorkerRequest {
  jobId: number;
  mode: 'all' | 'blur-only';
  blob: Blob;
  screenPhysWidth: number;
  screenPhysHeight: number;
  viewportWidth: number;
  viewportHeight: number;
  dpr: number;
  focusBlur: number;
}

export interface GeneratedWallpaperVariant {
  name: WallpaperVariantName;
  blob: Blob;
  width: number;
  height: number;
  blurRadius?: number;
  pipelineVersion: number;
}

export interface WallpaperWorkerResponse {
  jobId: number;
  ok: boolean;
  srcWidth?: number;
  srcHeight?: number;
  variants?: GeneratedWallpaperVariant[];
  error?: string;
}

async function encodeOffscreen(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  quality: number,
): Promise<Blob> {
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('OffscreenCanvas 2D context unavailable');
  const imageData = ctx.createImageData(width, height);
  imageData.data.set(rgba);
  ctx.putImageData(imageData, 0, 0);

  try {
    const webp = await canvas.convertToBlob({ type: 'image/webp', quality });
    if (webp.type === 'image/webp' && webp.size > 0) return webp;
  } catch {
  }
  return canvas.convertToBlob({ type: 'image/jpeg', quality: Math.min(0.95, quality + 0.02) });
}

async function runJob(req: WallpaperWorkerRequest): Promise<WallpaperWorkerResponse> {
  const bitmap = await createImageBitmap(req.blob, { imageOrientation: 'from-image' });
  const srcW = bitmap.width;
  const srcH = bitmap.height;

  const decodeCanvas = new OffscreenCanvas(srcW, srcH);
  const decodeCtx = decodeCanvas.getContext('2d', { willReadFrequently: true });
  if (!decodeCtx) {
    bitmap.close();
    throw new Error('OffscreenCanvas 2D decode context unavailable');
  }
  decodeCtx.drawImage(bitmap, 0, 0, srcW, srcH);
  bitmap.close();
  const srcData = decodeCtx.getImageData(0, 0, srcW, srcH).data;
  // Release decode canvas backing immediately
  decodeCanvas.width = 1;
  decodeCanvas.height = 1;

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

    const [displayBlurBlob, previewBlurBlob] = await Promise.all([
      encodeOffscreen(displayBlurRgba, displayBlurDims.width, displayBlurDims.height, 0.86),
      encodeOffscreen(previewBlurRgba, previewBlurDims.width, previewBlurDims.height, 0.84),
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

    return { jobId: req.jobId, ok: true, srcWidth: srcW, srcHeight: srcH, variants };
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

  // 1. High-acutance Lanczos-3 downscale for main display (unsharpened base so
  //    smaller variants cascade from it cleanly without double-sharpening).
  const displayBase = resampleLanczos3(
    srcData,
    srcW,
    srcH,
    displaySharpDims.width,
    displaySharpDims.height,
  );

  // 2. Settings preview sharp variant (Lanczos-3 + Luminance USM).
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

  // 3. Pre-baked low-res blur variants (edge-clamped separable Gaussian blur).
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

  // 4. Final Luminance USM pass on display-sharp when downscaled from higher res.
  if (displaySharpDims.width < srcW || displaySharpDims.height < srcH) {
    applyLuminanceUnsharpMask(
      displayBase,
      displaySharpDims.width,
      displaySharpDims.height,
      USM_DEFAULTS,
    );
  }

  const [displaySharpBlob, displayBlurBlob, previewSharpBlob, previewBlurBlob] = await Promise.all([
    encodeOffscreen(displayBase, displaySharpDims.width, displaySharpDims.height, 0.92),
    encodeOffscreen(displayBlurRgba, displayBlurDims.width, displayBlurDims.height, 0.86),
    encodeOffscreen(previewSharpRgba, previewSharpDims.width, previewSharpDims.height, 0.9),
    encodeOffscreen(previewBlurRgba, previewBlurDims.width, previewBlurDims.height, 0.84),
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

  return { jobId: req.jobId, ok: true, srcWidth: srcW, srcHeight: srcH, variants };
}

interface WorkerScopeLike {
  onmessage: ((event: MessageEvent<WallpaperWorkerRequest>) => void) | null;
  postMessage: (message: WallpaperWorkerResponse) => void;
}

const workerScope = globalThis as unknown as WorkerScopeLike;

workerScope.onmessage = (event: MessageEvent<WallpaperWorkerRequest>) => {
  const req = event.data;
  void runJob(req)
    .then((response) => {
      workerScope.postMessage(response);
    })
    .catch((error: unknown) => {
      workerScope.postMessage({
        jobId: req.jobId,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    });
};
