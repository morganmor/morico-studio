import { mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

export interface AtomicWriteOps {
  mkdir: typeof mkdirSync;
  write: typeof writeFileSync;
  rename: typeof renameSync;
  unlink: typeof unlinkSync;
  sleep: (ms: number) => void;
}

const defaultOps: AtomicWriteOps = {
  mkdir: mkdirSync,
  write: writeFileSync,
  rename: renameSync,
  unlink: unlinkSync,
  sleep: () => undefined,
};

const DEFAULT_BACKOFF_MS = [30, 90, 220];
const writeQueues = new Map<string, Promise<void>>();
let tmpSeq = 0;

function nextTmpPath(file: string): string {
  tmpSeq = (tmpSeq + 1) % 1_000_000;
  return `${file}.${process.pid}.${Date.now()}.${tmpSeq}.tmp`;
}

export function atomicWriteJson(
  file: string,
  payload: unknown,
  opts: { ops?: Partial<AtomicWriteOps>; backoffMs?: number[]; pretty?: boolean } = {},
): void {
  const ops: AtomicWriteOps = { ...defaultOps, ...opts.ops };
  const data = `${opts.pretty ? JSON.stringify(payload, null, 2) : JSON.stringify(payload)}\n`;
  ops.mkdir(path.dirname(file), { recursive: true });

  const tmp = `${file}.tmp`;
  let lastError: unknown;
  let renameWorked = false;
  try {
    ops.write(tmp, data);
    try {
      ops.rename(tmp, file);
      renameWorked = true;
    } catch (error) {
      lastError = error;
    }
  } catch (error) {
    lastError = error;
  }

  if (!renameWorked) {
    try {
      ops.write(file, data);
    } catch {
      try {
        ops.unlink(tmp);
      } catch {
      }
      throw lastError ?? new Error(`atomicWriteJson failed for ${file}`);
    }
  }

  try {
    ops.unlink(tmp);
  } catch {
  }
}

export async function atomicWriteTextAsync(
  file: string,
  data: string,
  opts: { backoffMs?: number[] } = {},
): Promise<void> {
  const key = path.resolve(file);
  const prev = writeQueues.get(key) ?? Promise.resolve();
  const run = prev
    .catch(() => undefined)
    .then(() => performAtomicWriteTextAsync(file, data, opts));
  writeQueues.set(key, run);
  try {
    await run;
  } finally {
    if (writeQueues.get(key) === run) {
      writeQueues.delete(key);
    }
  }
}

async function performAtomicWriteTextAsync(
  file: string,
  data: string,
  opts: { backoffMs?: number[] } = {},
): Promise<void> {
  const backoff = opts.backoffMs ?? DEFAULT_BACKOFF_MS;
  await mkdir(path.dirname(file), { recursive: true });

  const tmp = nextTmpPath(file);
  let lastError: unknown;
  let renameWorked = false;
  try {
    await writeFile(tmp, data);
    for (const waitMs of backoff) {
      try {
        await rename(tmp, file);
        renameWorked = true;
        break;
      } catch (error) {
        lastError = error;
        await new Promise((resolve) => setTimeout(resolve, waitMs));
      }
    }
  } catch (error) {
    lastError = error;
  }

  if (!renameWorked) {
    try {
      await writeFile(file, data);
    } catch {
      try {
        await unlink(tmp);
      } catch {
      }
      throw lastError ?? new Error(`atomicWriteJsonAsync failed for ${file}`);
    }
  }

  try {
    await unlink(tmp);
  } catch {
  }
}

export async function atomicWriteJsonAsync(
  file: string,
  payload: unknown,
  opts: { backoffMs?: number[]; pretty?: boolean } = {},
): Promise<void> {
  const body = `${opts.pretty ? JSON.stringify(payload, null, 2) : JSON.stringify(payload)}\n`;
  await atomicWriteTextAsync(file, body, opts);
}
