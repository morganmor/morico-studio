import fs from 'node:fs';
import path from 'node:path';

type BrowserContext = import('playwright-core').BrowserContext;

export type BrowserChannel = 'chrome' | 'msedge' | 'chromium';

/**
 * Merges launch flags, combining repeated `--disable-features=` entries so the
 * browser does not silently drop one list for another.
 */
export function mergeLaunchArgs(...groups: string[][]): string[] {
  const merged: string[] = [];
  const flags = new Map<string, number>();
  const disabledFeatures = new Set<string>();

  for (const group of groups) {
    for (const raw of group) {
      const arg = raw.trim();
      if (!arg) continue;
      if (arg.startsWith('--disable-features=')) {
        for (const feature of arg.slice('--disable-features='.length).split(',')) {
          const clean = feature.trim();
          if (clean) disabledFeatures.add(clean);
        }
        if (!flags.has('--disable-features')) {
          flags.set('--disable-features', merged.length);
          merged.push('');
        }
        continue;
      }
      if (flags.has(arg)) continue;
      flags.set(arg, merged.length);
      merged.push(arg);
    }
  }

  if (disabledFeatures.size > 0) {
    const index = flags.get('--disable-features') ?? merged.length;
    merged[index] = `--disable-features=${[...disabledFeatures].join(',')}`;
  }
  return merged.filter(Boolean);
}

export function isTargetClosedError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return (
    /Target (page|context|browser)?,? ?(page|context|browser),? ?has been closed/i.test(message) ||
    /TargetClosedError/i.test(message) ||
    /has been closed/i.test(message) ||
    /Browser has been disconnected/i.test(message)
  );
}

export type StoredBrowserState = Awaited<ReturnType<BrowserContext['storageState']>>;

export function storageStateFileFor(profileDir: string, sessionId: string): string {
  const segment = sessionId.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 64) || 'default';
  return path.join(profileDir, segment, 'storageState.json');
}

/**
 * Reads a previously persisted storage state. Returns `undefined` ONLY when
 * no storage file exists yet; corrupt or unreadable files throw explicitly.
 */
export function readStorageStateFile(file: string): StoredBrowserState | undefined {
  if (!fs.existsSync(file)) return undefined;
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    throw new Error(
      `[BROWSER STORAGE ERROR]: Failed to read storageState at "${file}": ` +
        `${error instanceof Error ? error.message : String(error)}`,
    );
  }
  let parsed: Partial<StoredBrowserState>;
  try {
    parsed = JSON.parse(raw) as Partial<StoredBrowserState>;
  } catch (error) {
    throw new Error(
      `[BROWSER STORAGE ERROR]: Corrupt JSON in storageState at "${file}": ` +
        `${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!parsed || !Array.isArray(parsed.cookies) || (parsed.origins !== undefined && !Array.isArray(parsed.origins))) {
    throw new Error(
      `[BROWSER STORAGE ERROR]: Invalid schema in storageState at "${file}" (expected { cookies: [], origins: [] }).`,
    );
  }
  return { cookies: parsed.cookies, origins: parsed.origins ?? [] };
}

/**
 * Persists cookies + localStorage atomically. Throws explicitly on disk error
 * rather than silently returning false.
 */
export function writeStorageStateFile(file: string, state: StoredBrowserState): void {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(state), 'utf8');
    fs.renameSync(tmp, file);
  } catch (error) {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {
      // Ignore cleanup error on failed temp file; primary error is rethrown below.
    }
    throw new Error(
      `[BROWSER STORAGE ERROR]: Failed to write storageState to "${file}": ` +
        `${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
