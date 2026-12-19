import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { atomicWriteJson } from '../atomicWrite.js';
import { readStateDir } from '../paths.js';
import { addonsSrcRoot, getActiveWorkspace, listWorkspaces } from './workspace.js';
import { clearVisionPolicy, revokeImageRead, visionPolicyFor } from './tools/vision-policy.js';



const STORE_DIR = readStateDir;

export interface ReadEntry {
  
  hash: string;
  
  mtime: number;
  
  gRev: number;
  
  fromLine: number;
  toLine: number;
  
  intervals?: LineInterval[];
  
  rev: number;
  
  lastOp: 'read' | 'write';
}

export interface LineInterval {
  from: number;
  to: number;
}


export function mergeLineIntervals(intervals: LineInterval[]): LineInterval[] {
  const valid = intervals.filter((iv) => Number.isFinite(iv.from) && Number.isFinite(iv.to) && iv.to >= iv.from);
  if (valid.length <= 1) return valid.map((i) => ({ ...i }));
  const sorted = [...valid].sort((a, b) => a.from - b.from || a.to - b.to);
  const merged: LineInterval[] = [{ ...sorted[0] }];
  for (let i = 1; i < sorted.length; i += 1) {
    const prev = merged[merged.length - 1];
    const curr = sorted[i];
    if (curr.from <= prev.to + 1) {
      prev.to = Math.max(prev.to, curr.to);
    } else {
      merged.push({ ...curr });
    }
  }
  return merged;
}


export function subtractLineIntervals(
  base: LineInterval[],
  toRemove: LineInterval[],
): LineInterval[] {
  const mergedRemove = mergeLineIntervals(toRemove);
  if (mergedRemove.length === 0) return mergeLineIntervals(base);
  let current = mergeLineIntervals(base);
  for (const rem of mergedRemove) {
    const next: LineInterval[] = [];
    for (const iv of current) {
      if (rem.to < iv.from || rem.from > iv.to) {
        next.push(iv);
        continue;
      }
      if (rem.from > iv.from) {
        next.push({ from: iv.from, to: rem.from - 1 });
      }
      if (rem.to < iv.to) {
        next.push({ from: rem.to + 1, to: iv.to });
      }
    }
    current = next;
    if (current.length === 0) break;
  }
  return current;
}


export function isRangeCoveredByReadEntry(
  entry: { fromLine: number; toLine: number; intervals?: LineInterval[] } | undefined,
  targetFrom: number,
  targetTo: number = targetFrom,
): boolean {
  if (!entry) return false;
  if (entry.toLine >= Number.MAX_SAFE_INTEGER) return true;
  if (Array.isArray(entry.intervals) && entry.intervals.length > 0) {
    return entry.intervals.some((iv) => targetFrom >= iv.from && targetTo <= iv.to);
  }
  return targetFrom >= entry.fromLine && targetTo <= entry.toLine;
}


export function isInsertionPointCovered(
  entry: { fromLine: number; toLine: number; intervals?: LineInterval[] } | undefined,
  insertAt: number,
): boolean {
  if (!entry) return false;
  if (entry.toLine >= Number.MAX_SAFE_INTEGER) return true;
  if (Array.isArray(entry.intervals) && entry.intervals.length > 0) {
    return entry.intervals.some((iv) => insertAt >= iv.from && insertAt <= iv.to + 1);
  }
  return insertAt >= entry.fromLine && insertAt <= entry.toLine + 1;
}


export function shiftIntervalsForEdit(
  existing: LineInterval[] | undefined,
  fallbackFrom: number,
  fallbackTo: number,
  editStartLine: number,
  oldSpanLines: number,
  newSpanLines: number,
): LineInterval[] {
  const base: LineInterval[] =
    existing && existing.length > 0 ? existing.map((i) => ({ ...i })) : [{ from: fallbackFrom, to: fallbackTo }];
  const delta = newSpanLines - oldSpanLines;
  const editEndOld = editStartLine + Math.max(oldSpanLines, 1) - 1;
  const editEndNew = editStartLine + Math.max(newSpanLines, 1) - 1;

  const shifted: LineInterval[] = [];
  for (const iv of base) {
    if (iv.to >= Number.MAX_SAFE_INTEGER) {
      continue;
    }
    if (iv.to < editStartLine) {
      shifted.push({ ...iv });
    } else if (iv.from > editEndOld) {
      shifted.push({
        from: Math.max(1, iv.from + delta),
        to: Math.max(1, iv.to + delta),
      });
    } else {
      shifted.push({
        from: Math.min(iv.from, editStartLine),
        to: Math.max(editEndNew, iv.to + delta),
      });
    }
  }
  shifted.push({ from: editStartLine, to: Math.max(editStartLine, editEndNew) });
  return mergeLineIntervals(shifted);
}


export function formatReadIntervals(
  entry: { fromLine: number; toLine: number; intervals?: LineInterval[] },
): string {
  if (entry.toLine >= Number.MAX_SAFE_INTEGER) return 'all lines';
  if (Array.isArray(entry.intervals) && entry.intervals.length > 0) {
    return entry.intervals.map((iv) => `${iv.from}–${iv.to}`).join(', ');
  }
  return `${entry.fromLine}–${entry.toLine}`;
}


function parseIntervals(
  raw: unknown,
  fallbackFrom: number,
  fallbackTo: number,
): LineInterval[] {
  if (Array.isArray(raw)) {
    const parsed = raw
      .filter((iv): iv is Record<string, unknown> => !!iv && typeof iv === 'object')
      .map((iv) => ({
        from: typeof iv.from === 'number' && Number.isFinite(iv.from) ? Math.trunc(iv.from) : NaN,
        to: typeof iv.to === 'number' && Number.isFinite(iv.to) ? Math.trunc(iv.to) : NaN,
      }))
      .filter((iv) => iv.to >= iv.from && iv.from >= 1);
    if (parsed.length > 0) return mergeLineIntervals(parsed);
  }
  return [{ from: fallbackFrom, to: fallbackTo }];
}


const sessions = new Map<string, Map<string, ReadEntry>>();
const loaded = new Set<string>();

export interface ReceiptEditShift {
  startLine: number;
  oldSpanLines: number;
  newSpanLines: number;
}

export interface ReceiptContribution {
  kind: 'read' | 'write';
  absolute: string;
  hash: string;
  mtime: number;
  gRev: number;
  intervals?: LineInterval[];
  fullFile?: boolean;
  editShift?: ReceiptEditShift;
  rev: number;
}

export interface ToolCallReceiptRecord {
  toolCallId: string;
  at: number;
  contributions: ReceiptContribution[];
  structuralPaths?: string[];
  imagePaths?: string[];
}

const LEGACY_BASELINE_ID = '__legacy_baseline__';
const toolCallContext = new AsyncLocalStorage<string | undefined>();
const receiptStores = new Map<string, ToolCallReceiptRecord[]>();
const batchDepth = new Map<string, number>();
const batchDirtySessions = new Set<string>();
const batchDirtyReceipts = new Set<string>();

export function withToolCallReceiptContext<T>(toolCallId: string | undefined, fn: () => T): T {
  const trimmed = typeof toolCallId === 'string' && toolCallId.trim() ? toolCallId.trim() : undefined;
  return toolCallContext.run(trimmed, fn);
}

export function currentReceiptToolCallId(): string | undefined {
  return toolCallContext.getStore();
}

export function withBatchedReadPersistence<T>(session: string | undefined, fn: () => T): T {
  if (!session) return fn();
  const prev = batchDepth.get(session) ?? 0;
  batchDepth.set(session, prev + 1);
  try {
    return fn();
  } finally {
    const next = (batchDepth.get(session) ?? 1) - 1;
    if (next <= 0) {
      batchDepth.delete(session);
      if (batchDirtySessions.delete(session)) persistImmediate(session);
      if (batchDirtyReceipts.delete(session)) persistReceiptsImmediate(session);
    } else {
      batchDepth.set(session, next);
    }
  }
}

export async function withBatchedReadPersistenceAsync<T>(
  session: string | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  if (!session) return fn();
  const prev = batchDepth.get(session) ?? 0;
  batchDepth.set(session, prev + 1);
  try {
    return await fn();
  } finally {
    const next = (batchDepth.get(session) ?? 1) - 1;
    if (next <= 0) {
      batchDepth.delete(session);
      if (batchDirtySessions.delete(session)) persistImmediate(session);
      if (batchDirtyReceipts.delete(session)) persistReceiptsImmediate(session);
    } else {
      batchDepth.set(session, next);
    }
  }
}

interface LedgerEntry {
  gRev: number;
  hash: string;
  mtime: number;
  
  session: string;
  at: number;
}

const LEDGER_FILE = path.join(STORE_DIR, 'fs-ledger.json');
let ledgerCache: Map<string, LedgerEntry> | null = null;

function loadLedger(): Map<string, LedgerEntry> {
  if (ledgerCache) return ledgerCache;
  const map = new Map<string, LedgerEntry>();
  try {
    if (existsSync(LEDGER_FILE)) {
      const parsed = JSON.parse(readFileSync(LEDGER_FILE, 'utf8')) as unknown;
      if (parsed && typeof parsed === 'object') {
        for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
          const rec = value as Record<string, unknown> | null;
          if (rec && typeof rec === 'object' && typeof rec.gRev === 'number') {
            map.set(key, {
              gRev: rec.gRev,
              hash: typeof rec.hash === 'string' ? rec.hash : '',
              mtime: typeof rec.mtime === 'number' ? rec.mtime : 0,
              session: typeof rec.session === 'string' ? rec.session : '',
              at: typeof rec.at === 'number' ? rec.at : 0,
            });
          }
        }
      }
    }
  } catch {
  }
  ledgerCache = map;
  return map;
}

function persistLedger(): void {
  try {
    atomicWriteJson(LEDGER_FILE, Object.fromEntries(loadLedger().entries()));
  } catch (error) {
    console.error('[read-policy] failed to persist fs-ledger:', error);
  }
}


export function ledgerRevOf(absolute: string): number {
  return loadLedger().get(absolute)?.gRev ?? 0;
}

const contextIds = new Map<string, string>();

function contextFile(session: string): string {
  return path.join(STORE_DIR, `${session}.ctx.json`);
}


export function syncSessionContext(session: string | undefined, contextId: string | undefined): boolean {
  if (!session || !contextId) return false;
  let current = contextIds.get(session);
  if (current === undefined) {
    current = '';
    try {
      if (existsSync(contextFile(session))) {
        const parsed = JSON.parse(readFileSync(contextFile(session), 'utf8')) as { id?: unknown } | null;
        if (parsed && typeof parsed.id === 'string') current = parsed.id;
      }
    } catch {
    }
    contextIds.set(session, current);
  }
  if (current === contextId) return false;
  sessions.delete(session);
  loaded.delete(session);
  receiptStores.delete(session);
  clearSessionRenderedScopes(session);
  structural.delete(session);
  clearVisionPolicy(session);
  try {
    atomicWriteJson(storePath(session), {});
  } catch {
  }
  try {
    atomicWriteJson(receiptsPath(session), []);
  } catch {
  }
  try {
    atomicWriteJson(contextFile(session), { id: contextId });
  } catch {
  }
  contextIds.set(session, contextId);
  return true;
}

function storePath(session: string): string {
  return path.join(STORE_DIR, `${session}.json`);
}

function receiptsPath(session: string): string {
  return path.join(STORE_DIR, `${session}.receipts.json`);
}

function parseReceiptRecord(raw: unknown): ToolCallReceiptRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.toolCallId !== 'string' || !rec.toolCallId.trim()) return null;
  const contributions: ReceiptContribution[] = [];
  if (Array.isArray(rec.contributions)) {
    for (const item of rec.contributions) {
      if (!item || typeof item !== 'object') continue;
      const c = item as Record<string, unknown>;
      if (
        (c.kind !== 'read' && c.kind !== 'write') ||
        typeof c.absolute !== 'string' ||
        typeof c.hash !== 'string' ||
        typeof c.mtime !== 'number'
      ) {
        continue;
      }
      const parsedIntervals = Array.isArray(c.intervals)
        ? mergeLineIntervals(
            c.intervals
              .filter((iv): iv is Record<string, unknown> => !!iv && typeof iv === 'object')
              .map((iv) => ({
                from: typeof iv.from === 'number' && Number.isFinite(iv.from) ? Math.trunc(iv.from) : NaN,
                to: typeof iv.to === 'number' && Number.isFinite(iv.to) ? Math.trunc(iv.to) : NaN,
              }))
              .filter((iv) => iv.from >= 1 && iv.to >= iv.from),
          )
        : undefined;
      const rawShift = c.editShift && typeof c.editShift === 'object' ? (c.editShift as Record<string, unknown>) : null;
      const editShift: ReceiptEditShift | undefined =
        rawShift &&
        typeof rawShift.startLine === 'number' &&
        typeof rawShift.oldSpanLines === 'number' &&
        typeof rawShift.newSpanLines === 'number'
          ? {
              startLine: Math.trunc(rawShift.startLine),
              oldSpanLines: Math.trunc(rawShift.oldSpanLines),
              newSpanLines: Math.trunc(rawShift.newSpanLines),
            }
          : undefined;
      contributions.push({
        kind: c.kind,
        absolute: c.absolute,
        hash: c.hash,
        mtime: c.mtime,
        gRev: typeof c.gRev === 'number' ? c.gRev : 0,
        ...(parsedIntervals && parsedIntervals.length > 0 ? { intervals: parsedIntervals } : {}),
        ...(c.fullFile === true ? { fullFile: true } : {}),
        ...(editShift ? { editShift } : {}),
        rev: typeof c.rev === 'number' ? c.rev : 1,
      });
    }
  }
  const structuralPaths = Array.isArray(rec.structuralPaths)
    ? rec.structuralPaths.filter((p): p is string => typeof p === 'string' && p.length > 0)
    : undefined;
  const imagePaths = Array.isArray(rec.imagePaths)
    ? rec.imagePaths.filter((p): p is string => typeof p === 'string' && p.length > 0)
    : undefined;
  return {
    toolCallId: rec.toolCallId,
    at: typeof rec.at === 'number' ? rec.at : 0,
    contributions,
    ...(structuralPaths && structuralPaths.length > 0 ? { structuralPaths } : {}),
    ...(imagePaths && imagePaths.length > 0 ? { imagePaths } : {}),
  };
}

function loadReceipts(session: string): ToolCallReceiptRecord[] {
  if (receiptStores.has(session)) return receiptStores.get(session)!;
  const list: ToolCallReceiptRecord[] = [];
  try {
    if (existsSync(receiptsPath(session))) {
      const parsed = JSON.parse(readFileSync(receiptsPath(session), 'utf8')) as unknown;
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          const rec = parseReceiptRecord(item);
          if (rec) list.push(rec);
        }
      }
    }
  } catch {
  }
  receiptStores.set(session, list);
  return list;
}

function persistReceiptsImmediate(session: string): void {
  try {
    const list = receiptStores.get(session) ?? [];
    atomicWriteJson(receiptsPath(session), list);
  } catch (error) {
    console.error('[read-policy] failed to persist receipt provenance:', error);
  }
}

function persistReceipts(session: string): void {
  if ((batchDepth.get(session) ?? 0) > 0) {
    batchDirtyReceipts.add(session);
    return;
  }
  persistReceiptsImmediate(session);
}

function getOrCreateToolCallRecord(records: ToolCallReceiptRecord[], toolCallId: string): ToolCallReceiptRecord {
  for (let i = records.length - 1; i >= 0; i -= 1) {
    if (records[i].toolCallId === toolCallId) return records[i];
  }
  const created: ToolCallReceiptRecord = {
    toolCallId,
    at: Date.now(),
    contributions: [],
  };
  records.push(created);
  return created;
}

function ensureLegacyBaseline(
  records: ToolCallReceiptRecord[],
  absolute: string,
  previous: ReadEntry | undefined,
): void {
  if (!previous) return;
  const alreadyTracked = records.some((rec) =>
    rec.contributions.some((c) => c.absolute === absolute),
  );
  if (alreadyTracked) return;
  let baseline = records.find((rec) => rec.toolCallId === LEGACY_BASELINE_ID);
  if (!baseline) {
    baseline = {
      toolCallId: LEGACY_BASELINE_ID,
      at: 0,
      contributions: [],
    };
    records.unshift(baseline);
  }
  const fullFile = previous.toLine >= Number.MAX_SAFE_INTEGER;
  baseline.contributions.push({
    kind: previous.lastOp === 'write' ? 'write' : 'read',
    absolute,
    hash: previous.hash,
    mtime: previous.mtime,
    gRev: previous.gRev,
    ...(fullFile
      ? { fullFile: true }
      : {
          intervals:
            Array.isArray(previous.intervals) && previous.intervals.length > 0
              ? previous.intervals.map((iv) => ({ ...iv }))
              : [{ from: previous.fromLine, to: previous.toLine }],
        }),
    rev: previous.rev,
  });
}

function load(session: string): Map<string, ReadEntry> {
  if (sessions.has(session)) return sessions.get(session)!;
  const map = new Map<string, ReadEntry>();
  try {
    if (existsSync(storePath(session))) {
      const parsed = JSON.parse(readFileSync(storePath(session), 'utf8')) as unknown;
      if (parsed && typeof parsed === 'object') {
        for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
          if (value && typeof value === 'object') {
            const entry = value as Record<string, unknown>;
            if (typeof entry.hash === 'string' && typeof entry.mtime === 'number') {
              const legacyFrom = typeof entry.fromLine === 'number' ? entry.fromLine : 1;
              const legacyTo = typeof entry.toLine === 'number' ? entry.toLine : Number.MAX_SAFE_INTEGER;
              map.set(key, {
                hash: entry.hash,
                mtime: entry.mtime,
                gRev: typeof entry.gRev === 'number' ? entry.gRev : 0,
                fromLine: legacyFrom,
                toLine: legacyTo,
                rev: typeof entry.rev === 'number' ? entry.rev : 1,
                lastOp: entry.lastOp === 'write' ? 'write' : 'read',
                intervals: parseIntervals(entry.intervals, legacyFrom, legacyTo),
              });
            }
          }
        }
      }
    }
  } catch {
  }
  loaded.add(session);
  sessions.set(session, map);
  return map;
}

function persistImmediate(session: string): void {
  try {
    const map = sessions.get(session);
    const payload = map ? Object.fromEntries(map.entries()) : {};
    atomicWriteJson(storePath(session), payload);
  } catch (error) {
    console.error('[read-policy] failed to persist read state:', error);
  }
}

function persist(session: string): void {
  if ((batchDepth.get(session) ?? 0) > 0) {
    batchDirtySessions.add(session);
    return;
  }
  persistImmediate(session);
}


export function recordRead(
  session: string | undefined,
  absolute: string,
  content: string,
  mtime: number,
  fromLine: number,
  toLine: number,
  opts?: { refreshOnly?: boolean },
): ReadEntry | undefined {
  return recordReadRanges(session, absolute, content, mtime, [{ from: fromLine, to: toLine }], opts);
}

// Records several line windows in ONE ledger write — used by grep (every
// returned file gets its receipt) and by multi-range batch_read calls.
export function recordReadRanges(
  session: string | undefined,
  absolute: string,
  content: string,
  mtime: number,
  ranges: LineInterval[],
  opts?: { refreshOnly?: boolean },
): ReadEntry | undefined {
  if (!session) return undefined;
  const incoming = mergeLineIntervals(
    ranges.filter((iv) => Number.isFinite(iv.from) && Number.isFinite(iv.to) && iv.from >= 1 && iv.to >= iv.from),
  );
  if (incoming.length === 0) return undefined;
  const map = load(session);
  const previous = map.get(absolute);
  const hash = createHash('sha256').update(content).digest('hex');

  let intervals: LineInterval[];
  if (!previous || previous.hash !== hash) {
    intervals = incoming.map((iv) => ({ ...iv }));
  } else if (previous.toLine >= Number.MAX_SAFE_INTEGER) {
    intervals = (previous.intervals ?? [{ from: previous.fromLine, to: previous.toLine }]).map((iv) => ({ ...iv }));
  } else {
    const base: LineInterval[] =
      Array.isArray(previous.intervals) && previous.intervals.length > 0
        ? previous.intervals.map((i) => ({ ...i }))
        : [{ from: previous.fromLine, to: previous.toLine }];
    intervals = mergeLineIntervals([...base, ...incoming]);
  }

  const gRev = ledgerRevOf(absolute);
  const entry: ReadEntry = {
    hash,
    mtime,
    gRev,
    fromLine: intervals[0].from,
    toLine: intervals[intervals.length - 1].to,
    intervals,
    rev: (previous?.rev ?? 0) + 1,
    lastOp: 'read',
  };
  map.set(absolute, entry);
  persist(session);

  const toolCallId = currentReceiptToolCallId();
  if (!opts?.refreshOnly && toolCallId) {
    const records = loadReceipts(session);
    ensureLegacyBaseline(records, absolute, previous);
    const rec = getOrCreateToolCallRecord(records, toolCallId);
    const existingContrib = rec.contributions.find(
      (c) => c.kind === 'read' && c.absolute === absolute && c.hash === hash,
    );
    if (existingContrib) {
      existingContrib.intervals = mergeLineIntervals([
        ...(existingContrib.intervals ?? []),
        ...incoming,
      ]);
      existingContrib.mtime = mtime;
      existingContrib.gRev = gRev;
      existingContrib.rev = entry.rev;
    } else {
      rec.contributions.push({
        kind: 'read',
        absolute,
        hash,
        mtime,
        gRev,
        intervals: incoming.map((iv) => ({ ...iv })),
        rev: entry.rev,
      });
    }
    persistReceipts(session);
  }

  return entry;
}


export function hasCurrentRead(
  session: string | undefined,
  absolute: string,
  currentContent: string,
  currentMtime: number,
): boolean {
  if (!session) return false;
  const map = load(session);
  const entry = map.get(absolute);
  if (!entry) return false;
  if (entry.gRev !== ledgerRevOf(absolute)) return false;
  if (entry.mtime !== currentMtime) return false;
  return entry.hash === createHash('sha256').update(currentContent).digest('hex');
}


export function recordAfterWrite(
  session: string | undefined,
  absolute: string,
  content: string,
  mtime: number,
  meta?: { op?: 'add' | 'modify' | 'delete' | 'rename' | 'copy'; tool?: string; from?: string },
  updatedIntervals?: LineInterval[],
  editShift?: ReceiptEditShift,
): void {
  const ledger = loadLedger();
  const existedBefore = ledger.has(absolute) || existsSync(absolute);
  const op = meta?.op ?? (existedBefore ? 'modify' : 'add');
  const contentHash = createHash('sha256').update(content).digest('hex');
  ledger.set(absolute, {
    gRev: (ledger.get(absolute)?.gRev ?? 0) + 1,
    hash: contentHash,
    mtime,
    session: session ?? '',
    at: Date.now(),
  });
  persistLedger();

  try {
    const bytesAfter = Buffer.byteLength(content, 'utf8');
    queueFsChange({
      sessionId: session,
      path: absolute,
      op,
      tool: meta?.tool ?? 'agent__write',
      from: meta?.from,
      bytesAfter,
      hashAfter: contentHash.slice(0, 16),
    });
  } catch {  }

  if (session) {
    const map = load(session);
    const previous = map.get(absolute);
    const intervals = Array.isArray(updatedIntervals) && updatedIntervals.length > 0
      ? mergeLineIntervals(updatedIntervals)
      : undefined;
    const gRev = ledgerRevOf(absolute);
    const rev = (previous?.rev ?? 0) + 1;
    map.set(absolute, {
      hash: contentHash,
      mtime,
      fromLine: intervals ? intervals[0].from : 1,
      toLine: intervals ? intervals[intervals.length - 1].to : Number.MAX_SAFE_INTEGER,
      ...(intervals ? { intervals } : {}),
      gRev,
      rev,
      lastOp: 'write',
    });
    persist(session);

    const toolCallId = currentReceiptToolCallId();
    if (toolCallId) {
      const records = loadReceipts(session);
      ensureLegacyBaseline(records, absolute, previous);
      const rec = getOrCreateToolCallRecord(records, toolCallId);
      const contrib: ReceiptContribution = editShift
        ? {
            kind: 'write',
            absolute,
            hash: contentHash,
            mtime,
            gRev,
            editShift,
            rev,
          }
        : intervals
          ? {
              kind: 'write',
              absolute,
              hash: contentHash,
              mtime,
              gRev,
              intervals: intervals.map((iv) => ({ ...iv })),
              rev,
            }
          : {
              kind: 'write',
              absolute,
              hash: contentHash,
              mtime,
              gRev,
              fullFile: true,
              rev,
            };
      rec.contributions.push(contrib);
      persistReceipts(session);
    }
  }

  void invalidateSearchIndexInline(absolute);
  void invalidateDepsGraphInline(absolute);
}


function invalidateSearchIndexInline(absolute: string): void {
  try {
    const ws = owningWorkspaceInline(absolute);
    if (ws) {
      const { invalidateSearchIndex } = require('./search.js') as typeof import('./search.js');
      const rel = path.relative(ws, absolute).split(path.sep).join('/');
      invalidateSearchIndex(ws, rel);
    }
  } catch {
  }
}


function owningWorkspaceInline(absolute: string): string | null {
  try {
    const { listWorkspaces, isInsideRoot, addonsSrcRoot } = require('./workspace.js') as typeof import('./workspace.js');
    const src = addonsSrcRoot();
    if (src && isInsideRoot(absolute, src)) return src;
    for (const workspace of listWorkspaces()) {
      if (isInsideRoot(absolute, workspace.path)) return workspace.path;
    }
    return null;
  } catch {
    return null;
  }
}


function invalidateDepsGraphInline(_absolute: string): void {
  try {
    const ws = owningWorkspaceInline(_absolute);
    if (ws) {
      const { invalidateDepsGraph } = require('./deps.js') as typeof import('./deps.js');
      invalidateDepsGraph(ws);
    }
  } catch {
  }
}


export interface FsChangeEvent {
  sessionId?: string;
  path: string;
  op: 'add' | 'modify' | 'delete' | 'rename' | 'copy';
  tool: string;
  from?: string;
  bytesAfter?: number;
  hashAfter?: string;
}


export function recordFsChange(event: FsChangeEvent): void {
  queueFsChange(event);
}

const fsChangeBuffer: FsChangeEvent[] = [];
let fsChangeTimer: ReturnType<typeof setTimeout> | null = null;

function queueFsChange(event: FsChangeEvent): void {
  const ws = owningWorkspaceInline(event.path);
  if (!ws) return;
  const rel = path.relative(ws, event.path).split(path.sep).join('/');
  fsChangeBuffer.push({ ...event, path: rel });
  if (fsChangeTimer) return;
  fsChangeTimer = setTimeout(() => {
    fsChangeTimer = null;
    const batch = fsChangeBuffer.splice(0, fsChangeBuffer.length);
    if (batch.length === 0) return;
    void (async () => {
      try {
        const { emitPointAsync } = await import('../addons/points.js');
        for (const entry of batch) emitPointAsync('fs.change', entry);
      } catch {  }
    })();
  }, 50);
  fsChangeTimer.unref?.();
}


export function listSessionEntries(
  session: string | undefined,
): Array<{ absolute: string; entry: ReadEntry }> {
  if (!session) return [];
  return [...load(session).entries()].map(([absolute, entry]) => ({
    absolute,
    entry: { ...entry },
  }));
}


export function getReadEntry(
  session: string | undefined,
  absolute: string,
): ReadEntry | undefined {
  if (!session) return undefined;
  return load(session).get(absolute);
}


export interface RenderedScope {
  
  key: string;
  
  hash: string;
  
  rev: number;
  
  at: number;
}

const renderedScopes = new Map<string, RenderedScope>();

function scopeSlot(session: string, absolute: string): string {
  return `${session}\u0000${absolute}`;
}

export function markRenderedScope(
  session: string | undefined,
  absolute: string,
  key: string,
  hash: string,
  rev: number,
): void {
  if (!session) return;
  renderedScopes.set(scopeSlot(session, absolute), { key, hash, rev, at: Date.now() });
}

export function getRenderedScope(
  session: string | undefined,
  absolute: string,
): RenderedScope | undefined {
  if (!session) return undefined;
  return renderedScopes.get(scopeSlot(session, absolute));
}

export function clearRenderedScope(session: string | undefined, absolute: string): void {
  if (!session) return;
  renderedScopes.delete(scopeSlot(session, absolute));
  const prefix = `${session}\u0000`;
  const targetNorm = normalizePathKey(absolute);
  for (const key of renderedScopes.keys()) {
    if (!key.startsWith(prefix)) continue;
    if (normalizePathKey(key.slice(prefix.length)) === targetNorm) {
      renderedScopes.delete(key);
    }
  }
}

export function clearSessionRenderedScopes(session: string | undefined): void {
  if (!session) return;
  const prefix = `${session}\u0000`;
  for (const key of renderedScopes.keys()) {
    if (key.startsWith(prefix)) renderedScopes.delete(key);
  }
}


const structural = new Map<string, Set<string>>();

export function markStructuralRead(session: string | undefined, absolute: string): void {
  if (!session) return;
  let set = structural.get(session);
  if (!set) {
    set = new Set();
    structural.set(session, set);
  }
  set.add(absolute);

  const toolCallId = currentReceiptToolCallId();
  if (toolCallId) {
    const records = loadReceipts(session);
    const rec = getOrCreateToolCallRecord(records, toolCallId);
    if (!rec.structuralPaths) rec.structuralPaths = [];
    if (!rec.structuralPaths.includes(absolute)) {
      rec.structuralPaths.push(absolute);
      persistReceipts(session);
    }
  }
}

export function recordImageRead(session: string | undefined, absolute: string): void {
  if (!session) return;
  const toolCallId = currentReceiptToolCallId();
  if (!toolCallId) return;
  const records = loadReceipts(session);
  const rec = getOrCreateToolCallRecord(records, toolCallId);
  if (!rec.imagePaths) rec.imagePaths = [];
  if (!rec.imagePaths.includes(absolute)) {
    rec.imagePaths.push(absolute);
    persistReceipts(session);
  }
}

export function hasStructuralRead(session: string | undefined, absolute: string): boolean {
  if (!session) return true;
  return structural.get(session)?.has(absolute) ?? false;
}

function normalizePathKey(p: string): string {
  const sl = p.replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? sl.toLowerCase() : sl;
}

function parseRangeList(raw: string): LineInterval[] {
  const intervals: LineInterval[] = [];
  const rangeRe = /(\d+)(?:\s*[–-]\s*(\d+))?/g;
  let match: RegExpExecArray | null;
  while ((match = rangeRe.exec(raw)) !== null) {
    const from = Number(match[1]);
    const to = match[2] !== undefined ? Number(match[2]) : from;
    if (Number.isFinite(from) && Number.isFinite(to) && from >= 1 && to >= from) {
      intervals.push({ from, to });
    }
  }
  return mergeLineIntervals(intervals);
}

function safeParseToolArgs(raw: string | undefined): Record<string, unknown> {
  if (!raw || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export interface LegacyToolSegmentLike {
  toolCallId?: string;
  serverName?: string;
  toolName: string;
  args?: string;
  summary?: string;
  receiptLines?: string[];
}

export interface LegacyReceiptTarget {
  rawPath: string;
  intervals?: LineInterval[];
  fullFile?: boolean;
  structural?: boolean;
  image?: boolean;
  hashPrefix?: string;
}

const WRITE_RECEIPT_TOOLS = new Set([
  'write',
  'overwrite',
  'edit_file',
  'multi_edit',
  'edit_lines',
  'edit_between',
  'insert_at_line',
  'vault_restore',
]);

export function extractLegacyReceiptTargets(segment: LegacyToolSegmentLike): LegacyReceiptTarget[] {
  const toolName = (segment.toolName ?? '').replace(/^agent__/, '').trim();
  const args = safeParseToolArgs(segment.args);
  const text =
    typeof segment.summary === 'string' && segment.summary.length > 0
      ? segment.summary
      : Array.isArray(segment.receiptLines) && segment.receiptLines.length > 0
        ? segment.receiptLines.join('\n')
        : '';
  const argPath =
    typeof args.path === 'string' && args.path.trim()
      ? args.path.trim()
      : typeof args.target === 'string' && args.target.trim()
        ? args.target.trim()
        : '';

  if (toolName === 'read_full') {
    if (!argPath) return [];
    const hashMatch = /\[sha256:([0-9a-f]{8,64})/i.exec(text);
    return [{ rawPath: argPath, fullFile: true, ...(hashMatch ? { hashPrefix: hashMatch[1] } : {}) }];
  }

  if (toolName === 'read_all') {
    return argPath ? [{ rawPath: argPath, structural: true }] : [];
  }

  if (toolName === 'read_file') {
    if (/^\s*unchanged\s+[—-]/i.test(text)) {
      return argPath ? [{ rawPath: argPath, intervals: [] }] : [];
    }
    if (/\bis an image \(/i.test(text)) {
      return argPath ? [{ rawPath: argPath, image: true }] : [];
    }
    const mode = typeof args.mode === 'string' ? args.mode.trim().toLowerCase() : '';
    if (
      mode === 'outline' ||
      mode === 'fold' ||
      text.includes('outline only — NOT a read receipt') ||
      text.includes('fold map only — NOT a read receipt')
    ) {
      return argPath ? [{ rawPath: argPath, structural: true }] : [];
    }
    const windowMatch = /\[([^\]|]+?)\s*\|\s*lines\s+(\d+)[–-](\d+)\s+of\s+\d+\s*\|[^\]]*?sha256:([0-9a-f]{8,64})/i.exec(text);
    if (windowMatch) {
      return [
        {
          rawPath: windowMatch[1].trim() || argPath,
          intervals: [{ from: Number(windowMatch[2]), to: Number(windowMatch[3]) }],
          hashPrefix: windowMatch[4],
        },
      ];
    }
    const singleLineMatch = /\[([^\]|]+?)\s*\|\s*line\s+(\d+)\s+of\s+\d+\s*\|[^\]]*?sha256:([0-9a-f]{8,64})/i.exec(text);
    if (singleLineMatch) {
      const n = Number(singleLineMatch[2]);
      return [
        {
          rawPath: singleLineMatch[1].trim() || argPath,
          intervals: [{ from: n, to: n }],
          hashPrefix: singleLineMatch[3],
        },
      ];
    }
    const rangesMatch = /\[([^\]|]+?)\s*\|\s*ranges\s+([^|]+?)\s+of\s+\d+\s*\|[^\]]*?sha256:([0-9a-f]{8,64})/i.exec(text);
    if (rangesMatch) {
      const intervals = parseRangeList(rangesMatch[2]);
      return [
        {
          rawPath: rangesMatch[1].trim() || argPath,
          ...(intervals.length > 0 ? { intervals } : { fullFile: true }),
          hashPrefix: rangesMatch[3],
        },
      ];
    }
    if (!argPath) return [];
    const argLine = typeof args.line === 'number' && Number.isFinite(args.line) ? Math.trunc(args.line) : undefined;
    if (argLine && argLine >= 1) {
      return [{ rawPath: argPath, intervals: [{ from: argLine, to: argLine }] }];
    }
    if (Array.isArray(args.ranges)) {
      const argRanges: LineInterval[] = [];
      for (const pair of args.ranges) {
        if (Array.isArray(pair) && pair.length === 2) {
          const f = Number(pair[0]);
          const t = Number(pair[1]);
          if (Number.isFinite(f) && Number.isFinite(t) && f >= 1 && t >= f) {
            argRanges.push({ from: Math.trunc(f), to: Math.trunc(t) });
          }
        }
      }
      if (argRanges.length > 0) {
        return [{ rawPath: argPath, intervals: mergeLineIntervals(argRanges) }];
      }
    }
    return [{ rawPath: argPath, fullFile: true }];
  }

  if (toolName === 'read_symbol') {
    if (args.signatureOnly === true || args.signature_only === true || text.includes('signature_only — NOT a read receipt')) {
      return argPath ? [{ rawPath: argPath, structural: true }] : [];
    }
    const symMatch = /\[([^\]|]+?)\s*\|\s*read receipt recorded for lines\s+([^|]+?)\s+of\s+\d+\s*\|[^\]]*?sha256:([0-9a-f]{8,64})/i.exec(text);
    if (symMatch) {
      const intervals = parseRangeList(symMatch[2]);
      return [
        {
          rawPath: symMatch[1].trim() || argPath,
          ...(intervals.length > 0 ? { intervals } : { fullFile: true }),
          hashPrefix: symMatch[3],
        },
      ];
    }
    return argPath ? [{ rawPath: argPath, fullFile: true }] : [];
  }

  if (toolName === 'batch_read') {
    const byPath = new Map<string, LegacyReceiptTarget>();
    const addTarget = (p: string, intervals: LineInterval[] | undefined, fullFile: boolean, hashPrefix?: string) => {
      const trimmed = p.trim();
      if (!trimmed) return;
      const existing = byPath.get(trimmed);
      if (!existing) {
        byPath.set(trimmed, {
          rawPath: trimmed,
          ...(fullFile ? { fullFile: true } : intervals ? { intervals } : {}),
          ...(hashPrefix ? { hashPrefix } : {}),
        });
        return;
      }
      if (fullFile) {
        existing.fullFile = true;
        delete existing.intervals;
      } else if (!existing.fullFile && intervals && intervals.length > 0) {
        existing.intervals = mergeLineIntervals([...(existing.intervals ?? []), ...intervals]);
      }
      if (hashPrefix && !existing.hashPrefix) existing.hashPrefix = hashPrefix;
    };

    const batchWindowRe = /^=== \[\d+\/\d+\] (.+?) — lines (\d+)[–-](\d+) of \d+ \| .*?sha256:([0-9a-f]{8,64})/gm;
    let m: RegExpExecArray | null;
    while ((m = batchWindowRe.exec(text)) !== null) {
      addTarget(m[1], [{ from: Number(m[2]), to: Number(m[3]) }], false, m[4]);
    }
    const batchRangesRe = /^\[([^\]|]+?)\s*\|\s*ranges\s+([^|]+?)\s+of\s+\d+\s*\|[^\]]*?sha256:([0-9a-f]{8,64})/gm;
    while ((m = batchRangesRe.exec(text)) !== null) {
      const ivs = parseRangeList(m[2]);
      addTarget(m[1], ivs.length > 0 ? ivs : undefined, ivs.length === 0, m[3]);
    }
    const rawFiles = Array.isArray(args.files) ? args.files : Array.isArray(args.paths) ? args.paths : [];
    for (const item of rawFiles) {
      const p =
        typeof item === 'string'
          ? item.trim()
          : item && typeof item === 'object' && typeof (item as Record<string, unknown>).path === 'string'
            ? String((item as Record<string, unknown>).path).trim()
            : '';
      if (p && !byPath.has(p)) {
        addTarget(p, undefined, true);
      }
    }
    return [...byPath.values()];
  }

  if (toolName === 'grep') {
    const byPath = new Map<string, { intervals: LineInterval[]; hashPrefix?: string; hasBodyRanges: boolean }>();
    const bodyRe = /^── (.+?) · lines (\d+)[–-](\d+)/gm;
    let m: RegExpExecArray | null;
    while ((m = bodyRe.exec(text)) !== null) {
      const p = m[1].trim();
      const from = Number(m[2]);
      const to = Number(m[3]);
      if (!p || !Number.isFinite(from) || !Number.isFinite(to) || from < 1 || to < from) continue;
      let bucket = byPath.get(p);
      if (!bucket) {
        bucket = { intervals: [], hasBodyRanges: true };
        byPath.set(p, bucket);
      }
      bucket.intervals.push({ from, to });
      bucket.hasBodyRanges = true;
    }
    const footerRe = /^\[([^\]|]+?)\s*\|\s*sha256:([0-9a-f]{8,64})\s*\|\s*receipts retained for lines\s+([^(\]]+)/gm;
    while ((m = footerRe.exec(text)) !== null) {
      const p = m[1].trim();
      const hashPrefix = m[2];
      const label = m[3].trim();
      if (!p) continue;
      let bucket = byPath.get(p);
      if (!bucket) {
        bucket = { intervals: parseRangeList(label), hashPrefix, hasBodyRanges: false };
        byPath.set(p, bucket);
      } else {
        bucket.hashPrefix = hashPrefix;
        if (!bucket.hasBodyRanges && bucket.intervals.length === 0) {
          bucket.intervals = parseRangeList(label);
        }
      }
    }
    const out: LegacyReceiptTarget[] = [];
    for (const [rawPath, bucket] of byPath.entries()) {
      const merged = mergeLineIntervals(bucket.intervals);
      out.push({
        rawPath,
        ...(merged.length > 0 ? { intervals: merged } : { fullFile: true }),
        ...(bucket.hashPrefix ? { hashPrefix: bucket.hashPrefix } : {}),
      });
    }
    return out;
  }

  if (WRITE_RECEIPT_TOOLS.has(toolName)) {
    return argPath ? [{ rawPath: argPath, fullFile: true }] : [];
  }

  if (toolName === 'apply_patch') {
    const patchSource = typeof args.patch === 'string' ? args.patch : text;
    const found = new Set<string>();
    const patchPathRe = /^(?:\+\+\+\s+(?:b\/)?|\*\*\* (?:Update|Add) File:\s*)(.+)$/gm;
    let m: RegExpExecArray | null;
    while ((m = patchPathRe.exec(patchSource)) !== null) {
      const candidate = m[1].trim().replace(/^["']|["']$/g, '');
      if (candidate && candidate !== '/dev/null') found.add(candidate);
    }
    return [...found].map((rawPath) => ({ rawPath, fullFile: true }));
  }

  return [];
}

function candidateAbsolutePaths(session: string, rawPath: string): string[] {
  const trimmed = rawPath.trim();
  if (!trimmed) return [];
  if (path.isAbsolute(trimmed)) return [path.resolve(trimmed)];
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (p: string) => {
    const norm = normalizePathKey(p);
    if (!seen.has(norm)) {
      seen.add(norm);
      out.push(p);
    }
  };
  const activeWs = getActiveWorkspace(session);
  if (activeWs) push(path.resolve(activeWs.path, trimmed));
  const addonsRoot = addonsSrcRoot();
  if (addonsRoot) {
    const rel = trimmed.replace(/\\/g, '/');
    if (rel === 'addons-src' || rel.startsWith('addons-src/')) {
      const sub = rel.slice('addons-src'.length).replace(/^\/+/, '');
      push(sub ? path.resolve(addonsRoot, sub) : path.resolve(addonsRoot));
    }
  }
  for (const ws of listWorkspaces()) {
    push(path.resolve(ws.path, trimmed));
  }
  return out;
}

function resolveTargetKeysInSession(
  session: string,
  rawPath: string,
  map: Map<string, ReadEntry>,
  hashPrefix?: string,
): string[] {
  const candidates = candidateAbsolutePaths(session, rawPath);
  const candidateNorms = new Set(candidates.map(normalizePathKey));

  const allKnownKeys = new Set<string>(map.keys());
  for (const p of structural.get(session) ?? []) allKnownKeys.add(p);
  for (const p of visionPolicyFor(session)?.readImages ?? []) allKnownKeys.add(p);

  const exactMatches: string[] = [];
  for (const key of allKnownKeys) {
    if (candidateNorms.has(normalizePathKey(key))) {
      exactMatches.push(key);
    }
  }
  if (exactMatches.length > 0) return exactMatches;

  const relNorm = normalizePathKey(rawPath).replace(/^\.\//, '');
  if (relNorm && !path.isAbsolute(rawPath)) {
    const suffix = `/${relNorm}`;
    const suffixMatches: string[] = [];
    for (const key of allKnownKeys) {
      const keyNorm = normalizePathKey(key);
      if (keyNorm === relNorm || keyNorm.endsWith(suffix)) {
        suffixMatches.push(key);
      }
    }
    if (suffixMatches.length > 1 && hashPrefix) {
      const hashFiltered = suffixMatches.filter((key) => map.get(key)?.hash.startsWith(hashPrefix));
      if (hashFiltered.length > 0) return hashFiltered;
    }
    if (suffixMatches.length > 0) return suffixMatches;
  }

  return candidates.length > 0 ? [candidates[0]] : [];
}

export function rebuildReadEntryFromProvenance(
  records: readonly ToolCallReceiptRecord[],
  absolute: string,
): ReadEntry | undefined {
  let entry: ReadEntry | undefined;
  for (const rec of records) {
    for (const c of rec.contributions) {
      if (c.absolute !== absolute) continue;
      if (c.kind === 'read') {
        const incoming = mergeLineIntervals(c.intervals ?? []);
        if (incoming.length === 0) continue;
        let intervals: LineInterval[];
        if (!entry || entry.hash !== c.hash) {
          intervals = incoming.map((iv) => ({ ...iv }));
        } else if (entry.toLine >= Number.MAX_SAFE_INTEGER) {
          intervals = (entry.intervals ?? [{ from: entry.fromLine, to: entry.toLine }]).map((iv) => ({ ...iv }));
        } else {
          const base =
            Array.isArray(entry.intervals) && entry.intervals.length > 0
              ? entry.intervals.map((iv) => ({ ...iv }))
              : [{ from: entry.fromLine, to: entry.toLine }];
          intervals = mergeLineIntervals([...base, ...incoming]);
        }
        entry = {
          hash: c.hash,
          mtime: c.mtime,
          gRev: c.gRev,
          fromLine: intervals[0].from,
          toLine: intervals[intervals.length - 1].to,
          intervals,
          rev: c.rev,
          lastOp: 'read',
        };
      } else {
        if (c.fullFile) {
          entry = {
            hash: c.hash,
            mtime: c.mtime,
            gRev: c.gRev,
            fromLine: 1,
            toLine: Number.MAX_SAFE_INTEGER,
            rev: c.rev,
            lastOp: 'write',
          };
        } else if (c.editShift) {
          if (entry && entry.toLine >= Number.MAX_SAFE_INTEGER) {
            entry = {
              hash: c.hash,
              mtime: c.mtime,
              gRev: c.gRev,
              fromLine: 1,
              toLine: Number.MAX_SAFE_INTEGER,
              rev: c.rev,
              lastOp: 'write',
            };
          } else if (entry) {
            const shifted = shiftIntervalsForEdit(
              entry.intervals,
              entry.fromLine,
              entry.toLine,
              c.editShift.startLine,
              c.editShift.oldSpanLines,
              c.editShift.newSpanLines,
            );
            entry = {
              hash: c.hash,
              mtime: c.mtime,
              gRev: c.gRev,
              fromLine: shifted[0].from,
              toLine: shifted[shifted.length - 1].to,
              intervals: shifted,
              rev: c.rev,
              lastOp: 'write',
            };
          } else {
            const endNew = c.editShift.startLine + Math.max(c.editShift.newSpanLines, 1) - 1;
            const ownSpan: LineInterval[] = [
              { from: c.editShift.startLine, to: Math.max(c.editShift.startLine, endNew) },
            ];
            entry = {
              hash: c.hash,
              mtime: c.mtime,
              gRev: c.gRev,
              fromLine: ownSpan[0].from,
              toLine: ownSpan[0].to,
              intervals: ownSpan,
              rev: c.rev,
              lastOp: 'write',
            };
          }
        } else if (Array.isArray(c.intervals) && c.intervals.length > 0) {
          const merged = mergeLineIntervals(c.intervals);
          entry = {
            hash: c.hash,
            mtime: c.mtime,
            gRev: c.gRev,
            fromLine: merged[0].from,
            toLine: merged[merged.length - 1].to,
            intervals: merged,
            rev: c.rev,
            lastOp: 'write',
          };
        } else {
          entry = {
            hash: c.hash,
            mtime: c.mtime,
            gRev: c.gRev,
            fromLine: 1,
            toLine: Number.MAX_SAFE_INTEGER,
            rev: c.rev,
            lastOp: 'write',
          };
        }
      }
    }
  }
  return entry;
}

export interface RevokeToolCallReceiptsOptions {
  toolCallId?: string;
  segment?: LegacyToolSegmentLike;
  remainingSegments?: LegacyToolSegmentLike[];
}

export interface RevokeToolCallReceiptsResult {
  mode: 'provenance' | 'legacy' | 'none';
  revokedPaths: string[];
  updatedPaths: string[];
}

export function revokeToolCallReceipts(
  session: string | undefined,
  options: RevokeToolCallReceiptsOptions,
): RevokeToolCallReceiptsResult {
  if (!session) return { mode: 'none', revokedPaths: [], updatedPaths: [] };
  const map = load(session);
  const records = loadReceipts(session);
  const toolCallId =
    typeof options.toolCallId === 'string' && options.toolCallId.trim()
      ? options.toolCallId.trim()
      : typeof options.segment?.toolCallId === 'string' && options.segment.toolCallId.trim()
        ? options.segment.toolCallId.trim()
        : undefined;

  if (toolCallId && toolCallId !== LEGACY_BASELINE_ID) {
    const matchedIndices: number[] = [];
    for (let i = 0; i < records.length; i += 1) {
      if (records[i].toolCallId === toolCallId) matchedIndices.push(i);
    }
    if (matchedIndices.length > 0) {
      const removedRecords = matchedIndices.map((idx) => records[idx]);
      for (let i = matchedIndices.length - 1; i >= 0; i -= 1) {
        records.splice(matchedIndices[i], 1);
      }

      const affectedPaths = new Set<string>();
      const removedStructural = new Set<string>();
      const removedImages = new Set<string>();
      for (const rec of removedRecords) {
        for (const c of rec.contributions) affectedPaths.add(c.absolute);
        for (const p of rec.structuralPaths ?? []) {
          affectedPaths.add(p);
          removedStructural.add(p);
        }
        for (const p of rec.imagePaths ?? []) {
          affectedPaths.add(p);
          removedImages.add(p);
        }
      }

      const revokedPaths: string[] = [];
      const updatedPaths: string[] = [];
      let mapChanged = false;

      for (const absolute of affectedPaths) {
        clearRenderedScope(session, absolute);

        const hadEntry = map.has(absolute);
        const rebuilt = rebuildReadEntryFromProvenance(records, absolute);
        if (rebuilt) {
          map.set(absolute, rebuilt);
          updatedPaths.push(absolute);
          mapChanged = true;
        } else if (hadEntry) {
          map.delete(absolute);
          revokedPaths.push(absolute);
          mapChanged = true;
        }

        if (removedStructural.has(absolute)) {
          const stillStructural = records.some((rec) => rec.structuralPaths?.includes(absolute));
          if (!stillStructural) {
            structural.get(session)?.delete(absolute);
          }
        }
        if (removedImages.has(absolute)) {
          const stillImage = records.some((rec) => rec.imagePaths?.includes(absolute));
          if (!stillImage) {
            revokeImageRead(session, absolute);
          }
        }
      }

      persistReceiptsImmediate(session);
      if (mapChanged) persistImmediate(session);
      return { mode: 'provenance', revokedPaths, updatedPaths };
    }
  }

  // Legacy fallback for tool calls recorded prior to provenance tracking
  if (!options.segment) return { mode: 'none', revokedPaths: [], updatedPaths: [] };
  const targets = extractLegacyReceiptTargets(options.segment);
  if (targets.length === 0) return { mode: 'none', revokedPaths: [], updatedPaths: [] };

  const remainingByNormPath = new Map<
    string,
    {
      entries: Array<{ intervals: LineInterval[]; fullFile: boolean; hashPrefix?: string }>;
      structural: boolean;
      image: boolean;
    }
  >();
  if (Array.isArray(options.remainingSegments) && options.remainingSegments.length > 0) {
    const wantedNorms = new Set<string>();
    for (const target of targets) {
      for (const key of resolveTargetKeysInSession(session, target.rawPath, map, target.hashPrefix)) {
        wantedNorms.add(normalizePathKey(key));
      }
      wantedNorms.add(normalizePathKey(target.rawPath).replace(/^\.\//, ''));
    }
    for (const seg of options.remainingSegments) {
      const remTargets = extractLegacyReceiptTargets(seg);
      for (const rt of remTargets) {
        const resolvedKeys = resolveTargetKeysInSession(session, rt.rawPath, map, rt.hashPrefix);
        for (const key of resolvedKeys) {
          const norm = normalizePathKey(key);
          if (!wantedNorms.has(norm)) continue;
          let bucket = remainingByNormPath.get(norm);
          if (!bucket) {
            bucket = { entries: [], structural: false, image: false };
            remainingByNormPath.set(norm, bucket);
          }
          if (rt.fullFile || (rt.intervals && rt.intervals.length > 0)) {
            bucket.entries.push({
              intervals: rt.intervals ? rt.intervals.map((iv) => ({ ...iv })) : [],
              fullFile: rt.fullFile === true,
              ...(rt.hashPrefix ? { hashPrefix: rt.hashPrefix } : {}),
            });
          }
          if (rt.structural) bucket.structural = true;
          if (rt.image) bucket.image = true;
        }
      }
    }
  }

  const revokedPaths: string[] = [];
  const updatedPaths: string[] = [];
  let mapChanged = false;
  let baselineChanged = false;

  for (const target of targets) {
    const resolvedKeys = resolveTargetKeysInSession(session, target.rawPath, map, target.hashPrefix);
    for (const absolute of resolvedKeys) {
      const norm = normalizePathKey(absolute);
      clearRenderedScope(session, absolute);
      const remaining = remainingByNormPath.get(norm);

      if (target.structural && !remaining?.structural) {
        const set = structural.get(session);
        if (set) {
          for (const key of [...set]) {
            if (normalizePathKey(key) === norm) set.delete(key);
          }
        }
      }
      if (target.image && !remaining?.image) {
        revokeImageRead(session, absolute);
      }

      const hasReceiptDelta = Boolean(target.fullFile || (target.intervals && target.intervals.length > 0));
      if (!hasReceiptDelta) continue;

      const entry = map.get(absolute);
      if (!entry) continue;

      const matchingRemaining = (remaining?.entries ?? []).filter(
        (re) => !re.hashPrefix || entry.hash.startsWith(re.hashPrefix),
      );
      const remainingHasFull = matchingRemaining.some((re) => re.fullFile);
      const remainingIntervals = mergeLineIntervals(
        matchingRemaining.flatMap((re) => re.intervals),
      );

      let nextIntervals: LineInterval[] | 'keep-full';
      if (target.fullFile) {
        nextIntervals = remainingHasFull ? 'keep-full' : remainingIntervals;
      } else if (entry.toLine >= Number.MAX_SAFE_INTEGER) {
        nextIntervals = 'keep-full';
      } else {
        const currentIntervals =
          Array.isArray(entry.intervals) && entry.intervals.length > 0
            ? entry.intervals
            : [{ from: entry.fromLine, to: entry.toLine }];
        const afterSub = subtractLineIntervals(currentIntervals, target.intervals!);
        nextIntervals = remainingHasFull
          ? 'keep-full'
          : mergeLineIntervals([...afterSub, ...remainingIntervals]);
      }

      if (nextIntervals === 'keep-full') continue;

      // Also update __legacy_baseline__ if present so mixed-session replays stay consistent
      const baseline = records.find((rec) => rec.toolCallId === LEGACY_BASELINE_ID);
      if (baseline) {
        const keptContribs: ReceiptContribution[] = [];
        for (const c of baseline.contributions) {
          if (c.absolute !== absolute) {
            keptContribs.push(c);
            continue;
          }
          baselineChanged = true;
          if (nextIntervals.length > 0) {
            keptContribs.push({
              ...c,
              fullFile: undefined,
              intervals: nextIntervals.map((iv) => ({ ...iv })),
            });
          }
        }
        baseline.contributions = keptContribs;
      }

      if (nextIntervals.length === 0) {
        map.delete(absolute);
        if (!revokedPaths.includes(absolute)) revokedPaths.push(absolute);
        mapChanged = true;
      } else {
        map.set(absolute, {
          ...entry,
          fromLine: nextIntervals[0].from,
          toLine: nextIntervals[nextIntervals.length - 1].to,
          intervals: nextIntervals,
        });
        if (!updatedPaths.includes(absolute)) updatedPaths.push(absolute);
        mapChanged = true;
      }
    }
  }

  if (baselineChanged) persistReceiptsImmediate(session);
  if (mapChanged) persistImmediate(session);
  return { mode: 'legacy', revokedPaths, updatedPaths };
}


export function readRequiredMessage(relative: string): string {
  return (
    `Read-before-edit policy: "${relative}" has not been read in this conversation. ` +
    'Call agent__read_file on it first (the line numbers it returns are the anchors for your edit), ' +
    'then retry the edit. Editing a file you have never seen is refused to prevent clobbered content.'
  );
}


export function staleReadMessage(relative: string, readRev: number): string {
  return (
    `Stale read: "${relative}" was modified after your read #${readRev} — ` +
    `by another session, another agent, or the user's editor. The hash and/or the global write-revision ` +
    `no longer match your read. ` +
    `Next step: call agent__read_file on it again to refresh your view, then retry the edit. ` +
    `Do NOT retry with the same oldString — the content beneath it has changed.`
  );
}


export function outOfRangeMessage(
  relative: string,
  fromLine: number,
  toLine: number,
  anchorLine: number,
  entry?: { fromLine: number; toLine: number; intervals?: LineInterval[] },
): string {
  const windowLabel = entry ? formatReadIntervals(entry) : `${fromLine}–${toLine}`;
  return (
    `Anchor outside your read window: "${relative}" was read at lines [${windowLabel}], ` +
    `but your oldString matches around line ${anchorLine} — outside every covered interval. ` +
    `Next step: agent__read_file path="${relative}" offsetLine=${Math.max(1, anchorLine - 10)} maxLines=30, ` +
    `then retry with an anchor inside your read window.`
  );
}


export function outOfRangeLinesMessage(
  relative: string,
  from: number,
  to: number,
  readFrom: number,
  readTo: number,
  entry?: { fromLine: number; toLine: number; intervals?: LineInterval[] },
): string {
  const windowLabel = entry ? formatReadIntervals(entry) : `${readFrom}–${readTo}`;
  return (
    `editLines ${from}–${to} is outside your read window [${windowLabel}] for "${relative}". ` +
    `Line-range edits may only touch regions you have actually seen. ` +
    `Next step: agent__read_file path="${relative}" offsetLine=${Math.max(1, from - 10)} maxLines=${to - from + 21}, ` +
    `then retry the same editLines.`
  );
}
