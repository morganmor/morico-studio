import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { RAW_BODY_PATH_PREFIXES, RAW_BODY_PATHS } from '../server/bodyParsers.js';
import { UI_STATE_KEYS } from '../server/uiState.js';
import {
  deleteWallpaperCopy,
  detectImageFormat,
  getWallpaperMeta,
  parseImageDimensions,
  readWallpaperAsset,
  readWallpaperVariant,
  saveWallpaperCopy,
  saveWallpaperVariant,
  toWallpaperView,
  WALLPAPER_MAX_BYTES,
  WALLPAPER_PIPELINE_VERSION,
  WALLPAPER_VARIANT_NAMES,
  WallpaperError,
} from '../server/wallpaperStore.js';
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
} from '../shared/wallpaperImageOps.js';
import { DEFAULT_WALLPAPER_SETTINGS, normalizeWallpaperSettings } from '../src/lib/storage.js';

function makeMinimalPng(width: number, height: number): Buffer {
  const buf = Buffer.alloc(33);
  // PNG signature
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  // IHDR length = 13
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf[24] = 8; // bit depth
  buf[25] = 6; // RGBA
  return buf;
}

function makeMinimalGif(width: number, height: number): Buffer {
  const buf = Buffer.alloc(16);
  buf.write('GIF89a', 0, 'ascii');
  buf.writeUInt16LE(width, 6);
  buf.writeUInt16LE(height, 8);
  return buf;
}

function makeMinimalJpeg(width: number, height: number): Buffer {
  // SOI + SOF0 marker with dimensions + EOI
  const buf = Buffer.alloc(15);
  buf[0] = 0xff;
  buf[1] = 0xd8;
  buf[2] = 0xff;
  buf[3] = 0xc0; // SOF0
  buf.writeUInt16BE(11, 4);
  buf[6] = 8; // precision
  buf.writeUInt16BE(height, 7);
  buf.writeUInt16BE(width, 9);
  buf[11] = 3; // components
  buf[13] = 0xff;
  buf[14] = 0xd9;
  return buf;
}

test('wallpaperStore saves an independent binary copy in harness storage and survives deleting the original source file', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'moriko-wp-test-'));
  const externalDir = path.join(root, 'external-user-pictures');
  const harnessDir = path.join(root, 'harness-wallpaper');
  try {
    const pngBytes = makeMinimalPng(2560, 1440);
    const externalFile = path.join(externalDir, 'ocean-splash.png');
    mkdtempSync(path.join(root, 'probe-'));
    // Write original user file in external folder, read it like an upload, then delete the external file
    rmSync(externalDir, { recursive: true, force: true });
    writeFileSync(path.join(root, 'ocean-splash.png'), pngBytes);
    const uploadedBytes = readFileSync(path.join(root, 'ocean-splash.png'));
    const meta = saveWallpaperCopy(uploadedBytes, { originalName: externalFile }, harnessDir);

    // Delete the user's original external file — harness copy must still be readable
    rmSync(path.join(root, 'ocean-splash.png'), { force: true });
    assert.equal(existsSync(path.join(root, 'ocean-splash.png')), false);

    assert.equal(meta.originalName, 'ocean-splash.png');
    assert.equal(meta.mime, 'image/png');
    assert.equal(meta.width, 2560);
    assert.equal(meta.height, 1440);
    assert.equal(meta.byteSize, pngBytes.byteLength);

    const view = toWallpaperView(meta);
    assert.equal(view.url, `/api/appearance/wallpaper/image/${meta.id}`);

    const loadedMeta = getWallpaperMeta(harnessDir);
    assert.deepEqual(loadedMeta, meta);

    const asset = readWallpaperAsset(meta.id, harnessDir);
    assert.ok(asset);
    assert.deepEqual(asset!.bytes, pngBytes);
    assert.equal(readWallpaperAsset('../../../etc/passwd', harnessDir), null);
    assert.equal(readWallpaperAsset('0000000000000000', harnessDir), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('wallpaperStore replaces old copies cleanly and deletes all artifacts on remove', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'moriko-wp-replace-'));
  try {
    const first = saveWallpaperCopy(makeMinimalPng(1920, 1080), { originalName: 'first.png' }, dir);
    const second = saveWallpaperCopy(makeMinimalJpeg(3840, 2160), { originalName: 'second.jpg' }, dir);

    assert.notEqual(first.id, second.id);
    assert.equal(second.mime, 'image/jpeg');
    assert.equal(second.width, 3840);
    assert.equal(second.height, 2160);

    const files = readdirSync(dir).sort();
    assert.deepEqual(files, [second.fileName, 'meta.json'].sort());
    assert.equal(readWallpaperAsset(first.id, dir), null);
    assert.ok(readWallpaperAsset(second.id, dir));

    const removed = deleteWallpaperCopy(dir);
    assert.equal(removed, true);
    assert.equal(getWallpaperMeta(dir), null);
    assert.deepEqual(readdirSync(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('wallpaperStore validates image magic bytes, rejects SVG/HTML/oversized payloads, and parses dimensions', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'moriko-wp-validate-'));
  try {
    const gif = makeMinimalGif(800, 600);
    assert.deepEqual(detectImageFormat(gif), { mime: 'image/gif', ext: '.gif' });
    assert.deepEqual(parseImageDimensions(gif, 'image/gif'), { width: 800, height: 600 });

    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    assert.equal(detectImageFormat(svg), null);
    assert.throws(
      () => saveWallpaperCopy(svg, { originalName: 'evil.svg' }, dir),
      (error: unknown) => error instanceof WallpaperError && error.status === 415,
    );

    assert.throws(
      () => saveWallpaperCopy(Buffer.alloc(0), { originalName: 'empty.png' }, dir),
      (error: unknown) => error instanceof WallpaperError && error.status === 400,
    );

    const tooBig = Buffer.alloc(WALLPAPER_MAX_BYTES + 1);
    assert.throws(
      () => saveWallpaperCopy(tooBig, { originalName: 'huge.png' }, dir),
      (error: unknown) => error instanceof WallpaperError && error.status === 413,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('server plumbing exposes wallpaper raw body path and ui-state key, and frontend settings clamp safely', () => {
  assert.equal(RAW_BODY_PATHS.has('/api/appearance/wallpaper'), true);
  assert.equal((UI_STATE_KEYS as readonly string[]).includes('wallpaper'), true);

  assert.deepEqual(normalizeWallpaperSettings(null), DEFAULT_WALLPAPER_SETTINGS);
  const clamped = normalizeWallpaperSettings({
    enabled: false,
    dynamicBlur: true,
    focusBlur: 999,
    focusDim: -5,
    idleDim: 99,
    surfaceContrast: 0.1,
    focalX: -20,
    focalY: 250,
  });
  assert.deepEqual(clamped, {
    enabled: false,
    dynamicBlur: true,
    focusBlur: 40,
    focusDim: 0,
    idleDim: 0.6,
    surfaceContrast: 0.4,
    focalX: 0,
    focalY: 100,
  });
  assert.equal(RAW_BODY_PATH_PREFIXES.includes('/api/appearance/wallpaper/variant/'), true);
});

test('wallpaperStore persists, serves, validates, and cleans up all 4 derived variants cleanly', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'moriko-wp-variants-'));
  try {
    const master = saveWallpaperCopy(makeMinimalPng(4096, 2304), { originalName: 'master-4k.png' }, dir);
    assert.deepEqual(toWallpaperView(master).variants, {});

    const variantSpecs = [
      { name: 'display-sharp' as const, w: 1920, h: 1080 },
      { name: 'display-blur' as const, w: 512, h: 288, blur: 22 },
      { name: 'preview-sharp' as const, w: 960, h: 540 },
      { name: 'preview-blur' as const, w: 320, h: 180, blur: 22 },
    ];

    for (const spec of variantSpecs) {
      const bytes = makeMinimalPng(spec.w, spec.h);
      const updated = saveWallpaperVariant(
        master.id,
        spec.name,
        bytes,
        { width: spec.w, height: spec.h, blurRadius: spec.blur, pipelineVersion: WALLPAPER_PIPELINE_VERSION },
        dir,
      );
      const info = updated.variants?.[spec.name];
      assert.ok(info);
      assert.equal(info!.width, spec.w);
      assert.equal(info!.height, spec.h);
      assert.equal(info!.blurRadius, spec.blur);

      const readBack = readWallpaperVariant(master.id, spec.name, dir);
      assert.ok(readBack);
      assert.deepEqual(readBack!.bytes, bytes);
    }

    const view = toWallpaperView(getWallpaperMeta(dir)!);
    for (const name of WALLPAPER_VARIANT_NAMES) {
      assert.ok(view.variants[name]?.url.startsWith(`/api/appearance/wallpaper/variant/${master.id}/${name}?v=`));
    }

    // Replacing the master with a different image must clean up stale variant files too.
    const next = saveWallpaperCopy(makeMinimalJpeg(2560, 1440), { originalName: 'next.jpg' }, dir);
    const remainingFiles = readdirSync(dir).sort();
    assert.deepEqual(remainingFiles, [next.fileName, 'meta.json'].sort());
    assert.equal(readWallpaperVariant(master.id, 'display-sharp', dir), null);

    // Reject variant upload for mismatched id
    assert.throws(
      () => saveWallpaperVariant(master.id, 'display-sharp', makeMinimalPng(1920, 1080), {}, dir),
      (error: unknown) => error instanceof WallpaperError && error.status === 404,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('high-acutance wallpaperImageOps preserves aspect ratios, VRAM budgets, USM edge boost, and edge-clamped blur', () => {
  // 4K 16:9 on 1080p 1x screen
  const d1080 = computeDisplaySharpDims(4096, 2304, 1920, 1080);
  assert.deepEqual(d1080, { width: 1920, height: 1080 });

  // 4K 16:9 on 4K 2x screen stays capped safely at 2560x1440
  const d4k = computeDisplaySharpDims(4096, 2304, 3840, 2160);
  assert.deepEqual(d4k, { width: 2560, height: 1440 });

  // Small source is never upscaled
  const small = computeDisplaySharpDims(1280, 720, 2560, 1440);
  assert.deepEqual(small, { width: 1280, height: 720 });

  // Preview & blur VRAM bounds
  const prev1x = computePreviewSharpDims(4096, 2304, 1);
  assert.deepEqual(prev1x, { width: 960, height: 540 });
  const prev2x = computePreviewSharpDims(4096, 2304, 2);
  assert.deepEqual(prev2x, { width: 1280, height: 720 });

  const dBlur = computeBlurDims(4096, 2304, DISPLAY_BLUR_MAX_EDGE);
  assert.deepEqual(dBlur, { width: 512, height: 288 });
  assert.ok(dBlur.width * dBlur.height * 4 < 600 * 1024, 'display-blur RGBA VRAM must stay under 600 KB');

  const pBlur = computeBlurDims(4096, 2304, PREVIEW_BLUR_MAX_EDGE);
  assert.deepEqual(pBlur, { width: 320, height: 180 });
  assert.ok(computeScaledBlurSigma(22, dBlur.width, dBlur.height, 1920, 1080) > 4);

  // Lanczos-3 downscale preserves uniform color accurately & keeps sharp step edge
  const w = 64;
  const h = 32;
  const stepBuf = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const i = (y * w + x) * 4;
      const v = x < w / 2 ? 40 : 210;
      stepBuf[i] = v;
      stepBuf[i + 1] = v;
      stepBuf[i + 2] = v;
      stepBuf[i + 3] = 255;
    }
  }
  const down = resampleLanczos3(stepBuf, w, h, 32, 16);
  assert.equal(down.length, 32 * 16 * 4);
  // Left interior & right interior preserve original values accurately
  assert.equal(down[(8 * 32 + 4) * 4], 40);
  assert.equal(down[(8 * 32 + 27) * 4], 210);

  // Luminance USM boosts step-edge contrast while leaving flat interior untouched
  const beforeEdgeLeft = down[(8 * 32 + 15) * 4];
  const beforeEdgeRight = down[(8 * 32 + 16) * 4];
  const beforeFlat = down[(8 * 32 + 4) * 4];
  applyLuminanceUnsharpMask(down, 32, 16, USM_DEFAULTS);
  assert.equal(down[(8 * 32 + 4) * 4], beforeFlat);
  assert.ok(down[(8 * 32 + 15) * 4] <= beforeEdgeLeft);
  assert.ok(down[(8 * 32 + 16) * 4] >= beforeEdgeRight);
  assert.ok(down[(8 * 32 + 16) * 4] - down[(8 * 32 + 15) * 4] > beforeEdgeRight - beforeEdgeLeft);

  // Separable edge-clamped Gaussian blur keeps solid uniform color 100% intact at corners (zero border bleed)
  const solid = new Uint8ClampedArray(32 * 32 * 4);
  for (let i = 0; i < solid.length; i += 4) {
    solid[i] = 180;
    solid[i + 1] = 120;
    solid[i + 2] = 90;
    solid[i + 3] = 255;
  }
  const blurredSolid = applySeparableGaussianBlur(solid, 32, 32, 4);
  assert.equal(blurredSolid[0], 180);
  assert.equal(blurredSolid[1], 120);
  assert.equal(blurredSolid[2], 90);
  assert.equal(blurredSolid[3], 255);
});
