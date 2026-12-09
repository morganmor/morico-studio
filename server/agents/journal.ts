import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { open as openFileAsync, type FileHandle } from 'node:fs/promises';
import path from 'node:path';

import { atomicReplaceViaTmpAsync, enqueueFileWrite } from '../atomicWrite.js';
import { jobsDir } from '../paths.js';
import type { ToolImage } from './tools/index.js';

const JOBS_DIR = jobsDir;

const MAX_RUNS_PER_SESSION = 10;
const MAX_TOTAL_RUNS = 500;
const HEADER_PROBE_BYTES = 4096;
const STREAM_COPY_CHUNK_BYTES = 1024 * 1024;
const CALLS_KEY_MARKER = ',"calls":[';
const TAIL_CLOSE = ']}\n';
const TAIL_CLOSE_BYTES = Buffer.from(TAIL_CLOSE, 'utf8');

export type RunStatus = 'running' | 'completed' | 'errored' | 'aborted' | 'crashed';

export interface CallRecord {
  callId: string;
  wireName: string;
  argsKey: string;
  status: 'executed' | 'replayed';
  ok: boolean;
  text: string;
  diff?: string;
  images?: ToolImage[];
  durationMs: number;
}

export interface JobRecord {
  id: string;
  sessionId: string | undefined;
  providerId: string;
  model: string;
  agentMode: boolean;
  webAccess: boolean;
  status: RunStatus;
  startedAt: number;
  endedAt: number | null;
  calls: CallRecord[];
  replaySeq: number;
}

export interface RunSummary {
  id: string;
  sessionId: string | undefined;
  providerId: string;
  model: string;
  agentMode: boolean;
  webAccess: boolean;
  status: RunStatus;
  startedAt: number;
  endedAt: number | null;
  callCount: number;
}

function isRecord(value: unknown): value is JobRecord {
  const record = value as JobRecord;
  return (
    typeof record?.id === 'string' &&
    typeof record?.providerId === 'string' &&
    typeof record?.model === 'string' &&
    typeof record?.agentMode === 'boolean' &&
    (record?.webAccess === undefined || typeof record?.webAccess === 'boolean') &&
    (record?.status === 'running' ||
      record?.status === 'completed' ||
      record?.status === 'errored' ||
      record?.status === 'aborted' ||
      record?.status === 'crashed') &&
    typeof record?.startedAt === 'number' &&
    Array.isArray(record?.calls)
  );
}

function recordFile(runId: string): string {
  return path.join(JOBS_DIR, `${runIdSafe(runId)}.json`);
}

export function idempotencyKey(runId: string, wireName: string, argsKey: string): string {
  return `${runId}|${wireName}|${argsKey}`;
}

export function normalizeArgsKey(rawArgs: string): string {
  let normalized = rawArgs.trim();
  try {
    const parsed = JSON.parse(normalized) as unknown;
    if (parsed && typeof parsed === 'object') {
      normalized = JSON.stringify(parsed, Object.keys(parsed as Record<string, unknown>).sort());
    }
  } catch {
    normalized = normalized.slice(0, 300);
  }
  return normalized;
}

function hashKey(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}

const runContext = new AsyncLocalStorage<RunContext>();

interface RunContext {
  record: JobRecord | null;
  replay: Map<string, CallRecord> | null;
  replayRunId: string | null;
}

export function withRun<T>(
  runId: string,
  resumeFrom: string | undefined,
  work: () => T,
): T {
  const record = store.load(runId);
  let replay: Map<string, CallRecord> | null;
  let replayRunId: string | null;
  replay = null;
  replayRunId = null;
  if (resumeFrom) {
    const predecessor = store.load(resumeFrom);
    if (predecessor && predecessor.calls.length > 0) {
      replay = new Map();
      for (const call of predecessor.calls) {
        replay.set(hashKey(idempotencyKey(predecessor.id, call.wireName, call.argsKey)), call);
      }
      replayRunId = predecessor.id;
    }
  }
  return runContext.run({ record, replay, replayRunId }, work);
}

function currentRun(): RunContext | null {
  return runContext.getStore() ?? null;
}

/**
 * Fixed-width RFC 8259 valid JSON mutable header block (exact 98 UTF-8 bytes)
 * placed right before `,"calls":[...]` so `status`, `endedAt`, `replaySeq`, and
 * `callCount` can ALWAYS be patched in-place at `mutableOffset` with a 98-byte
 * `r+` write — zero full-file rewrites even on 30+ MB job journals.
 */
function formatMutableHeaderBlock(
  status: RunStatus,
  endedAt: number | null,
  replaySeq: number,
  callCount: number,
): string {
  const statusToken = JSON.stringify(status).padEnd(12, ' ');
  const endedToken = (endedAt === null ? 'null' : String(Math.trunc(endedAt))).padEnd(16, ' ');
  const replayToken = String(Math.max(0, Math.trunc(replaySeq))).padEnd(12, ' ');
  const countToken = String(Math.max(0, Math.trunc(callCount))).padEnd(12, ' ');
  return `"status":${statusToken},"endedAt":${endedToken},"replaySeq":${replayToken},"callCount":${countToken}`;
}

const MUTABLE_BLOCK_BYTE_LENGTH = Buffer.byteLength(
  formatMutableHeaderBlock('running', null, 0, 0),
  'utf8',
);

function buildImmutableHeaderPrefix(meta: {
  id: string;
  sessionId: string | undefined;
  providerId: string;
  model: string;
  agentMode: boolean;
  webAccess: boolean;
  startedAt: number;
}): string {
  return (
    `{"id":${JSON.stringify(meta.id)},` +
    (meta.sessionId !== undefined ? `"sessionId":${JSON.stringify(meta.sessionId)},` : '') +
    `"providerId":${JSON.stringify(meta.providerId)},` +
    `"model":${JSON.stringify(meta.model)},` +
    `"agentMode":${meta.agentMode ? 'true' : 'false'},` +
    `"webAccess":${meta.webAccess ? 'true' : 'false'},` +
    `"startedAt":${Math.trunc(meta.startedAt)},`
  );
}

interface RunJournalCursor {
  mutableOffset: number;
  closeOffset: number;
  callCount: number;
}

interface ParsedFastHeader {
  summary: RunSummary;
  replaySeq: number;
  mutableOffset: number;
  callsMarkerOffset: number;
  isPaddedMutable: boolean;
}

function readFastHeaderSync(file: string): ParsedFastHeader | null {
  if (!existsSync(file)) return null;
  let fd: number | null = null;
  try {
    fd = openSync(file, 'r');
    const probe = Buffer.alloc(HEADER_PROBE_BYTES);
    const bytesRead = readSync(fd, probe, 0, HEADER_PROBE_BYTES, 0);
    if (bytesRead < 20) return null;
    const headStr = probe.toString('utf8', 0, bytesRead);
    const markerCharIdx = headStr.indexOf(CALLS_KEY_MARKER);
    if (markerCharIdx < 0) return null;

    const headerPrefixStr = headStr.slice(0, markerCharIdx);
    const callsMarkerOffset = Buffer.byteLength(headerPrefixStr, 'utf8');
    const parsed = JSON.parse(`${headerPrefixStr}}`) as {
      id?: unknown;
      sessionId?: unknown;
      providerId?: unknown;
      model?: unknown;
      agentMode?: unknown;
      webAccess?: unknown;
      status?: unknown;
      startedAt?: unknown;
      endedAt?: unknown;
      replaySeq?: unknown;
      callCount?: unknown;
    };
    if (
      typeof parsed.id !== 'string' ||
      typeof parsed.providerId !== 'string' ||
      typeof parsed.model !== 'string' ||
      typeof parsed.agentMode !== 'boolean' ||
      typeof parsed.startedAt !== 'number'
    ) {
      return null;
    }
    const status = parsed.status;
    if (
      status !== 'running' &&
      status !== 'completed' &&
      status !== 'errored' &&
      status !== 'aborted' &&
      status !== 'crashed'
    ) {
      return null;
    }

    const statusKeyIdx = headerPrefixStr.indexOf('"status":');
    const mutableOffset = statusKeyIdx >= 0 ? Buffer.byteLength(headerPrefixStr.slice(0, statusKeyIdx), 'utf8') : -1;
    const isPaddedMutable =
      mutableOffset >= 0 &&
      typeof parsed.callCount === 'number' &&
      callsMarkerOffset - mutableOffset === MUTABLE_BLOCK_BYTE_LENGTH;

    return {
      summary: {
        id: parsed.id,
        sessionId: typeof parsed.sessionId === 'string' ? parsed.sessionId : undefined,
        providerId: parsed.providerId,
        model: parsed.model,
        agentMode: parsed.agentMode,
        webAccess: parsed.webAccess === true,
        status,
        startedAt: parsed.startedAt,
        endedAt: typeof parsed.endedAt === 'number' ? parsed.endedAt : null,
        callCount: typeof parsed.callCount === 'number' && parsed.callCount >= 0 ? parsed.callCount : 0,
      },
      replaySeq: typeof parsed.replaySeq === 'number' ? parsed.replaySeq : 0,
      mutableOffset,
      callsMarkerOffset,
      isPaddedMutable,
    };
  } catch (error) {
    console.error(`[journal] Failed to read header from ${file}:`, error);
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
      }
    }
  }
}

class JobStore {
  /** Holds ONLY currently running jobs so multi-megabyte completed runs are never leaked in RAM. */
  private readonly activeRecords = new Map<string, JobRecord>();
  /** Holds recently ended jobs ONLY until their async disk tail/header flush finishes (<1ms). */
  private readonly flushingRecords = new Map<string, JobRecord>();
  private readonly tailCursors = new Map<string, RunJournalCursor>();
  private readonly pendingWrites = new Map<string, Promise<void>>();

  private writeInitialSync(record: JobRecord): void {
    const safeId = runIdSafe(record.id);
    const file = recordFile(safeId);
    mkdirSync(JOBS_DIR, { recursive: true });
    const prefix = buildImmutableHeaderPrefix(record);
    const mutableOffset = Buffer.byteLength(prefix, 'utf8');
    const mutable = formatMutableHeaderBlock(record.status, record.endedAt, record.replaySeq, record.calls.length);
    const callsSerialized =
      record.calls.length > 0 ? record.calls.map((c) => JSON.stringify(c)).join(',') : '';
    const full = Buffer.from(`${prefix}${mutable}${CALLS_KEY_MARKER}${callsSerialized}${TAIL_CLOSE}`, 'utf8');

    const fd = openSync(file, 'w');
    try {
      writeSync(fd, full, 0, full.length, 0);
    } finally {
      closeSync(fd);
    }
    this.tailCursors.set(safeId, {
      mutableOffset,
      closeOffset: full.length - TAIL_CLOSE_BYTES.length,
      callCount: record.calls.length,
    });
  }

  private enqueueRunMutation(safeId: string, task: () => Promise<void>): void {
    const file = recordFile(safeId);
    const run = enqueueFileWrite(file, task).catch((error) => {
      console.error(`[journal] Persistence failed for run "${safeId}":`, error);
    });
    const tracked = run.finally(() => {
      if (this.pendingWrites.get(safeId) === tracked) {
        this.pendingWrites.delete(safeId);
        if (!this.activeRecords.has(safeId)) {
          this.flushingRecords.delete(safeId);
        }
      }
    });
    this.pendingWrites.set(safeId, tracked);
  }

  private async resolveCursorOnDisk(fh: FileHandle, file: string, safeId: string): Promise<RunJournalCursor> {
    const existing = this.tailCursors.get(safeId);
    const stats = await fh.stat();
    if (existing && existing.closeOffset + TAIL_CLOSE_BYTES.length === stats.size) {
      const tailProbe = Buffer.alloc(TAIL_CLOSE_BYTES.length);
      const { bytesRead } = await fh.read(tailProbe, 0, TAIL_CLOSE_BYTES.length, existing.closeOffset);
      if (bytesRead === TAIL_CLOSE_BYTES.length && Buffer.compare(tailProbe, TAIL_CLOSE_BYTES) === 0) {
        return existing;
      }
    }

    // Recover cursor directly from the header (first 4 KB) + tail sentinel (last 3 bytes) without reading the body!
    if (stats.size < 20) {
      throw new Error(`Job file too small (${stats.size} bytes): ${file}`);
    }
    const headBuf = Buffer.alloc(Math.min(stats.size, HEADER_PROBE_BYTES));
    const headRes = await fh.read(headBuf, 0, headBuf.length, 0);
    const headStr = headBuf.toString('utf8', 0, headRes.bytesRead);
    const markerIdx = headStr.indexOf(CALLS_KEY_MARKER);
    if (markerIdx < 0) {
      throw new Error(`Missing "${CALLS_KEY_MARKER}" marker in ${file}`);
    }
    const headerPrefixStr = headStr.slice(0, markerIdx);
    const statusIdx = headerPrefixStr.indexOf('"status":');
    const callsMarkerOffset = Buffer.byteLength(headerPrefixStr, 'utf8');
    const mutableOffset = statusIdx >= 0 ? Buffer.byteLength(headerPrefixStr.slice(0, statusIdx), 'utf8') : -1;
    if (mutableOffset < 0 || callsMarkerOffset - mutableOffset !== MUTABLE_BLOCK_BYTE_LENGTH) {
      throw new Error(`Job file header in ${file} is not in padded in-place layout`);
    }
    const parsedHeader = JSON.parse(`${headerPrefixStr}}`) as { callCount?: unknown };
    const tailProbe = Buffer.alloc(TAIL_CLOSE_BYTES.length);
    const closeOffset = stats.size - TAIL_CLOSE_BYTES.length;
    const tailRes = await fh.read(tailProbe, 0, TAIL_CLOSE_BYTES.length, closeOffset);
    if (tailRes.bytesRead !== TAIL_CLOSE_BYTES.length || Buffer.compare(tailProbe, TAIL_CLOSE_BYTES) !== 0) {
      throw new Error(`Job file tail sentinel mismatch in ${file}`);
    }
    const recovered: RunJournalCursor = {
      mutableOffset,
      closeOffset,
      callCount: typeof parsedHeader.callCount === 'number' && parsedHeader.callCount >= 0 ? parsedHeader.callCount : 0,
    };
    this.tailCursors.set(safeId, recovered);
    return recovered;
  }

  private appendCallIncremental(
    safeId: string,
    stored: CallRecord,
    snapshotMeta: { status: RunStatus; endedAt: number | null; replaySeq: number },
  ): void {
    const file = recordFile(safeId);
    this.enqueueRunMutation(safeId, async () => {
      const fh = await openFileAsync(file, 'r+');
      try {
        const cursor = await this.resolveCursorOnDisk(fh, file, safeId);
        const prefix = cursor.callCount === 0 ? '' : ',';
        const tailPayload = Buffer.from(`${prefix}${JSON.stringify(stored)}${TAIL_CLOSE}`, 'utf8');
        await fh.write(tailPayload, 0, tailPayload.length, cursor.closeOffset);
        await fh.truncate(cursor.closeOffset + tailPayload.length);

        const nextCount = cursor.callCount + 1;
        const headerPatch = Buffer.from(
          formatMutableHeaderBlock(snapshotMeta.status, snapshotMeta.endedAt, snapshotMeta.replaySeq, nextCount),
          'utf8',
        );
        await fh.write(headerPatch, 0, headerPatch.length, cursor.mutableOffset);

        this.tailCursors.set(safeId, {
          mutableOffset: cursor.mutableOffset,
          closeOffset: cursor.closeOffset + tailPayload.length - TAIL_CLOSE_BYTES.length,
          callCount: nextCount,
        });
      } finally {
        await fh.close();
      }
    });
  }

  private patchFinalHeaderInPlaceAsync(
    safeId: string,
    finalMeta: { status: RunStatus; endedAt: number | null; replaySeq: number; callCount: number },
  ): void {
    const file = recordFile(safeId);
    this.enqueueRunMutation(safeId, async () => {
      let fh: FileHandle | null = null;
      try {
        fh = await openFileAsync(file, 'r+');
        const cursor = await this.resolveCursorOnDisk(fh, file, safeId);
        const effectiveCount = Math.max(cursor.callCount, finalMeta.callCount);
        const headerPatch = Buffer.from(
          formatMutableHeaderBlock(finalMeta.status, finalMeta.endedAt, finalMeta.replaySeq, effectiveCount),
          'utf8',
        );
        await fh.write(headerPatch, 0, headerPatch.length, cursor.mutableOffset);
      } finally {
        this.tailCursors.delete(safeId);
        if (fh) await fh.close();
      }
    });
  }

  async flush(): Promise<void> {
    while (this.pendingWrites.size > 0) {
      await Promise.allSettled([...this.pendingWrites.values()]);
    }
  }

  load(runId: string): JobRecord | null {
    const safeId = runIdSafe(runId);
    const active = this.activeRecords.get(safeId) ?? this.flushingRecords.get(safeId);
    if (active) return active;
    try {
      const file = recordFile(safeId);
      if (!existsSync(file)) return null;
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
      if (!isRecord(parsed)) return null;
      // Do NOT retain multi-megabyte completed runs in memory after loading on demand.
      if (parsed.status === 'running') {
        this.activeRecords.set(safeId, parsed);
      }
      return parsed;
    } catch (error) {
      console.error(`[journal] Failed to load run "${safeId}":`, error);
      return null;
    }
  }

  start(input: {
    runId: string;
    sessionId: string | undefined;
    providerId: string;
    model: string;
    agentMode: boolean;
    webAccess?: boolean;
  }): void {
    if (!input.agentMode) return;
    const safeId = runIdSafe(input.runId);
    const record: JobRecord = {
      id: input.runId,
      sessionId: input.sessionId,
      providerId: input.providerId,
      model: input.model,
      agentMode: true,
      webAccess: input.webAccess === true,
      status: 'running',
      startedAt: Date.now(),
      endedAt: null,
      calls: [],
      replaySeq: 0,
    };
    this.activeRecords.set(safeId, record);
    try {
      this.writeInitialSync(record);
    } catch (error) {
      console.error(`[journal] Initial header write failed for "${safeId}":`, error);
    }
    this.sweep(input.sessionId);
  }

  end(runId: string, outcome: 'completed' | 'error' | 'aborted'): void {
    const safeId = runIdSafe(runId);
    const record = this.activeRecords.get(safeId);
    if (!record) return;
    record.status = outcome === 'error' ? 'errored' : outcome;
    record.endedAt = Date.now();
    this.activeRecords.delete(safeId);
    this.flushingRecords.set(safeId, record);
    this.patchFinalHeaderInPlaceAsync(safeId, {
      status: record.status,
      endedAt: record.endedAt,
      replaySeq: record.replaySeq,
      callCount: record.calls.length,
    });
  }

  lookupReplay(wireName: string, argsKey: string): CallRecord | null {
    const ctx = currentRun();
    if (!ctx || !ctx.replay || !ctx.replayRunId) return null;
    if (!wireName.startsWith('agent__')) return null;
    return ctx.replay.get(hashKey(idempotencyKey(ctx.replayRunId, wireName, argsKey))) ?? null;
  }

  recordCall(call: {
    callId: string | undefined;
    wireName: string;
    rawArgs: string;
    ok: boolean;
    text: string;
    diff?: string;
    images?: ToolImage[];
    durationMs: number;
  }): string {
    const ctx = currentRun();
    if (!ctx || !ctx.record) return call.callId || `replay:nominal:${nextSeq()}`;
    const record = ctx.record;
    const safeId = runIdSafe(record.id);
    const stored: CallRecord = {
      callId: call.callId || `replay:${record.id}:${(record.replaySeq += 1)}`,
      wireName: call.wireName,
      argsKey: normalizeArgsKey(call.rawArgs),
      status: 'executed',
      ok: call.ok,
      text: call.text,
      ...(call.diff ? { diff: call.diff } : {}),
      ...(call.images?.length ? { images: call.images } : {}),
      durationMs: call.durationMs,
    };
    record.calls.push(stored);
    this.appendCallIncremental(safeId, stored, {
      status: record.status,
      endedAt: record.endedAt,
      replaySeq: record.replaySeq,
    });
    return stored.callId;
  }

  private markCrashedOnDiskSyncOrStream(file: string, header: ParsedFastHeader, crashedAt: number): void {
    if (header.isPaddedMutable && header.mutableOffset >= 0) {
      // 98-byte in-place header patch — zero full rewrite!
      const patch = Buffer.from(
        formatMutableHeaderBlock('crashed', crashedAt, header.replaySeq, header.summary.callCount),
        'utf8',
      );
      const fd = openSync(file, 'r+');
      try {
        writeSync(fd, patch, 0, patch.length, header.mutableOffset);
      } finally {
        closeSync(fd);
      }
      return;
    }

    // Legacy unpadded running file from before fixed-width headers: stream-copy raw `"calls":[...]`
    // bytes in 1 MB chunks without ever parsing or stringifying the multi-MB calls array!
    const prefix = buildImmutableHeaderPrefix(header.summary);
    const mutable = formatMutableHeaderBlock('crashed', crashedAt, header.replaySeq, header.summary.callCount);
    void atomicReplaceViaTmpAsync(file, async (tmpPath) => {
      const src = await openFileAsync(file, 'r');
      const dst = await openFileAsync(tmpPath, 'w');
      try {
        const newHead = Buffer.from(`${prefix}${mutable}`, 'utf8');
        await dst.write(newHead, 0, newHead.length, null);
        const chunk = Buffer.allocUnsafe(STREAM_COPY_CHUNK_BYTES);
        let pos = header.callsMarkerOffset;
        while (true) {
          const { bytesRead } = await src.read(chunk, 0, chunk.length, pos);
          if (bytesRead <= 0) break;
          let written = 0;
          while (written < bytesRead) {
            const w = await dst.write(chunk, written, bytesRead - written, null);
            if (w.bytesWritten <= 0) throw new Error(`Short write while migrating crashed job ${file}`);
            written += w.bytesWritten;
          }
          pos += bytesRead;
        }
      } finally {
        await dst.close();
        await src.close();
      }
    }).catch((error) => {
      console.error(`[journal] Failed to migrate crashed legacy job ${file}:`, error);
    });
  }

  sweepCrashed(): RunSummary[] {
    const crashed: RunSummary[] = [];
    try {
      mkdirSync(JOBS_DIR, { recursive: true });
      const now = Date.now();
      for (const entry of readdirSync(JOBS_DIR)) {
        if (!entry.endsWith('.json')) continue;
        const safeId = entry.slice(0, -'.json'.length);
        if (this.activeRecords.has(safeId)) continue;
        const file = path.join(JOBS_DIR, entry);
        const fast = readFastHeaderSync(file);
        if (!fast || fast.summary.status !== 'running') continue;
        this.markCrashedOnDiskSyncOrStream(file, fast, now);
        crashed.push({
          ...fast.summary,
          status: 'crashed',
          endedAt: now,
        });
      }
    } catch (error) {
      console.error('[journal] boot sweep failed:', error);
    }
    return crashed;
  }

  listBySession(sessionId: string | undefined, limit = 50): RunSummary[] {
    const runs: RunSummary[] = [];
    const seenIds = new Set<string>();
    for (const active of this.activeRecords.values()) {
      if (sessionId !== undefined && active.sessionId !== sessionId) continue;
      seenIds.add(runIdSafe(active.id));
      runs.push(toSummary(active));
    }
    for (const flushing of this.flushingRecords.values()) {
      const safe = runIdSafe(flushing.id);
      if (seenIds.has(safe)) continue;
      if (sessionId !== undefined && flushing.sessionId !== sessionId) continue;
      seenIds.add(safe);
      runs.push(toSummary(flushing));
    }
    try {
      if (!existsSync(JOBS_DIR)) return runs.sort((a, b) => b.startedAt - a.startedAt).slice(0, limit);
      for (const entry of readdirSync(JOBS_DIR)) {
        if (!entry.endsWith('.json')) continue;
        const safeId = entry.slice(0, -'.json'.length);
        if (seenIds.has(safeId)) continue;
        const fast = readFastHeaderSync(path.join(JOBS_DIR, entry));
        if (!fast) continue;
        if (sessionId !== undefined && fast.summary.sessionId !== sessionId) continue;
        runs.push(fast.summary);
      }
    } catch (error) {
      console.error('[journal] listBySession failed:', error);
    }
    return runs.sort((a, b) => b.startedAt - a.startedAt).slice(0, limit);
  }

  getRun(runId: string): JobRecord | null {
    return this.load(runId);
  }

  private sweep(sessionId: string | undefined): void {
    try {
      if (!existsSync(JOBS_DIR)) return;
      const files = readdirSync(JOBS_DIR).filter((entry) => entry.endsWith('.json'));
      if (files.length <= MAX_RUNS_PER_SESSION && files.length <= MAX_TOTAL_RUNS) return;
      const summaries: Array<{ safeId: string; summary: RunSummary }> = [];
      for (const entry of files) {
        const safeId = entry.slice(0, -'.json'.length);
        const active = this.activeRecords.get(safeId) ?? this.flushingRecords.get(safeId);
        if (active) {
          summaries.push({ safeId, summary: toSummary(active) });
          continue;
        }
        const fast = readFastHeaderSync(path.join(JOBS_DIR, entry));
        if (fast) {
          summaries.push({ safeId, summary: fast.summary });
        }
      }
      summaries.sort((a, b) => b.summary.startedAt - a.summary.startedAt);
      const bySession = new Map<string, number>();
      let kept = 0;
      for (const { safeId, summary } of summaries) {
        const terminal = summary.status !== 'running';
        if (!terminal) {
          kept += 1;
          continue;
        }
        const key = summary.sessionId ?? '_none';
        const count = (bySession.get(key) ?? 0) + 1;
        if (kept >= MAX_TOTAL_RUNS || (sessionId !== undefined && key === sessionId && count > MAX_RUNS_PER_SESSION)) {
          this.deleteRecord(safeId);
          continue;
        }
        bySession.set(key, count);
        kept += 1;
      }
    } catch (error) {
      console.error('[journal] sweep failed:', error);
    }
  }

  private deleteRecord(runId: string): void {
    const safeId = runIdSafe(runId);
    this.tailCursors.delete(safeId);
    try {
      const file = recordFile(safeId);
      if (existsSync(file)) unlinkSync(file);
    } catch (error) {
      console.error(`[journal] Failed to delete job "${safeId}":`, error);
    }
  }
}

function runIdSafe(runId: string): string {
  return runId.replace(/[^a-zA-Z0-9_-]/g, '_');
}

function nextSeq(): number {
  return Date.now();
}

function toSummary(record: JobRecord): RunSummary {
  return {
    id: record.id,
    sessionId: record.sessionId,
    providerId: record.providerId,
    model: record.model,
    agentMode: record.agentMode,
    webAccess: record.webAccess === true,
    status: record.status,
    startedAt: record.startedAt,
    endedAt: record.endedAt,
    callCount: record.calls.length,
  };
}

const store = new JobStore();
export const jobStore = store;

export function startRun(input: {
  runId: string;
  sessionId: string | undefined;
  providerId: string;
  model: string;
  agentMode: boolean;
  webAccess?: boolean;
}): void {
  store.start(input);
}

export function listRuns(sessionId: string | undefined, limit?: number): RunSummary[] {
  return store.listBySession(sessionId, limit);
}

export function readRun(runId: string): JobRecord | null {
  return store.getRun(runId);
}

export function sweepCrashedRuns(): RunSummary[] {
  return store.sweepCrashed();
}

export function endRun(runId: string, outcome: 'completed' | 'error' | 'aborted'): void {
  store.end(runId, outcome);
}

export function flushRunJournal(): Promise<void> {
  return store.flush();
}
