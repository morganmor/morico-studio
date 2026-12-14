import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

import { atomicWriteJson } from './atomicWrite.js';
import { wallpaperDir } from './paths.js';
import {
  isWallpaperVariantName,
  WALLPAPER_PIPELINE_VERSION,
  WALLPAPER_VARIANT_NAMES,
  type WallpaperVariantName,
} from '../shared/wallpaperImageOps.js';

export {
  isWallpaperVariantName,
  WALLPAPER_PIPELINE_VERSION,
  WALLPAPER_VARIANT_NAMES,
  type WallpaperVariantName,
};

export const WALLPAPER_MAX_BYTES = 25 * 1024 * 1024;
export const WALLPAPER_VARIANT_MAX_BYTES = 12 * 1024 * 1024;

export interface WallpaperVariantMeta {
  fileName: string;
  mime: string;
  width: number;
  height: number;
  byteSize: number;
  blurRadius?: number;
  pipelineVersion: number;
  updatedAt: number;
}

export interface WallpaperVariantView extends WallpaperVariantMeta {
  url: string;
}

export interface WallpaperAssetMeta {
  id: string;
  fileName: string;
  originalName: string;
  mime: string;
  byteSize: number;
  width?: number;
  height?: number;
  updatedAt: number;
  variants?: Partial<Record<WallpaperVariantName, WallpaperVariantMeta>>;
}

export interface WallpaperAssetView extends Omit<WallpaperAssetMeta, 'variants'> {
  url: string;
  variants: Partial<Record<WallpaperVariantName, WallpaperVariantView>>;
}

export class WallpaperError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface DetectedImageFormat {
  mime: string;
  ext: string;
}

export function detectImageFormat(bytes: Buffer): DetectedImageFormat | null {
  if (bytes.length < 12) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return { mime: 'image/png', ext: '.png' };
  }

  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mime: 'image/jpeg', ext: '.jpg' };
  }

  // GIF: GIF87a or GIF89a
  const gifSig = bytes.subarray(0, 6).toString('ascii');
  if (gifSig === 'GIF87a' || gifSig === 'GIF89a') {
    return { mime: 'image/gif', ext: '.gif' };
  }

  // WebP: RIFF....WEBP
  if (
    bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
    bytes.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { mime: 'image/webp', ext: '.webp' };
  }

  // BMP: BM
  if (bytes[0] === 0x42 && bytes[1] === 0x4d && bytes.length >= 26) {
    return { mime: 'image/bmp', ext: '.bmp' };
  }

  // AVIF: ISO Base Media File Format ftyp box with avif/avis brand
  if (bytes.subarray(4, 8).toString('ascii') === 'ftyp') {
    const boxSize = Math.min(bytes.readUInt32BE(0), Math.min(bytes.length, 64));
    const major = bytes.subarray(8, 12).toString('ascii');
    if (major === 'avif' || major === 'avis') {
      return { mime: 'image/avif', ext: '.avif' };
    }
    for (let offset = 16; offset + 4 <= boxSize; offset += 4) {
      const brand = bytes.subarray(offset, offset + 4).toString('ascii');
      if (brand === 'avif' || brand === 'avis') {
        return { mime: 'image/avif', ext: '.avif' };
      }
    }
  }

  return null;
}

function parsePngDimensions(bytes: Buffer): { width: number; height: number } | null {
  if (bytes.length < 24) return null;
  if (bytes.subarray(12, 16).toString('ascii') !== 'IHDR') return null;
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  return width > 0 && height > 0 ? { width, height } : null;
}

function parseGifDimensions(bytes: Buffer): { width: number; height: number } | null {
  if (bytes.length < 10) return null;
  const width = bytes.readUInt16LE(6);
  const height = bytes.readUInt16LE(8);
  return width > 0 && height > 0 ? { width, height } : null;
}

function parseBmpDimensions(bytes: Buffer): { width: number; height: number } | null {
  if (bytes.length < 26) return null;
  const width = Math.abs(bytes.readInt32LE(18));
  const height = Math.abs(bytes.readInt32LE(22));
  return width > 0 && height > 0 ? { width, height } : null;
}

function parseJpegDimensions(bytes: Buffer): { width: number; height: number } | null {
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    while (offset < bytes.length && bytes[offset] === 0xff) offset += 1;
    if (offset >= bytes.length) break;
    const marker = bytes[offset];
    offset += 1;
    // Standalone markers without length
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      continue;
    }
    if (offset + 2 > bytes.length) break;
    const segLen = bytes.readUInt16BE(offset);
    if (segLen < 2 || offset + segLen > bytes.length) break;
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof && offset + 7 <= bytes.length) {
      const height = bytes.readUInt16BE(offset + 3);
      const width = bytes.readUInt16BE(offset + 5);
      if (width > 0 && height > 0) return { width, height };
    }
    offset += segLen;
  }
  return null;
}

function parseWebpDimensions(bytes: Buffer): { width: number; height: number } | null {
  if (bytes.length < 30) return null;
  const chunk = bytes.subarray(12, 16).toString('ascii');
  if (chunk === 'VP8X' && bytes.length >= 30) {
    const width = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16));
    const height = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16));
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (chunk === 'VP8 ' && bytes.length >= 30) {
    if (bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
      const width = bytes.readUInt16LE(26) & 0x3fff;
      const height = bytes.readUInt16LE(28) & 0x3fff;
      return width > 0 && height > 0 ? { width, height } : null;
    }
  }
  if (chunk === 'VP8L' && bytes.length >= 25 && bytes[20] === 0x2f) {
    const bits = bytes.readUInt32LE(21);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >> 14) & 0x3fff) + 1;
    return width > 0 && height > 0 ? { width, height } : null;
  }
  return null;
}

export function parseImageDimensions(
  bytes: Buffer,
  mime: string,
): { width: number; height: number } | null {
  try {
    switch (mime) {
      case 'image/png':
        return parsePngDimensions(bytes);
      case 'image/jpeg':
        return parseJpegDimensions(bytes);
      case 'image/gif':
        return parseGifDimensions(bytes);
      case 'image/webp':
        return parseWebpDimensions(bytes);
      case 'image/bmp':
        return parseBmpDimensions(bytes);
      default:
        return null;
    }
  } catch {
    return null;
  }
}

function sanitizeOriginalName(raw: string | undefined, ext: string): string {
  const base = raw ? path.basename(raw.trim()) : '';
  const cleaned = base.replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, '').trim().slice(0, 120);
  return cleaned || `wallpaper${ext}`;
}

function sanitizeDim(value: unknown): number | undefined {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num) || num <= 0 || num > 32768) return undefined;
  return Math.round(num);
}

export function wallpaperImageUrl(id: string): string {
  return `/api/appearance/wallpaper/image/${encodeURIComponent(id)}`;
}

export function wallpaperVariantUrl(
  id: string,
  variant: WallpaperVariantName,
  rev?: number,
): string {
  const base = `/api/appearance/wallpaper/variant/${encodeURIComponent(id)}/${encodeURIComponent(variant)}`;
  return rev ? `${base}?v=${rev}` : base;
}

export function toWallpaperView(meta: WallpaperAssetMeta): WallpaperAssetView {
  const variants: Partial<Record<WallpaperVariantName, WallpaperVariantView>> = {};
  if (meta.variants) {
    for (const name of WALLPAPER_VARIANT_NAMES) {
      const entry = meta.variants[name];
      if (!entry) continue;
      variants[name] = {
        ...entry,
        url: wallpaperVariantUrl(meta.id, name, entry.updatedAt),
      };
    }
  }
  const { variants: _ignored, ...rest } = meta;
  return { ...rest, url: wallpaperImageUrl(meta.id), variants };
}

function metaFileFor(dir: string): string {
  return path.join(dir, 'meta.json');
}

function isSafeAssetFileName(name: string): boolean {
  return /^asset-[0-9a-f]{16}\.(png|jpg|webp|gif|avif|bmp)$/.test(name);
}

function isSafeVariantFileName(name: string): boolean {
  return /^variant-[0-9a-f]{16}-(display-sharp|display-blur|preview-sharp|preview-blur)\.(webp|png|jpg)$/.test(
    name,
  );
}

function sanitizeStoredVariants(
  id: string,
  raw: unknown,
  dir: string,
): Partial<Record<WallpaperVariantName, WallpaperVariantMeta>> | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const record = raw as Record<string, unknown>;
  const out: Partial<Record<WallpaperVariantName, WallpaperVariantMeta>> = {};
  let count = 0;

  for (const name of WALLPAPER_VARIANT_NAMES) {
    const candidate = record[name];
    if (!candidate || typeof candidate !== 'object') continue;
    const v = candidate as Partial<WallpaperVariantMeta>;
    if (
      typeof v.fileName !== 'string' ||
      !isSafeVariantFileName(v.fileName) ||
      !v.fileName.startsWith(`variant-${id}-${name}.`) ||
      typeof v.mime !== 'string' ||
      typeof v.width !== 'number' ||
      v.width <= 0 ||
      typeof v.height !== 'number' ||
      v.height <= 0
    ) {
      continue;
    }
    const filePath = path.join(dir, v.fileName);
    if (!existsSync(filePath)) continue;
    out[name] = {
      fileName: v.fileName,
      mime: v.mime,
      width: Math.round(v.width),
      height: Math.round(v.height),
      byteSize: typeof v.byteSize === 'number' && v.byteSize > 0 ? v.byteSize : 0,
      ...(typeof v.blurRadius === 'number' && Number.isFinite(v.blurRadius) && v.blurRadius > 0
        ? { blurRadius: Math.round(v.blurRadius) }
        : {}),
      pipelineVersion:
        typeof v.pipelineVersion === 'number' && v.pipelineVersion > 0 ? v.pipelineVersion : 1,
      updatedAt: typeof v.updatedAt === 'number' && v.updatedAt > 0 ? v.updatedAt : Date.now(),
    };
    count += 1;
  }

  return count > 0 ? out : undefined;
}

function writeBinaryAtomic(target: string, bytes: Buffer): void {
  mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, bytes);
    try {
      renameSync(tmp, target);
      return;
    } catch {
      writeFileSync(target, bytes);
    }
  } finally {
    try {
      unlinkSync(tmp);
    } catch {
    }
  }
}

export function getWallpaperMeta(dir = wallpaperDir): WallpaperAssetMeta | null {
  const metaPath = metaFileFor(dir);
  if (!existsSync(metaPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(metaPath, 'utf8')) as Partial<WallpaperAssetMeta>;
    if (
      !parsed ||
      typeof parsed.id !== 'string' ||
      !/^[0-9a-f]{16}$/.test(parsed.id) ||
      typeof parsed.fileName !== 'string' ||
      !isSafeAssetFileName(parsed.fileName) ||
      typeof parsed.mime !== 'string'
    ) {
      return null;
    }
    const assetPath = path.join(dir, parsed.fileName);
    if (!existsSync(assetPath)) return null;
    const variants = sanitizeStoredVariants(parsed.id, parsed.variants, dir);
    return {
      id: parsed.id,
      fileName: parsed.fileName,
      originalName: typeof parsed.originalName === 'string' && parsed.originalName ? parsed.originalName : parsed.fileName,
      mime: parsed.mime,
      byteSize: typeof parsed.byteSize === 'number' && parsed.byteSize > 0 ? parsed.byteSize : 0,
      ...(typeof parsed.width === 'number' && parsed.width > 0 ? { width: parsed.width } : {}),
      ...(typeof parsed.height === 'number' && parsed.height > 0 ? { height: parsed.height } : {}),
      updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : Date.now(),
      ...(variants ? { variants } : {}),
    };
  } catch {
    return null;
  }
}

export function saveWallpaperCopy(
  bytes: Buffer,
  opts: { originalName?: string; width?: number; height?: number } = {},
  dir = wallpaperDir,
): WallpaperAssetMeta {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) {
    throw new WallpaperError(400, 'An image file body is required.');
  }
  if (bytes.length > WALLPAPER_MAX_BYTES) {
    throw new WallpaperError(413, 'Image exceeds the 25 MB limit.');
  }
  const detected = detectImageFormat(bytes);
  if (!detected) {
    throw new WallpaperError(
      415,
      'Unsupported image format. Please choose a PNG, JPG, WebP, GIF, AVIF, or BMP file.',
    );
  }

  const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 16);
  const fileName = `asset-${hash}${detected.ext}`;
  const targetPath = path.join(dir, fileName);

  mkdirSync(dir, { recursive: true });
  writeBinaryAtomic(targetPath, bytes);

  const parsedDims = parseImageDimensions(bytes, detected.mime);
  const width = parsedDims?.width ?? sanitizeDim(opts.width);
  const height = parsedDims?.height ?? sanitizeDim(opts.height);

  const prevMeta = getWallpaperMeta(dir);
  const preservedVariants = prevMeta && prevMeta.id === hash ? prevMeta.variants : undefined;

  const meta: WallpaperAssetMeta = {
    id: hash,
    fileName,
    originalName: sanitizeOriginalName(opts.originalName, detected.ext),
    mime: detected.mime,
    byteSize: bytes.byteLength,
    ...(width && height ? { width, height } : {}),
    updatedAt: Date.now(),
    ...(preservedVariants ? { variants: preservedVariants } : {}),
  };

  atomicWriteJson(metaFileFor(dir), meta);

  // Clean up any previous stored wallpaper copy & stale variant artifacts so harness storage stays tidy.
  const keepVariantFiles = new Set<string>(
    Object.values(preservedVariants ?? {}).map((entry) => entry.fileName),
  );
  try {
    for (const entry of readdirSync(dir)) {
      if (entry === fileName || entry === 'meta.json' || keepVariantFiles.has(entry)) continue;
      if (entry.startsWith('asset-') || entry.startsWith('variant-') || entry.endsWith('.tmp')) {
        rmSync(path.join(dir, entry), { force: true });
      }
    }
  } catch {
  }

  return meta;
}

export function saveWallpaperVariant(
  id: string,
  variant: WallpaperVariantName,
  bytes: Buffer,
  opts: { width?: number; height?: number; blurRadius?: number; pipelineVersion?: number } = {},
  dir = wallpaperDir,
): WallpaperAssetMeta {
  if (!/^[0-9a-f]{16}$/.test(id) || !isWallpaperVariantName(variant)) {
    throw new WallpaperError(400, 'Invalid wallpaper variant identifier.');
  }
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) {
    throw new WallpaperError(400, 'A variant image body is required.');
  }
  if (bytes.length > WALLPAPER_VARIANT_MAX_BYTES) {
    throw new WallpaperError(413, 'Variant image exceeds size limit.');
  }
  const detected = detectImageFormat(bytes);
  if (
    !detected ||
    (detected.mime !== 'image/webp' && detected.mime !== 'image/png' && detected.mime !== 'image/jpeg')
  ) {
    throw new WallpaperError(415, 'Variant must be WebP, PNG, or JPEG.');
  }

  const current = getWallpaperMeta(dir);
  if (!current || current.id !== id) {
    throw new WallpaperError(404, 'Stored wallpaper no longer matches this variant.');
  }

  const fileName = `variant-${id}-${variant}${detected.ext}`;
  const targetPath = path.join(dir, fileName);
  writeBinaryAtomic(targetPath, bytes);

  const parsedDims = parseImageDimensions(bytes, detected.mime);
  const width = parsedDims?.width ?? sanitizeDim(opts.width);
  const height = parsedDims?.height ?? sanitizeDim(opts.height);
  if (!width || !height) {
    throw new WallpaperError(400, 'Could not determine variant image dimensions.');
  }

  const prevEntry = current.variants?.[variant];
  if (prevEntry && prevEntry.fileName !== fileName) {
    try {
      rmSync(path.join(dir, prevEntry.fileName), { force: true });
    } catch {
    }
  }

  const blurRadius =
    typeof opts.blurRadius === 'number' && Number.isFinite(opts.blurRadius) && opts.blurRadius > 0
      ? Math.round(opts.blurRadius)
      : undefined;
  const pipelineVersion =
    typeof opts.pipelineVersion === 'number' &&
    Number.isFinite(opts.pipelineVersion) &&
    opts.pipelineVersion > 0
      ? Math.round(opts.pipelineVersion)
      : WALLPAPER_PIPELINE_VERSION;

  const variantMeta: WallpaperVariantMeta = {
    fileName,
    mime: detected.mime,
    width,
    height,
    byteSize: bytes.byteLength,
    ...(blurRadius !== undefined ? { blurRadius } : {}),
    pipelineVersion,
    updatedAt: Date.now(),
  };

  const nextMeta: WallpaperAssetMeta = {
    ...current,
    variants: {
      ...(current.variants ?? {}),
      [variant]: variantMeta,
    },
  };
  atomicWriteJson(metaFileFor(dir), nextMeta);
  return nextMeta;
}

export function readWallpaperVariant(
  id: string,
  variant: WallpaperVariantName,
  dir = wallpaperDir,
): { bytes: Buffer; meta: WallpaperVariantMeta } | null {
  if (!/^[0-9a-f]{16}$/.test(id) || !isWallpaperVariantName(variant)) return null;
  const meta = getWallpaperMeta(dir);
  if (!meta || meta.id !== id) return null;
  const variantMeta = meta.variants?.[variant];
  if (!variantMeta || !isSafeVariantFileName(variantMeta.fileName)) return null;
  try {
    const bytes = readFileSync(path.join(dir, variantMeta.fileName));
    return { bytes, meta: variantMeta };
  } catch {
    return null;
  }
}

export function readWallpaperAsset(
  id?: string,
  dir = wallpaperDir,
): { bytes: Buffer; meta: WallpaperAssetMeta } | null {
  if (id !== undefined && !/^[0-9a-f]{16}$/.test(id)) return null;
  const meta = getWallpaperMeta(dir);
  if (!meta) return null;
  if (id !== undefined && meta.id !== id) return null;
  try {
    const bytes = readFileSync(path.join(dir, meta.fileName));
    return { bytes, meta };
  } catch {
    return null;
  }
}

export function deleteWallpaperCopy(dir = wallpaperDir): boolean {
  if (!existsSync(dir)) return false;
  let removed = false;
  try {
    for (const entry of readdirSync(dir)) {
      if (
        entry === 'meta.json' ||
        entry.startsWith('asset-') ||
        entry.startsWith('variant-') ||
        entry.endsWith('.tmp')
      ) {
        rmSync(path.join(dir, entry), { force: true });
        removed = true;
      }
    }
  } catch {
  }
  return removed;
}
