import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';

import {
  allCoveredTurnIds,
  formatAllCheckpointsSummary,
  formatCumulativeSummary,
  stripReasoning,
  type PlanCompaction,
  type PlanCompactionCheckpoint,
  type PlanTurn,
} from '../shared/contextPlan.js';
import { atomicWriteJson, atomicWriteJsonAsync } from './atomicWrite.js';
import {
  appendSegmentsToJsonTail,
  appendTurnToJsonTail,
  hydrateTurnTextFromSegments,
  probeJsonTailCursorFromDisk,
  replaceLastTurnAtJsonTail,
  sealTurnAtJsonTail,
  writeCanonicalConversationFile,
  type JsonTailCursor,
  type TurnTerminalTailMeta,
} from './jsonTailStore.js';
import { appDataDir, conversationDir, conversationIndexFile, conversationManifestFile } from './paths.js';
import {
  migrateAttachmentDataUrls,
  stripAttachmentDataUrls,
  stripTurnPayloads,
  INLINE_DATA_URL_LIMIT,
  putBytes,
} from './attachmentStore.js';
import { listLiveStreams } from './streamRegistry.js';

const INDEX_FILE = conversationIndexFile;
const MANIFEST_FILE = conversationManifestFile;
const LEGACY_ARCHIVE = path.join(appDataDir, 'conversations.json');

export const CHAT_DATA_FILENAME = 'chat-data.json';
export const CHAT_HEADER_FILENAME = 'chat-header.json';
export const COMPACTION_FILENAME = 'compaction.json';

export type StoredConversation = { id: string } & Record<string, unknown>;

const MAX_TURN_JSON_BYTES = 120_000_000;

interface ManifestFile {
  version: 1;
  nextSeq: number;
  order: string[];
  folders: Record<string, string>;
}

const CHAT_DIR_RE = /^chat-(\d{3,})-(\d{8})$/;

const HEADER_KEYS = [
  'title',
  'createdAt',
  'updatedAt',
  'rev',
  'providerId',
  'model',
  'workspaceId',
  'categoryId',
  'pinned',
  'councilId',
  'councilRole',
  'councilAgentId',
  'settings',
  'trust',
  'liveContext',
  'harnessContext',
] as const;

export interface ConversationPersistenceError {
  scope: string;
  conversationId: string;
  message: string;
  at: number;
}

const recentPersistenceErrors: ConversationPersistenceError[] = [];
const MAX_RECENT_ERRORS = 50;

function reportPersistenceError(scope: string, conversationId: string, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`[conversationStore:${scope}] (${conversationId || 'global'}): ${message}`);
  recentPersistenceErrors.push({
    scope,
    conversationId,
    message,
    at: Date.now(),
  });
  if (recentPersistenceErrors.length > MAX_RECENT_ERRORS) {
    recentPersistenceErrors.splice(0, recentPersistenceErrors.length - MAX_RECENT_ERRORS);
  }
}

export function consumeConversationPersistenceErrors(): ConversationPersistenceError[] {
  if (recentPersistenceErrors.length === 0) return [];
  return recentPersistenceErrors.splice(0, recentPersistenceErrors.length);
}

function isStoredConversation(entry: unknown): entry is StoredConversation {
  return (
    typeof entry === 'object' &&
    entry !== null &&
    typeof (entry as { id?: unknown }).id === 'string' &&
    (entry as { id: string }).id.length > 0 &&
    (entry as { id: string }).id.length <= 96 &&
    Array.isArray((entry as { turns?: unknown }).turns)
  );
}

/**
 * Deduplicate turn entries by `id`, keeping the LATEST / most complete occurrence
 * at the first occurrence's slot so turn order is preserved without losing final
 * turn text when an interrupted write left a stale partial turn earlier.
 */
function dedupeTurnsKeepLatest(turns: unknown[]): { turns: unknown[]; hadDuplicates: boolean } {
  if (turns.length <= 1) return { turns, hadDuplicates: false };
  const slotById = new Map<string, number>();
  const out: unknown[] = [];
  let hadDuplicates = false;
  for (const turn of turns) {
    const tid = typeof turn === 'object' && turn !== null ? (turn as { id?: unknown }).id : null;
    if (typeof tid !== 'string' || tid.length === 0) {
      out.push(turn);
      continue;
    }
    const existingSlot = slotById.get(tid);
    if (existingSlot !== undefined) {
      hadDuplicates = true;
      out[existingSlot] = turn;
      continue;
    }
    slotById.set(tid, out.length);
    out.push(turn);
  }
  return { turns: hadDuplicates ? out : turns, hadDuplicates };
}

function extractHeaderPayload(
  record: Record<string, unknown> & { id: string },
  fallbackTurnCount?: number,
  fallbackPreview?: string,
): Record<string, unknown> {
  const hasTurns = Array.isArray(record.turns);
  const turns = hasTurns ? (record.turns as unknown[]) : [];
  const header: Record<string, unknown> = {
    id: record.id,
    title: typeof record.title === 'string' ? record.title : 'Untitled',
    createdAt: typeof record.createdAt === 'number' ? record.createdAt : Date.now(),
    updatedAt: typeof record.updatedAt === 'number' ? record.updatedAt : Date.now(),
    turnCount: hasTurns
      ? turns.length
      : typeof fallbackTurnCount === 'number'
        ? fallbackTurnCount
        : typeof record.turnCount === 'number'
          ? record.turnCount
          : 0,
    preview: hasTurns
      ? latestPreview(turns)
      : typeof fallbackPreview === 'string'
        ? fallbackPreview
        : typeof record.preview === 'string'
          ? record.preview
          : '',
  };
  for (const key of HEADER_KEYS) {
    if (record[key] !== undefined) {
      header[key] = record[key];
    }
  }
  return header;
}

function extractPureContextPayload(record: StoredConversation): Record<string, unknown> {
  const turns = Array.isArray(record.turns) ? record.turns : [];
  return {
    id: record.id,
    turns,
  };
}

function readHeaderObjectFromFolder(folderPath: string): Record<string, unknown> | null {
  const headerFile = path.join(folderPath, CHAT_HEADER_FILENAME);
  if (!existsSync(headerFile)) return null;
  try {
    const parsed = JSON.parse(readFileSync(headerFile, 'utf8')) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch (error) {
    reportPersistenceError('read-header', path.basename(folderPath), error);
    return null;
  }
}

function readConversationFromFolder(folderPath: string): {
  record: StoredConversation;
  needsSeparationMigration: boolean;
  hadDuplicateTurns: boolean;
  shedAttachmentBytes: number;
} | null {
  const dataFile = path.join(folderPath, CHAT_DATA_FILENAME);
  if (!existsSync(dataFile)) return null;
  const parsedData: unknown = JSON.parse(readFileSync(dataFile, 'utf8'));
  if (!isStoredConversation(parsedData)) return null;

  const record: StoredConversation = { ...parsedData };
  const hadEmbeddedHeaderOrCompaction =
    'settings' in parsedData ||
    'updatedAt' in parsedData ||
    'compaction' in parsedData ||
    'goals' in parsedData ||
    'todos' in parsedData;

  delete record.goals;
  delete record.todos;

  const deduped = dedupeTurnsKeepLatest(record.turns as unknown[]);
  record.turns = deduped.turns;

  const parsedHeader = readHeaderObjectFromFolder(folderPath);
  const hasHeaderFile = parsedHeader !== null;
  if (parsedHeader) {
    for (const key of HEADER_KEYS) {
      if (parsedHeader[key] !== undefined) {
        record[key] = parsedHeader[key];
      }
    }
  }

  const compactionFile = path.join(folderPath, COMPACTION_FILENAME);
  if (existsSync(compactionFile)) {
    try {
      const parsedCompaction = JSON.parse(readFileSync(compactionFile, 'utf8')) as unknown;
      if (parsedCompaction && typeof parsedCompaction === 'object') {
        record.compaction = parsedCompaction;
      }
    } catch (error) {
      reportPersistenceError('read-compaction', record.id, error);
    }
  }

  const shedAttachmentBytes = migrateAttachmentDataUrls(record.id, record);
  hydrateTurnTextFromSegments(record);
  return {
    record,
    needsSeparationMigration: !hasHeaderFile || hadEmbeddedHeaderOrCompaction,
    hadDuplicateTurns: deduped.hadDuplicates,
    shedAttachmentBytes,
  };
}

function chatFolderName(seq: number, createdAtMs: number): string {
  const date = new Date(Number.isFinite(createdAtMs) && createdAtMs > 0 ? createdAtMs : Date.now());
  const pad = (value: number): string => String(value).padStart(2, '0');
  const stamp = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`;
  return `chat-${String(Math.max(1, Math.trunc(seq))).padStart(3, '0')}-${stamp}`;
}

function emptyManifest(): ManifestFile {
  return { version: 1, nextSeq: 1, order: [], folders: {} };
}

function readManifest(): ManifestFile {
  if (!existsSync(MANIFEST_FILE)) return emptyManifest();
  try {
    const parsed = JSON.parse(readFileSync(MANIFEST_FILE, 'utf8')) as Partial<ManifestFile>;
    if (parsed && typeof parsed === 'object') {
      return {
        version: 1,
        nextSeq: typeof parsed.nextSeq === 'number' && parsed.nextSeq >= 1 ? parsed.nextSeq : 1,
        order: Array.isArray(parsed.order)
          ? parsed.order.filter((id): id is string => typeof id === 'string')
          : [],
        folders:
          parsed.folders && typeof parsed.folders === 'object'
            ? (parsed.folders as Record<string, string>)
            : {},
      };
    }
  } catch (error) {
    reportPersistenceError('read-manifest', 'manifest.json', error);
  }
  return emptyManifest();
}

function summaryFromHeaderRecord(
  parsedHeader: Record<string, unknown>,
  compaction?: unknown,
): ConversationSummary | null {
  if (typeof parsedHeader.id !== 'string' || !parsedHeader.id) {
    return null;
  }
  return {
    id: parsedHeader.id,
    title: typeof parsedHeader.title === 'string' ? parsedHeader.title : 'Untitled',
    createdAt: typeof parsedHeader.createdAt === 'number' ? parsedHeader.createdAt : 0,
    updatedAt: typeof parsedHeader.updatedAt === 'number' ? parsedHeader.updatedAt : 0,
    providerId: typeof parsedHeader.providerId === 'string' ? parsedHeader.providerId : undefined,
    model: typeof parsedHeader.model === 'string' ? parsedHeader.model : undefined,
    workspaceId: typeof parsedHeader.workspaceId === 'string' ? parsedHeader.workspaceId : undefined,
    councilId: typeof parsedHeader.councilId === 'string' ? parsedHeader.councilId : undefined,
    councilRole:
      parsedHeader.councilRole === 'sub'
        ? 'sub'
        : parsedHeader.councilRole === 'main'
          ? 'main'
          : undefined,
    councilAgentId: typeof parsedHeader.councilAgentId === 'string' ? parsedHeader.councilAgentId : undefined,
    rev: typeof parsedHeader.rev === 'number' && Number.isFinite(parsedHeader.rev) ? parsedHeader.rev : undefined,
    turnCount: typeof parsedHeader.turnCount === 'number' && Number.isFinite(parsedHeader.turnCount) ? parsedHeader.turnCount : 0,
    preview: typeof parsedHeader.preview === 'string' ? parsedHeader.preview : '',
    ...(parsedHeader.settings && typeof parsedHeader.settings === 'object'
      ? { settings: parsedHeader.settings as Record<string, unknown> }
      : {}),
    ...(compaction !== undefined ? { compaction } : {}),
    ...(parsedHeader.liveContext !== undefined ? { liveContext: parsedHeader.liveContext } : {}),
  };
}

function readSummaryFromFolder(folderPath: string): ConversationSummary | null {
  const parsedHeader = readHeaderObjectFromFolder(folderPath);
  if (!parsedHeader) return null;
  let compaction: unknown = undefined;
  const compactionFile = path.join(folderPath, COMPACTION_FILENAME);
  if (existsSync(compactionFile)) {
    try {
      const parsedCompaction = JSON.parse(readFileSync(compactionFile, 'utf8')) as unknown;
      if (parsedCompaction && typeof parsedCompaction === 'object') {
        compaction = parsedCompaction;
      }
    } catch (error) {
      reportPersistenceError('read-summary-compaction', path.basename(folderPath), error);
    }
  }
  return summaryFromHeaderRecord(parsedHeader, compaction);
}

function adoptOrphanFolders(active: ManifestFile, summaries: Map<string, ConversationSummary>): void {
  if (!existsSync(conversationDir)) return;
  const claimed = new Set(Object.values(active.folders));
  let entries: string[] = [];
  try {
    entries = readdirSync(conversationDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && CHAT_DIR_RE.test(entry.name))
      .map((entry) => entry.name);
  } catch (error) {
    reportPersistenceError('adopt-orphan-scan', 'conversationDir', error);
    return;
  }
  for (const folder of entries) {
    if (claimed.has(folder)) continue;
    try {
      const folderPath = path.join(conversationDir, folder);
      const summary = readSummaryFromFolder(folderPath);
      if (summary) {
        const seq = Number(CHAT_DIR_RE.exec(folder)?.[1] ?? 0);
        active.nextSeq = Math.max(active.nextSeq, seq + 1);
        active.folders[summary.id] = folder;
        active.order.push(summary.id);
        summaries.set(summary.id, summary);
        continue;
      }
      const loaded = readConversationFromFolder(folderPath);
      if (!loaded) continue;
      const { record } = loaded;
      const seq = Number(CHAT_DIR_RE.exec(folder)?.[1] ?? 0);
      active.nextSeq = Math.max(active.nextSeq, seq + 1);
      active.folders[record.id] = folder;
      active.order.push(record.id);
      summaries.set(record.id, summarizeConversation(record));
    } catch (error) {
      reportPersistenceError('adopt-orphan-folder', folder, error);
    }
  }
  active.order.sort((a, b) => {
    const seqA = Number(CHAT_DIR_RE.exec(active.folders[a] ?? '')?.[1] ?? 0);
    const seqB = Number(CHAT_DIR_RE.exec(active.folders[b] ?? '')?.[1] ?? 0);
    return seqA - seqB;
  });
}

function migrateLegacyArchive(): void {
  if (!existsSync(LEGACY_ARCHIVE) || existsSync(MANIFEST_FILE)) return;
  let entries: StoredConversation[] = [];
  try {
    const parsed: unknown = JSON.parse(readFileSync(LEGACY_ARCHIVE, 'utf8'));
    if (Array.isArray(parsed)) entries = parsed.filter(isStoredConversation);
  } catch (error) {
    reportPersistenceError('migrate-legacy-archive', 'conversations.json', error);
    return;
  }
  const active = emptyManifest();
  mkdirSync(conversationDir, { recursive: true });
  const ordered = [...entries].sort(
    (a, b) =>
      (typeof a.createdAt === 'number' ? a.createdAt : 0) -
      (typeof b.createdAt === 'number' ? b.createdAt : 0),
  );
  for (const record of ordered) {
    const seq = active.nextSeq;
    active.nextSeq += 1;
    const folder = chatFolderName(
      seq,
      typeof record.createdAt === 'number' ? record.createdAt : 0,
    );
    active.folders[record.id] = folder;
    active.order.push(record.id);
    const folderDir = path.join(conversationDir, folder);
    atomicWriteJson(path.join(folderDir, CHAT_HEADER_FILENAME), extractHeaderPayload(record));
    if (record.compaction && typeof record.compaction === 'object') {
      atomicWriteJson(path.join(folderDir, COMPACTION_FILENAME), record.compaction, { pretty: true });
    }
    atomicWriteJson(path.join(folderDir, CHAT_DATA_FILENAME), extractPureContextPayload(record));
  }
  atomicWriteJson(MANIFEST_FILE, {
    version: 1,
    nextSeq: active.nextSeq,
    order: active.order,
    folders: active.folders,
  });
  atomicWriteJson(INDEX_FILE, ordered.map(summarizeConversation));
  try {
    renameSync(LEGACY_ARCHIVE, `${LEGACY_ARCHIVE}.migrated`);
  } catch (error) {
    reportPersistenceError('rename-legacy-archive', 'conversations.json', error);
  }
}

const MAX_CACHED_CONVERSATIONS = 6;
const MAX_CACHED_BYTES = 600 * 1024 * 1024;

let initialized = false;
const cache: Map<string, StoredConversation> = new Map();
const cacheBytes: Map<string, number> = new Map();
/** Staging map for header/compaction-only mutations when the full turn body is NOT loaded in `cache`. */
const detachedHeaderRecords: Map<string, Record<string, unknown> & { id: string }> = new Map();
let summaryCache: Map<string, ConversationSummary> = new Map();
let manifest: ManifestFile | null = null;
let writeChain: Promise<void> = Promise.resolve();

function estimateFileBytes(folder: string | undefined): number {
  if (!folder) return 0;
  try {
    return statSync(path.join(conversationDir, folder, CHAT_DATA_FILENAME)).size;
  } catch {
    return 0;
  }
}

function isConversationPinned(id: string): boolean {
  if (
    pendingFlushIds.has(id) ||
    pendingHeaderFlushes.has(id) ||
    pendingCompactionFlushes.has(id) ||
    pendingTailAppends.has(id) ||
    pendingTailTurnOps.has(id)
  ) {
    return true;
  }
  try {
    return listLiveStreams().some((stream) => stream.conversationId === id);
  } catch {
    return false;
  }
}

function evictConversationsIfNeeded(protectId?: string): void {
  if (cache.size <= 2) return;
  let totalBytes = 0;
  for (const bytes of cacheBytes.values()) totalBytes += bytes;
  if (cache.size <= MAX_CACHED_CONVERSATIONS && totalBytes <= MAX_CACHED_BYTES) return;
  for (const id of [...cache.keys()]) {
    if (cache.size <= 2) break;
    if (cache.size <= MAX_CACHED_CONVERSATIONS && totalBytes <= MAX_CACHED_BYTES) break;
    if (id === protectId || isConversationPinned(id)) continue;
    const rec = cache.get(id);
    if (rec) {
      summaryCache.set(id, summarizeConversation(rec));
    }
    totalBytes -= cacheBytes.get(id) ?? 0;
    cache.delete(id);
    cacheBytes.delete(id);
    // Keep `tailCursors` intact across body cache evictions (120 bytes/entry) so
    // subsequent tail writes never lose byte offsets.
  }
}

function putInCache(id: string, record: StoredConversation, estimatedBytes?: number): void {
  detachedHeaderRecords.delete(id);
  if (cache.has(id)) {
    cache.delete(id);
  }
  cache.set(id, record);
  if (estimatedBytes !== undefined) {
    cacheBytes.set(id, estimatedBytes);
  } else if (!cacheBytes.has(id)) {
    cacheBytes.set(id, estimateFileBytes(manifest?.folders[id]));
  }
  summaryCache.set(id, summarizeConversation(record));
  evictConversationsIfNeeded(id);
}

function getOrLoadHeaderRecord(id: string): (Record<string, unknown> & { id: string }) | null {
  ensureInitialized();
  const inCache = cache.get(id);
  if (inCache) return inCache;
  const staged = detachedHeaderRecords.get(id);
  if (staged) return staged;
  const folder = manifest?.folders[id];
  if (!folder) return null;
  const folderPath = path.join(conversationDir, folder);
  const parsedHeader = readHeaderObjectFromFolder(folderPath);
  if (!parsedHeader || typeof parsedHeader.id !== 'string') return null;
  const rec: Record<string, unknown> & { id: string } = { ...parsedHeader, id: parsedHeader.id };
  const compactionFile = path.join(folderPath, COMPACTION_FILENAME);
  if (existsSync(compactionFile)) {
    try {
      const parsedCompaction = JSON.parse(readFileSync(compactionFile, 'utf8')) as unknown;
      if (parsedCompaction && typeof parsedCompaction === 'object') {
        rec.compaction = parsedCompaction;
      }
    } catch (error) {
      reportPersistenceError('read-detached-compaction', id, error);
    }
  }
  detachedHeaderRecords.set(id, rec);
  return rec;
}

function ensureInitialized(): void {
  if (initialized) return;
  migrateLegacyArchive();
  const active = readManifest();
  const summaries = new Map<string, ConversationSummary>();
  adoptOrphanFolders(active, summaries);

  const validOrder: string[] = [];
  for (const id of active.order) {
    const folder = active.folders[id];
    if (!folder) continue;
    const folderPath = path.join(conversationDir, folder);
    if (!existsSync(path.join(folderPath, CHAT_DATA_FILENAME))) {
      delete active.folders[id];
      continue;
    }
    if (summaries.has(id)) {
      validOrder.push(id);
      continue;
    }
    const headerSummary = readSummaryFromFolder(folderPath);
    if (headerSummary) {
      summaries.set(id, headerSummary);
      validOrder.push(id);
      continue;
    }
    try {
      const loaded = readConversationFromFolder(folderPath);
      if (loaded) {
        summaries.set(id, summarizeConversation(loaded.record));
        validOrder.push(id);
        void atomicWriteJsonAsync(
          path.join(folderPath, CHAT_HEADER_FILENAME),
          extractHeaderPayload(loaded.record),
        ).catch((err) => reportPersistenceError('init-header-backfill', id, err));
        if (loaded.record.compaction && typeof loaded.record.compaction === 'object') {
          void atomicWriteJsonAsync(path.join(folderPath, COMPACTION_FILENAME), loaded.record.compaction, {
            pretty: true,
          }).catch((err) => reportPersistenceError('init-compaction-backfill', id, err));
        }
      } else {
        delete active.folders[id];
      }
    } catch (error) {
      reportPersistenceError('init-load-conversation', id, error);
      delete active.folders[id];
    }
  }
  active.order = validOrder;
  manifest = active;
  summaryCache = summaries;
  initialized = true;
  if (!existsSync(INDEX_FILE)) atomicWriteJson(INDEX_FILE, buildIndex());
  sweepTrash();
}

function scheduleTailDuplicateHealIfPossible(id: string, folderPath: string, dedupedTurns: unknown[]): void {
  const filePath = path.join(folderPath, CHAT_DATA_FILENAME);
  writeChain = writeChain
    .then(async () => {
      const probe = await probeJsonTailCursorFromDisk(filePath, id);
      if (!probe.ok || probe.emptyTurns) return;
      // Fast path: duplicate sits right at the last or second-to-last turn on disk (e.g. indices N-2 & N-1).
      const turns = dedupedTurns as Array<Record<string, unknown>>;
      if (turns.length === 0) return;
      const tailTurn = turns[turns.length - 1]!;
      const prevTurn = turns.length >= 2 ? turns[turns.length - 2]! : null;
      if (probe.previousTurnId && probe.previousTurnId === probe.turnId && probe.previousTurnStartOffset >= 10) {
        const res = await replaceLastTurnAtJsonTail(filePath, id, probe.previousTurnStartOffset, tailTurn);
        if (res.ok) {
          if (res.cursor) tailCursors.set(id, res.cursor);
          bumpTailStat(id, 'tailAppends');
          return;
        }
      }
      // Also check 1 turn further back when a user turn sits right after two duplicate assistant turns.
      if (prevTurn && probe.previousTurnId === prevTurn.id && probe.previousTurnStartOffset >= 10) {
        const beforeLastProbe = await probePrefixDuplicateBeforeOffset(
          filePath,
          probe.previousTurnStartOffset,
          String(prevTurn.id),
        );
        if (beforeLastProbe !== null && beforeLastProbe >= 10) {
          const res = await replaceLastTurnAtJsonTail(filePath, id, beforeLastProbe, prevTurn, [tailTurn]);
          if (res.ok) {
            if (res.cursor) tailCursors.set(id, res.cursor);
            bumpTailStat(id, 'tailAppends');
            return;
          }
        }
      }
    })
    .catch((err) => reportPersistenceError('heal-tail-duplicate', id, err));
}

async function probePrefixDuplicateBeforeOffset(
  filePath: string,
  turnStartOffset: number,
  expectedTurnId: string,
): Promise<number | null> {
  const { open: openAsync } = await import('node:fs/promises');
  let handle: Awaited<ReturnType<typeof openAsync>> | null = null;
  try {
    handle = await openAsync(filePath, 'r');
    const lookLen = Math.min(turnStartOffset, 256 * 1024);
    const start = turnStartOffset - lookLen;
    const buf = Buffer.allocUnsafe(lookLen);
    const { bytesRead } = await handle.read(buf, 0, lookLen, start);
    let idx = bytesRead - 1;
    while (idx >= 0 && (buf[idx] === 0x20 || buf[idx] === 0x0a || buf[idx] === 0x0d || buf[idx] === 0x09)) idx -= 1;
    if (idx < 1 || buf[idx] !== 0x2c) return null; // must be `,`
    idx -= 1;
    while (idx >= 0 && (buf[idx] === 0x20 || buf[idx] === 0x0a || buf[idx] === 0x0d || buf[idx] === 0x09)) idx -= 1;
    if (idx < 1 || buf[idx] !== 0x7d) return null;
    const endIdx = idx;
    let inStr = false;
    let depth = 0;
    for (let i = endIdx; i >= 0; i -= 1) {
      const b = buf[i]!;
      if (inStr) {
        if (b !== 0x22) continue;
        let sl = 0;
        let s = i - 1;
        while (s >= 0 && buf[s] === 0x5c) {
          sl += 1;
          s -= 1;
        }
        if ((sl & 1) === 0) inStr = false;
        continue;
      }
      if (b === 0x22) inStr = true;
      else if (b === 0x7d) depth += 1;
      else if (b === 0x7b) {
        depth -= 1;
        if (depth === 0) {
          const obj = JSON.parse(buf.subarray(i, endIdx + 1).toString('utf8')) as { id?: unknown };
          if (obj && typeof obj === 'object' && obj.id === expectedTurnId) {
            return start + i;
          }
          return null;
        }
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    if (handle) await handle.close();
  }
}

function getOrLoadConversation(id: string): StoredConversation | null {
  ensureInitialized();
  const hit = cache.get(id);
  if (hit) {
    cache.delete(id);
    cache.set(id, hit);
    return hit;
  }
  const folder = manifest?.folders[id];
  if (!folder) return null;
  const folderPath = path.join(conversationDir, folder);
  try {
    const loaded = readConversationFromFolder(folderPath);
    if (!loaded) return null;
    const stagedHeader = detachedHeaderRecords.get(id);
    if (stagedHeader) {
      for (const key of HEADER_KEYS) {
        if (stagedHeader[key] !== undefined) {
          loaded.record[key] = stagedHeader[key];
        }
      }
      if ('compaction' in stagedHeader) {
        if (stagedHeader.compaction === undefined) delete loaded.record.compaction;
        else loaded.record.compaction = stagedHeader.compaction;
      }
    }
    const bytes = estimateFileBytes(folder);
    putInCache(id, loaded.record, bytes);
    if (
      !existsSync(path.join(folderPath, CHAT_HEADER_FILENAME)) ||
      loaded.hadDuplicateTurns ||
      (loaded.record.compaction && !existsSync(path.join(folderPath, COMPACTION_FILENAME)))
    ) {
      void atomicWriteJsonAsync(
        path.join(folderPath, CHAT_HEADER_FILENAME),
        extractHeaderPayload(loaded.record),
      ).catch((err) => reportPersistenceError('load-header-sync', id, err));
      if (loaded.record.compaction && typeof loaded.record.compaction === 'object') {
        void atomicWriteJsonAsync(path.join(folderPath, COMPACTION_FILENAME), loaded.record.compaction, {
          pretty: true,
        }).catch((err) => reportPersistenceError('load-compaction-sync', id, err));
      }
    }
    if (loaded.hadDuplicateTurns) {
      scheduleTailDuplicateHealIfPossible(id, folderPath, loaded.record.turns as unknown[]);
    } else if (loaded.shedAttachmentBytes > 0) {
      scheduleFlush(new Set([id]), []);
    }
    return loaded.record;
  } catch (error) {
    reportPersistenceError('load-conversation', id, error);
    return null;
  }
}

function buildIndex(): Array<ConversationSummary> {
  return listStoredConversationSummaries();
}

export function getConversationCacheStats(): {
  cachedCount: number;
  totalSummaries: number;
  cachedBytes: number;
  maxCachedConversations: number;
  maxCachedBytes: number;
} {
  ensureInitialized();
  let cachedBytes = 0;
  for (const bytes of cacheBytes.values()) cachedBytes += bytes;
  return {
    cachedCount: cache.size,
    totalSummaries: summaryCache.size,
    cachedBytes,
    maxCachedConversations: MAX_CACHED_CONVERSATIONS,
    maxCachedBytes: MAX_CACHED_BYTES,
  };
}

export function updateStoredVisual(
  sessionId: string,
  visualId: string,
  patch: { html: string; title?: string; height?: number; variants?: unknown },
): boolean {
  const record = getOrLoadConversation(sessionId);
  if (!record || !Array.isArray(record.turns)) return false;
  const turns = record.turns as Array<Record<string, unknown>>;
  for (let t = turns.length - 1; t >= 0; t -= 1) {
    const turn = turns[t];
    if (!turn || typeof turn !== 'object') continue;
    const segments = turn.segments;
    if (!Array.isArray(segments)) continue;
    for (let s = segments.length - 1; s >= 0; s -= 1) {
      const segment = segments[s];
      if (!segment || typeof segment !== 'object') continue;
      const visual = (segment as Record<string, unknown>).visual;
      if (!visual || typeof visual !== 'object') continue;
      const candidate = visual as Record<string, unknown>;
      if (candidate.id !== visualId) continue;
      const { html } = patch;
      if (typeof html === 'string' && html.length >= INLINE_DATA_URL_LIMIT) {
        candidate.htmlRef = {
          hash: putBytes(Buffer.from(html, 'utf8'), 'text/html'),
          byteSize: Buffer.byteLength(html, 'utf8'),
        };
        delete candidate.html;
      } else {
        candidate.html = html;
        delete candidate.htmlRef;
      }
      if (patch.title !== undefined) candidate.title = patch.title;
      if (patch.height !== undefined) candidate.height = patch.height;
      if (patch.variants !== undefined) candidate.variants = patch.variants;
      candidate.replaces = true;
      record.updatedAt = Date.now();
      scheduleHeaderFlush(sessionId);
      if (t === turns.length - 1 && typeof turn.id === 'string') {
        scheduleTailTurnReplace(sessionId, turn.id, turn);
      } else {
        scheduleFlush(new Set([sessionId]), []);
      }
      return true;
    }
  }
  return false;
}

export function listStoredVisuals(sessionId: string): Array<{ id: string; title: string }> {
  const record = getOrLoadConversation(sessionId);
  if (!record || !Array.isArray(record.turns)) return [];
  const found: Array<{ id: string; title: string }> = [];
  const seen = new Set<string>();
  const turns = record.turns as Array<Record<string, unknown>>;
  for (let t = turns.length - 1; t >= 0; t -= 1) {
    const turn = turns[t];
    if (!turn || typeof turn !== 'object') continue;
    const segments = turn.segments;
    if (!Array.isArray(segments)) continue;
    for (let s = segments.length - 1; s >= 0; s -= 1) {
      const segment = segments[s];
      if (!segment || typeof segment !== 'object') continue;
      const visual = (segment as Record<string, unknown>).visual;
      if (!visual || typeof visual !== 'object') continue;
      const candidate = visual as Record<string, unknown>;
      if (typeof candidate.id !== 'string' || seen.has(candidate.id)) continue;
      seen.add(candidate.id);
      found.push({
        id: candidate.id,
        title: typeof candidate.title === 'string' ? candidate.title : 'Visual',
      });
    }
  }
  return found;
}

export interface ConversationSummary {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  providerId?: string;
  model?: string;
  workspaceId?: string;
  councilId?: string;
  councilRole?: 'main' | 'sub';
  councilAgentId?: string;
  rev?: number;
  turnCount: number;
  preview: string;
  settings?: Record<string, unknown>;
  compaction?: unknown;
  liveContext?: unknown;
}

function latestPreview(turns: unknown[]): string {
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const content = (turns[i] as { content?: unknown } | null)?.content;
    if (typeof content === 'string' && content.trim()) {
      const collapsed = content.trim().replace(/\s+/g, ' ');
      return collapsed.length > 120 ? collapsed.slice(0, 120) + '…' : collapsed;
    }
  }
  return '';
}

export function summarizeConversation(entry: StoredConversation): ConversationSummary {
  const turns = Array.isArray(entry.turns) ? entry.turns : [];
  return {
    id: entry.id,
    title: typeof entry.title === 'string' ? entry.title : 'Untitled',
    createdAt: typeof entry.createdAt === 'number' ? entry.createdAt : 0,
    updatedAt: typeof entry.updatedAt === 'number' ? entry.updatedAt : 0,
    providerId: typeof entry.providerId === 'string' ? entry.providerId : undefined,
    model: typeof entry.model === 'string' ? entry.model : undefined,
    workspaceId: typeof entry.workspaceId === 'string' ? entry.workspaceId : undefined,
    councilId: typeof entry.councilId === 'string' ? entry.councilId : undefined,
    councilRole: entry.councilRole === 'sub' ? 'sub' : entry.councilRole === 'main' ? 'main' : undefined,
    councilAgentId: typeof entry.councilAgentId === 'string' ? entry.councilAgentId : undefined,
    rev: typeof entry.rev === 'number' && Number.isFinite(entry.rev) ? entry.rev : undefined,
    turnCount: turns.length,
    preview: latestPreview(turns),
    ...(entry.settings && typeof entry.settings === 'object'
      ? { settings: entry.settings as Record<string, unknown> }
      : {}),
    ...(entry.compaction !== undefined ? { compaction: entry.compaction } : {}),
    ...(entry.liveContext !== undefined ? { liveContext: entry.liveContext } : {}),
  };
}

export interface ConversationConfigPatch {
  settings?: Record<string, unknown>;
  compaction?: unknown;
  hasCompaction?: boolean;
  trust?: unknown;
  hasTrust?: boolean;
  providerId?: string;
  model?: string;
  liveContext?: unknown;
  initialConversation?: StoredConversation;
}

export interface ConversationMetaPatch {
  id: string;
  title?: string;
  updatedAt?: number;
  rev?: number;
  providerId?: string;
  model?: string;
  workspaceId?: string | null;
  categoryId?: string | null;
  pinned?: boolean;
  councilId?: string;
  councilRole?: 'main' | 'sub';
  councilAgentId?: string;
  settings?: Record<string, unknown>;
  trust?: unknown;
  hasTrust?: boolean;
  compaction?: unknown;
  hasCompaction?: boolean;
  liveContext?: unknown;
  hasLiveContext?: boolean;
  harnessContext?: unknown;
  hasHarnessContext?: boolean;
}

export function patchConversationConfig(
  id: string,
  patch: ConversationConfigPatch,
): StoredConversation | null {
  if (!id || id.length > 96) return null;
  ensureInitialized();
  const existing = getOrLoadConversation(id);

  if (!existing) {
    if (!patch.initialConversation || !Array.isArray(patch.initialConversation.turns)) {
      return null;
    }
    const base = { ...patch.initialConversation, id } as Record<string, unknown> & { id: string };
    delete base.goals;
    delete base.todos;
    stripAttachmentDataUrls(base as StoredConversation);
    const baseSettings =
      typeof base.settings === 'object' && base.settings !== null
        ? (base.settings as Record<string, unknown>)
        : {};
    const baseAt = typeof base.updatedAt === 'number' && Number.isFinite(base.updatedAt) ? base.updatedAt : 0;
    const created: StoredConversation = {
      ...(base as StoredConversation),
      ...(patch.settings
        ? {
            settings: {
              ...baseSettings,
              ...patch.settings,
            },
          }
        : {}),
      ...(patch.hasCompaction
        ? { compaction: patch.compaction === null ? undefined : patch.compaction }
        : {}),
      ...(patch.hasTrust
        ? { trust: patch.trust === null ? undefined : patch.trust }
        : {}),
      ...(patch.providerId !== undefined ? { providerId: patch.providerId } : {}),
      ...(patch.model !== undefined ? { model: patch.model } : {}),
      ...(patch.liveContext !== undefined
        ? { liveContext: patch.liveContext === null ? undefined : patch.liveContext }
        : {}),
      rev: Math.max(1, typeof base.rev === 'number' && Number.isFinite(base.rev) ? base.rev : 1),
      updatedAt: Math.max(Date.now(), baseAt),
    };
    if (patch.hasCompaction && patch.compaction === null) delete created.compaction;
    if (patch.hasTrust && patch.trust === null) delete created.trust;
    if (patch.liveContext === null) delete created.liveContext;
    putInCache(id, created);
    scheduleFlush(new Set([id]), []);
    return created;
  }

  const next: StoredConversation = { ...existing };
  delete next.goals;
  delete next.todos;
  if (patch.settings) {
    const prevSettings =
      typeof existing.settings === 'object' && existing.settings !== null
        ? (existing.settings as Record<string, unknown>)
        : {};
    next.settings = { ...prevSettings, ...patch.settings };
  }
  if (patch.hasCompaction) {
    if (patch.compaction === null || patch.compaction === undefined) {
      delete next.compaction;
    } else {
      next.compaction = patch.compaction;
    }
  }
  if (patch.hasTrust) {
    if (patch.trust === null || patch.trust === undefined) {
      delete next.trust;
    } else {
      next.trust = patch.trust;
    }
  }
  if (patch.providerId !== undefined) next.providerId = patch.providerId;
  if (patch.model !== undefined) next.model = patch.model;
  if (patch.liveContext !== undefined) {
    if (patch.liveContext === null) delete next.liveContext;
    else next.liveContext = patch.liveContext;
  }
  const prevRev = typeof existing.rev === 'number' && Number.isFinite(existing.rev) ? existing.rev : 0;
  const prevAt = typeof existing.updatedAt === 'number' && Number.isFinite(existing.updatedAt) ? existing.updatedAt : 0;
  next.rev = prevRev + 1;
  next.updatedAt = Math.max(Date.now(), prevAt + 1);
  putInCache(id, next);
  const headerChanged =
    Boolean(patch.settings) ||
    Boolean(patch.hasTrust) ||
    patch.providerId !== undefined ||
    patch.model !== undefined ||
    patch.liveContext !== undefined;
  if (patch.hasCompaction && !headerChanged) {
    scheduleCompactionFlush(id);
  } else {
    scheduleHeaderFlush(id, { includeCompaction: Boolean(patch.hasCompaction) });
  }
  return next;
}

/**
 * Apply header/compaction-only delta patches from `/api/conversations/sync`
 * WITHOUT reading, parsing, or rewriting `chat-data.json`.
 */
export function applyConversationMetaPatches(patches: unknown[]): void {
  ensureInitialized();
  for (const raw of patches) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const patch = raw as Partial<ConversationMetaPatch>;
    if (typeof patch.id !== 'string' || !patch.id || patch.id.length > 96) continue;
    const target = getOrLoadHeaderRecord(patch.id);
    if (!target) continue;

    const existingAt = typeof target.updatedAt === 'number' ? target.updatedAt : 0;
    const existingRev = typeof target.rev === 'number' && Number.isFinite(target.rev) ? target.rev : 0;
    const incomingAt = typeof patch.updatedAt === 'number' ? patch.updatedAt : null;
    const incomingRev = typeof patch.rev === 'number' && Number.isFinite(patch.rev) ? patch.rev : null;

    // Reject stale metadata overwrites if server already holds a strictly newer revision/timestamp,
    // while still merging newer liveContext telemetry.
    const isStale =
      (incomingAt !== null && incomingAt < existingAt) ||
      (incomingAt === existingAt && incomingRev !== null && incomingRev < existingRev);
    if (isStale) {
      if (patch.hasLiveContext && patch.liveContext) {
        const chosen = chooseNewerLiveContext(patch.liveContext, target.liveContext);
        if (chosen !== target.liveContext) {
          target.liveContext = chosen;
          updateSummaryFromHeaderOrCache(patch.id, target);
          scheduleHeaderFlush(patch.id);
        }
      }
      continue;
    }

    if (typeof patch.title === 'string') target.title = patch.title;
    if (incomingAt !== null) target.updatedAt = Math.max(existingAt, incomingAt);
    if (incomingRev !== null) target.rev = Math.max(existingRev, incomingRev);
    if (typeof patch.providerId === 'string') target.providerId = patch.providerId;
    if (typeof patch.model === 'string') target.model = patch.model;
    if (patch.workspaceId !== undefined) {
      if (patch.workspaceId === null) delete target.workspaceId;
      else target.workspaceId = patch.workspaceId;
    }
    if (patch.categoryId !== undefined) {
      if (patch.categoryId === null) delete target.categoryId;
      else target.categoryId = patch.categoryId;
    }
    if (typeof patch.pinned === 'boolean') target.pinned = patch.pinned;
    if (typeof patch.councilId === 'string') target.councilId = patch.councilId;
    if (patch.councilRole === 'main' || patch.councilRole === 'sub') target.councilRole = patch.councilRole;
    if (typeof patch.councilAgentId === 'string') target.councilAgentId = patch.councilAgentId;
    if (patch.settings && typeof patch.settings === 'object' && !Array.isArray(patch.settings)) {
      const prevSettings =
        typeof target.settings === 'object' && target.settings !== null
          ? (target.settings as Record<string, unknown>)
          : {};
      target.settings = { ...prevSettings, ...patch.settings };
    }
    if (patch.hasTrust) {
      if (patch.trust === null || patch.trust === undefined) delete target.trust;
      else target.trust = patch.trust;
    }
    if (patch.hasLiveContext) {
      if (patch.liveContext === null || patch.liveContext === undefined) {
        delete target.liveContext;
      } else {
        target.liveContext = chooseNewerLiveContext(patch.liveContext, target.liveContext);
      }
    }
    if (patch.hasHarnessContext) {
      if (patch.harnessContext === null || patch.harnessContext === undefined) delete target.harnessContext;
      else target.harnessContext = patch.harnessContext;
    }
    let includeCompaction = false;
    if (patch.hasCompaction) {
      includeCompaction = true;
      if (patch.compaction === null || patch.compaction === undefined) delete target.compaction;
      else target.compaction = patch.compaction;
    }

    updateSummaryFromHeaderOrCache(patch.id, target);
    scheduleHeaderFlush(patch.id, { includeCompaction });
  }
}

function updateSummaryFromHeaderOrCache(id: string, record: Record<string, unknown> & { id: string }): void {
  if (Array.isArray(record.turns)) {
    summaryCache.set(id, summarizeConversation(record as StoredConversation));
    return;
  }
  const prevSummary = summaryCache.get(id);
  const mergedHeader = extractHeaderPayload(record, prevSummary?.turnCount, prevSummary?.preview);
  const nextSummary = summaryFromHeaderRecord(mergedHeader, record.compaction);
  if (nextSummary) {
    summaryCache.set(id, nextSummary);
  }
}

export function exportConversationCompaction(id: string): {
  kind: 'moriko-compaction-export';
  version: 1;
  exportedAt: string;
  sourceConversationId: string;
  compaction: PlanCompaction | null;
  compactionTurns: Array<Record<string, unknown>>;
} | null {
  const record = getStoredConversation(id);
  if (!record) return null;
  const compaction =
    record.compaction && typeof record.compaction === 'object'
      ? (record.compaction as PlanCompaction)
      : null;
  const turns = Array.isArray(record.turns) ? (record.turns as Array<Record<string, unknown>>) : [];
  const compactionTurns = turns.filter((t) => t && typeof t === 'object' && t.kind === 'compaction');
  return {
    kind: 'moriko-compaction-export',
    version: 1,
    exportedAt: new Date().toISOString(),
    sourceConversationId: id,
    compaction,
    compactionTurns,
  };
}

export function importConversationCompaction(
  id: string,
  payload: unknown,
  mode: 'replace' | 'merge' = 'replace',
): StoredConversation | null {
  const existing = getOrLoadConversation(id);
  if (!existing) return null;

  const raw = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
  const incomingCompactionRaw =
    raw.kind === 'moriko-compaction-export' && raw.compaction && typeof raw.compaction === 'object'
      ? (raw.compaction as Record<string, unknown>)
      : 'summary' in raw || 'checkpoints' in raw
        ? raw
        : null;
  if (!incomingCompactionRaw) return null;

  const rawCheckpoints = Array.isArray(incomingCompactionRaw.checkpoints)
    ? (incomingCompactionRaw.checkpoints as Array<Record<string, unknown>>)
    : [];
  const normalizedCheckpoints: PlanCompactionCheckpoint[] = rawCheckpoints
    .filter((cp) => cp && typeof cp === 'object' && typeof cp.summary === 'string' && cp.summary.trim().length > 0)
    .map((cp, idx) => ({
      id: typeof cp.id === 'string' && cp.id ? cp.id : `checkpoint-${idx + 1}`,
      index: typeof cp.index === 'number' && cp.index > 0 ? cp.index : idx + 1,
      summary: String(cp.summary),
      coveredTurnIds: Array.isArray(cp.coveredTurnIds)
        ? cp.coveredTurnIds.filter((tid): tid is string => typeof tid === 'string')
        : [],
      trigger:
        cp.trigger === 'threshold' || cp.trigger === 'context-limit' || cp.trigger === 'manual'
          ? cp.trigger
          : 'manual',
      createdAt: typeof cp.createdAt === 'number' ? cp.createdAt : Date.now(),
      ...(typeof cp.summaryTokens === 'number' ? { summaryTokens: cp.summaryTokens } : {}),
      ...(typeof cp.sourceTokens === 'number' ? { sourceTokens: cp.sourceTokens } : {}),
      ...(typeof cp.injected === 'boolean' ? { injected: cp.injected } : {}),
      ...(Array.isArray(cp.excludedSections)
        ? {
            excludedSections: cp.excludedSections.filter(
              (sec): sec is string => typeof sec === 'string' && sec.trim().length > 0,
            ),
          }
        : {}),
    }));

  let finalCheckpoints = normalizedCheckpoints;
  if (mode === 'merge' && existing.compaction && typeof existing.compaction === 'object') {
    const prevCps = Array.isArray((existing.compaction as PlanCompaction).checkpoints)
      ? ((existing.compaction as PlanCompaction).checkpoints ?? [])
      : [];
    const combined = [...prevCps, ...normalizedCheckpoints];
    finalCheckpoints = combined.map((cp, idx) => ({
      ...cp,
      id: `checkpoint-${idx + 1}`,
      index: idx + 1,
    }));
  }

  const globalExcludedSections = Array.isArray(incomingCompactionRaw.excludedSections)
    ? incomingCompactionRaw.excludedSections.filter(
        (sec): sec is string => typeof sec === 'string' && sec.trim().length > 0,
      )
    : undefined;

  const summary =
    finalCheckpoints.length > 0
      ? formatCumulativeSummary(finalCheckpoints, globalExcludedSections) ||
        formatAllCheckpointsSummary(finalCheckpoints)
      : typeof incomingCompactionRaw.summary === 'string'
        ? incomingCompactionRaw.summary
        : '';
  if (!summary.trim()) return null;

  const coveredTurnIds =
    finalCheckpoints.length > 0
      ? [...new Set(finalCheckpoints.flatMap((cp) => cp.coveredTurnIds))]
      : Array.isArray(incomingCompactionRaw.coveredTurnIds)
        ? incomingCompactionRaw.coveredTurnIds.filter((tid): tid is string => typeof tid === 'string')
        : [];

  const nextCompaction: PlanCompaction = {
    summary,
    coveredTurnIds,
    trigger:
      incomingCompactionRaw.trigger === 'threshold' ||
      incomingCompactionRaw.trigger === 'context-limit' ||
      incomingCompactionRaw.trigger === 'manual'
        ? incomingCompactionRaw.trigger
        : 'manual',
    createdAt: Date.now(),
    ...(finalCheckpoints.length > 0 ? { checkpoints: finalCheckpoints } : {}),
    ...(globalExcludedSections && globalExcludedSections.length > 0
      ? { excludedSections: globalExcludedSections }
      : {}),
  };

  const next: StoredConversation = {
    ...existing,
    compaction: nextCompaction,
    rev: (typeof existing.rev === 'number' && Number.isFinite(existing.rev) ? existing.rev : 0) + 1,
    updatedAt: Math.max(Date.now(), (typeof existing.updatedAt === 'number' ? existing.updatedAt : 0) + 1),
  };
  putInCache(id, next);
  scheduleCompactionFlush(id);
  return next;
}

function liveContextMeta(value: unknown): { at: number; hasBuckets: boolean; tokens: number } | null {
  if (typeof value !== 'object' || value === null) return null;
  const record = value as { at?: unknown; buckets?: unknown; liveContextTokens?: unknown };
  const at = typeof record.at === 'number' && Number.isFinite(record.at) ? record.at : 0;
  const tokens =
    typeof record.liveContextTokens === 'number' && Number.isFinite(record.liveContextTokens)
      ? record.liveContextTokens
      : 0;
  const hasBuckets = typeof record.buckets === 'object' && record.buckets !== null;
  return { at, hasBuckets, tokens };
}

function chooseNewerLiveContext(incoming: unknown, existing: unknown): unknown {
  if (existing === undefined) return incoming;
  if (incoming === undefined) return existing;
  const inMeta = liveContextMeta(incoming);
  const exMeta = liveContextMeta(existing);
  if (!exMeta) return incoming;
  if (!inMeta) return existing;
  if (inMeta.at !== exMeta.at) return inMeta.at > exMeta.at ? incoming : existing;
  if (inMeta.hasBuckets !== exMeta.hasBuckets) return inMeta.hasBuckets ? incoming : existing;
  return inMeta.tokens >= exMeta.tokens ? incoming : existing;
}

function lastTurnIdOf(turns: unknown): string | null {
  if (!Array.isArray(turns) || turns.length === 0) return null;
  const tail = turns[turns.length - 1];
  return typeof tail === 'object' && tail !== null && typeof (tail as { id?: unknown }).id === 'string'
    ? (tail as { id: string }).id
    : null;
}

function shouldAcceptSyncedEntry(entry: StoredConversation, existing: StoredConversation): boolean {
  const incomingAt = typeof entry.updatedAt === 'number' ? entry.updatedAt : null;
  const existingAt = typeof existing.updatedAt === 'number' ? existing.updatedAt : null;
  if (incomingAt !== null && existingAt !== null && incomingAt !== existingAt) {
    return incomingAt > existingAt;
  }
  const incomingRev = typeof entry.rev === 'number' && Number.isFinite(entry.rev) ? entry.rev : null;
  const existingRev = typeof existing.rev === 'number' && Number.isFinite(existing.rev) ? existing.rev : null;
  if (incomingRev !== null && existingRev !== null && incomingRev !== existingRev) {
    return incomingRev > existingRev;
  }
  if (incomingRev !== null && existingRev === null) return true;
  if (incomingRev === null && existingRev !== null) return false;
  const incomingTurns = Array.isArray(entry.turns) ? entry.turns.length : -1;
  const existingTurns = Array.isArray(existing.turns) ? existing.turns.length : -1;
  return incomingTurns >= existingTurns;
}

function mergeSyncedConversation(
  entry: StoredConversation,
  existing: StoredConversation,
): StoredConversation {
  const cleaned: StoredConversation = { ...entry };
  delete cleaned.goals;
  delete cleaned.todos;
  if (cleaned.liveContext !== undefined) {
    return { ...cleaned, liveContext: chooseNewerLiveContext(cleaned.liveContext, existing.liveContext) };
  }
  if (existing.liveContext === undefined) return cleaned;
  const entryTurns = Array.isArray(cleaned.turns) ? cleaned.turns.length : 0;
  const existingTurns = Array.isArray(existing.turns) ? existing.turns.length : 0;
  const sameTail =
    entryTurns >= existingTurns &&
    (existingTurns === 0 || lastTurnIdOf(cleaned.turns) === lastTurnIdOf(existing.turns));
  if (!sameTail) return cleaned;
  return { ...cleaned, liveContext: existing.liveContext };
}

export function setStoredLiveContext(id: string, liveContext: unknown, flush = false): void {
  if (!id || liveContext === undefined) return;
  const target = getOrLoadHeaderRecord(id);
  if (!target) return;
  target.liveContext = chooseNewerLiveContext(liveContext, target.liveContext);
  updateSummaryFromHeaderOrCache(id, target);
  if (flush) scheduleHeaderFlush(id);
}

export function replaceStoredLiveContext(
  id: string,
  liveContext: Record<string, unknown> | undefined,
  flush = true,
): Record<string, unknown> | undefined {
  if (!id) return undefined;
  const target = getOrLoadHeaderRecord(id);
  if (!target) return undefined;
  if (!liveContext) {
    delete target.liveContext;
    updateSummaryFromHeaderOrCache(id, target);
    if (flush) scheduleHeaderFlush(id);
    return undefined;
  }
  const prevAt = liveContextMeta(target.liveContext)?.at ?? 0;
  const rawAt = typeof liveContext.at === 'number' && Number.isFinite(liveContext.at) ? liveContext.at : Date.now();
  const nextLive = { ...liveContext, at: Math.max(Date.now(), rawAt, prevAt + 1) };
  target.liveContext = nextLive;
  updateSummaryFromHeaderOrCache(id, target);
  if (flush) scheduleHeaderFlush(id);
  return nextLive;
}

export function trimConversationReasoning(
  id: string,
  options?: { initialConversation?: StoredConversation },
): { conversation: StoredConversation; trimmed: number } | null {
  if (!id || id.length > 96) return null;
  ensureInitialized();
  let existing = getOrLoadConversation(id);
  if (!existing) {
    if (!options?.initialConversation || !Array.isArray(options.initialConversation.turns)) {
      return null;
    }
    const base = { ...options.initialConversation, id } as StoredConversation;
    delete base.goals;
    delete base.todos;
    stripAttachmentDataUrls(base);
    putInCache(id, base);
    existing = base;
  }
  const turns = Array.isArray(existing.turns) ? (existing.turns as PlanTurn[]) : [];
  const compaction =
    typeof existing.compaction === 'object' && existing.compaction !== null
      ? (existing.compaction as PlanCompaction)
      : undefined;
  const covered = allCoveredTurnIds(compaction);
  const { turns: nextTurns, trimmed } = stripReasoning(turns, covered);
  if (trimmed === 0) {
    return { conversation: existing, trimmed: 0 };
  }
  const prevRev = typeof existing.rev === 'number' && Number.isFinite(existing.rev) ? existing.rev : 0;
  const prevAt = typeof existing.updatedAt === 'number' && Number.isFinite(existing.updatedAt) ? existing.updatedAt : 0;
  const next: StoredConversation = {
    ...existing,
    turns: nextTurns,
    rev: prevRev + 1,
    updatedAt: Math.max(Date.now(), prevAt + 1),
  };
  putInCache(id, next);
  // Explicit user action stripping reasoning across historical turns -> streamed chunked rewrite.
  scheduleFlush(new Set([id]), []);
  return { conversation: next, trimmed };
}

export interface StoredToolSegmentSnapshot {
  id?: string;
  toolCallId?: string;
  serverName?: string;
  toolName: string;
  args?: string;
  summary?: string;
}

export interface DeleteConversationToolCallResult {
  conversation: StoredConversation;
  deleted: boolean;
  turnDeleted: boolean;
  deletedSegment?: StoredToolSegmentSnapshot;
  remainingNonCompactedToolSegments: StoredToolSegmentSnapshot[];
}

function isTurnEmptyAfterToolDelete(turn: Record<string, unknown>, keptSegments: unknown[]): boolean {
  if (keptSegments.length > 0) return false;
  if (typeof turn.content === 'string' && turn.content.trim().length > 0) return false;
  if (typeof turn.reasoning === 'string' && turn.reasoning.trim().length > 0) return false;
  if (typeof turn.error === 'string' && turn.error.trim().length > 0) return false;
  if (Array.isArray(turn.steers) && turn.steers.length > 0) return false;
  if (Array.isArray(turn.harnessEvents) && turn.harnessEvents.length > 0) return false;
  if (Array.isArray(turn.injections) && turn.injections.length > 0) return false;
  if (turn.mutedMeta || turn.outputFrozenMeta) return false;
  return true;
}

function collectNonCompactedToolSegments(
  turns: unknown[],
  compaction: PlanCompaction | undefined,
): StoredToolSegmentSnapshot[] {
  const covered = new Set(allCoveredTurnIds(compaction));
  const out: StoredToolSegmentSnapshot[] = [];
  for (const rawTurn of turns) {
    if (!rawTurn || typeof rawTurn !== 'object') continue;
    const turn = rawTurn as Record<string, unknown>;
    const turnId = typeof turn.id === 'string' ? turn.id : '';
    if (turnId && covered.has(turnId)) continue;
    if (!Array.isArray(turn.segments)) continue;
    for (const rawSeg of turn.segments) {
      if (!rawSeg || typeof rawSeg !== 'object') continue;
      const seg = rawSeg as Record<string, unknown>;
      if (seg.type !== 'tool' || typeof seg.toolName !== 'string') continue;
      out.push({
        ...(typeof seg.id === 'string' ? { id: seg.id } : {}),
        ...(typeof seg.toolCallId === 'string' ? { toolCallId: seg.toolCallId } : {}),
        ...(typeof seg.serverName === 'string' ? { serverName: seg.serverName } : {}),
        toolName: seg.toolName,
        ...(typeof seg.args === 'string' ? { args: seg.args } : {}),
        ...(typeof seg.summary === 'string' ? { summary: seg.summary } : {}),
      });
    }
  }
  return out;
}

export function deleteConversationToolCall(
  id: string,
  target: { turnId: string; segmentId?: string; toolCallId?: string },
  options?: { initialConversation?: StoredConversation },
): DeleteConversationToolCallResult | null {
  if (!id || id.length > 96) return null;
  ensureInitialized();
  let existing = getOrLoadConversation(id);
  if (!existing) {
    if (!options?.initialConversation || !Array.isArray(options.initialConversation.turns)) {
      return null;
    }
    const base = { ...options.initialConversation, id } as StoredConversation;
    delete base.goals;
    delete base.todos;
    stripAttachmentDataUrls(base);
    putInCache(id, base);
    existing = base;
  }

  const turns = Array.isArray(existing.turns) ? [...existing.turns] : [];
  const compaction =
    typeof existing.compaction === 'object' && existing.compaction !== null
      ? (existing.compaction as PlanCompaction)
      : undefined;

  const turnIndex = turns.findIndex(
    (entry) => Boolean(entry && typeof entry === 'object' && (entry as Record<string, unknown>).id === target.turnId),
  );
  if (turnIndex < 0) {
    return {
      conversation: existing,
      deleted: false,
      turnDeleted: false,
      remainingNonCompactedToolSegments: collectNonCompactedToolSegments(turns, compaction),
    };
  }

  const turn = turns[turnIndex] as Record<string, unknown>;
  const segments = Array.isArray(turn.segments) ? turn.segments : [];
  const segIndex = segments.findIndex((rawSeg) => {
    if (!rawSeg || typeof rawSeg !== 'object') return false;
    const seg = rawSeg as Record<string, unknown>;
    if (seg.type !== 'tool') return false;
    if (target.segmentId && seg.id === target.segmentId) return true;
    if (target.toolCallId && seg.toolCallId === target.toolCallId) return true;
    return false;
  });

  if (segIndex < 0) {
    return {
      conversation: existing,
      deleted: false,
      turnDeleted: false,
      remainingNonCompactedToolSegments: collectNonCompactedToolSegments(turns, compaction),
    };
  }

  const rawDeleted = segments[segIndex] as Record<string, unknown>;
  const deletedSegment: StoredToolSegmentSnapshot = {
    ...(typeof rawDeleted.id === 'string' ? { id: rawDeleted.id } : {}),
    ...(typeof rawDeleted.toolCallId === 'string' ? { toolCallId: rawDeleted.toolCallId } : {}),
    ...(typeof rawDeleted.serverName === 'string' ? { serverName: rawDeleted.serverName } : {}),
    toolName: typeof rawDeleted.toolName === 'string' ? rawDeleted.toolName : '',
    ...(typeof rawDeleted.args === 'string' ? { args: rawDeleted.args } : {}),
    ...(typeof rawDeleted.summary === 'string' ? { summary: rawDeleted.summary } : {}),
  };

  const keptSegments = segments.filter((_, idx) => idx !== segIndex);
  const turnDeleted = isTurnEmptyAfterToolDelete(turn, keptSegments);
  if (turnDeleted) {
    turns.splice(turnIndex, 1);
  } else {
    turns[turnIndex] = { ...turn, segments: keptSegments };
  }

  const prevRev = typeof existing.rev === 'number' && Number.isFinite(existing.rev) ? existing.rev : 0;
  const prevAt = typeof existing.updatedAt === 'number' && Number.isFinite(existing.updatedAt) ? existing.updatedAt : 0;
  const next: StoredConversation = {
    ...existing,
    turns,
    rev: prevRev + 1,
    updatedAt: Math.max(Date.now(), prevAt + 1),
  };
  putInCache(id, next);
  scheduleFlush(new Set([id]), []);
  return {
    conversation: next,
    deleted: true,
    turnDeleted,
    deletedSegment,
    remainingNonCompactedToolSegments: collectNonCompactedToolSegments(turns, compaction),
  };
}

export function listStoredConversations(): StoredConversation[] {
  ensureInitialized();
  const results: StoredConversation[] = [];
  for (const id of manifest?.order ?? []) {
    const rec = cache.get(id);
    if (rec) {
      results.push(rec);
      continue;
    }
    const folder = manifest?.folders[id];
    if (!folder) continue;
    try {
      const loaded = readConversationFromFolder(path.join(conversationDir, folder));
      if (loaded) results.push(loaded.record);
    } catch (error) {
      reportPersistenceError('list-conversations', id, error);
    }
  }
  return results;
}

export function listStoredConversationSummaries(): ConversationSummary[] {
  ensureInitialized();
  const out: ConversationSummary[] = [];
  const seen = new Set<string>();
  for (const id of manifest?.order ?? []) {
    seen.add(id);
    const live = cache.get(id);
    if (live) {
      const sum = summarizeConversation(live);
      summaryCache.set(id, sum);
      out.push(sum);
    } else {
      const sum = summaryCache.get(id);
      if (sum) out.push(sum);
    }
  }
  for (const [id, live] of cache.entries()) {
    if (seen.has(id)) continue;
    const sum = summarizeConversation(live);
    summaryCache.set(id, sum);
    out.push(sum);
  }
  return out;
}

export function getStoredConversation(id: string): StoredConversation | null {
  const record = getOrLoadConversation(id);
  if (!record) return null;
  const turns = record.turns;
  if (!Array.isArray(turns)) return record;
  const deduped = dedupeTurnsKeepLatest(turns);
  if (!deduped.hadDuplicates) return record;
  record.turns = deduped.turns;
  return record;
}

export function chatDirFor(sessionId: string): string | null {
  ensureInitialized();
  const folder = manifest?.folders[sessionId];
  return folder ? path.join(conversationDir, folder) : null;
}

export function ensureChatDirFor(sessionId: string): string | null {
  if (!/^[a-zA-Z0-9_-]{1,96}$/.test(sessionId)) return null;
  ensureInitialized();
  const active = manifest!;
  let folder = active.folders[sessionId];
  if (!folder) {
    const seq = active.nextSeq;
    active.nextSeq += 1;
    folder = chatFolderName(seq, Date.now());
    active.folders[sessionId] = folder;
    active.order.push(sessionId);
    try {
      atomicWriteJson(MANIFEST_FILE, {
        version: 1,
        nextSeq: active.nextSeq,
        order: [...active.order],
        folders: { ...active.folders },
      });
    } catch (error) {
      reportPersistenceError('ensure-chat-dir-manifest', sessionId, error);
    }
  }
  const dir = path.join(conversationDir, folder);
  try {
    mkdirSync(dir, { recursive: true });
  } catch (error) {
    reportPersistenceError('ensure-chat-dir-mkdir', sessionId, error);
  }
  return dir;
}

function appendMissingTurns(target: StoredConversation, incoming: StoredConversation): Array<Record<string, unknown>> {
  const existingTurns = Array.isArray(target.turns) ? (target.turns as unknown[]) : [];
  const incomingTurns = Array.isArray(incoming.turns) ? (incoming.turns as unknown[]) : [];
  if (incomingTurns.length === 0) return [];
  const known = new Set<string>();
  for (const turn of existingTurns) {
    const id = typeof turn === 'object' && turn !== null ? (turn as { id?: unknown }).id : null;
    if (typeof id === 'string') known.add(id);
  }
  const missing: Array<Record<string, unknown>> = [];
  for (const turn of incomingTurns) {
    const id = typeof turn === 'object' && turn !== null ? (turn as { id?: unknown }).id : null;
    if (typeof id !== 'string' || known.has(id)) continue;
    known.add(id);
    missing.push({ ...(turn as Record<string, unknown>) });
  }
  if (missing.length === 0) return [];
  target.turns = [...existingTurns, ...missing];
  return missing;
}

function classifyTurnsDiff(
  existingTurnsRaw: unknown,
  incomingTurnsRaw: unknown,
):
  | { kind: 'identical' }
  | { kind: 'append-only'; appended: Array<Record<string, unknown>> }
  | { kind: 'tail-replaced'; tailTurn: Record<string, unknown>; appended: Array<Record<string, unknown>> }
  | { kind: 'mutated' } {
  const existingTurns = Array.isArray(existingTurnsRaw) ? (existingTurnsRaw as Array<Record<string, unknown>>) : [];
  const incomingTurns = Array.isArray(incomingTurnsRaw) ? (incomingTurnsRaw as Array<Record<string, unknown>>) : [];
  if (incomingTurns.length < existingTurns.length) {
    return { kind: 'mutated' };
  }
  for (let i = 0; i < existingTurns.length; i += 1) {
    const ex = existingTurns[i];
    const inc = incomingTurns[i];
    if (!ex || !inc || ex.id !== inc.id) return { kind: 'mutated' };
    if (ex === inc) continue;
    const isLastExisting = i === existingTurns.length - 1;
    const exSegLen = Array.isArray(ex.segments) ? ex.segments.length : 0;
    const incSegLen = Array.isArray(inc.segments) ? inc.segments.length : 0;
    const turnChanged =
      (ex.content ?? '') !== (inc.content ?? '') ||
      (ex.reasoning ?? '') !== (inc.reasoning ?? '') ||
      exSegLen !== incSegLen ||
      (ex.finishReason ?? null) !== (inc.finishReason ?? null) ||
      (ex.error ?? null) !== (inc.error ?? null);
    if (turnChanged) {
      if (isLastExisting) {
        return {
          kind: 'tail-replaced',
          tailTurn: inc,
          appended: incomingTurns.slice(existingTurns.length),
        };
      }
      return { kind: 'mutated' };
    }
  }
  if (incomingTurns.length === existingTurns.length) {
    return { kind: 'identical' };
  }
  return {
    kind: 'append-only',
    appended: incomingTurns.slice(existingTurns.length),
  };
}

function compactionEquals(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a && !b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const ca = a as Record<string, unknown>;
  const cb = b as Record<string, unknown>;
  if (ca.createdAt !== cb.createdAt || ca.summary !== cb.summary) return false;
  return JSON.stringify(ca) === JSON.stringify(cb);
}

export function syncStoredConversations(
  upsert: unknown[],
  removeIds: unknown[],
): StoredConversation[] {
  ensureInitialized();
  const active = manifest!;
  const fullFlushIds = new Set<string>();
  const removedFolders: string[] = [];

  for (const id of removeIds) {
    if (typeof id !== 'string') continue;
    cache.delete(id);
    cacheBytes.delete(id);
    detachedHeaderRecords.delete(id);
    summaryCache.delete(id);
    const folder = active.folders[id];
    if (folder) {
      delete active.folders[id];
      active.order = active.order.filter((entry) => entry !== id);
      removedFolders.push(folder);
      manifestDirty = true;
    }
    tailCursors.delete(id);
    pendingTailAppends.delete(id);
    pendingTailTurnOps.delete(id);
    for (const key of [...sealedTailTurns]) {
      if (key.startsWith(`${id}:`)) sealedTailTurns.delete(key);
    }
    pendingHeaderFlushes.delete(id);
    pendingCompactionFlushes.delete(id);
  }

  for (const rawEntry of upsert) {
    if (!isStoredConversation(rawEntry)) continue;
    const entry: StoredConversation = { ...rawEntry };
    delete entry.goals;
    delete entry.todos;
    stripAttachmentDataUrls(entry);
    if (Array.isArray(entry.turns) && entry.turns.length > 1) {
      entry.turns = dedupeTurnsKeepLatest(entry.turns).turns;
    }
    const existing = getOrLoadConversation(entry.id);
    if (!existing) {
      putInCache(entry.id, entry);
      fullFlushIds.add(entry.id);
      continue;
    }
    if (!shouldAcceptSyncedEntry(entry, existing)) {
      const missing = appendMissingTurns(existing, entry);
      if (missing.length > 0) {
        summaryCache.set(existing.id, summarizeConversation(existing));
        for (const turn of missing) {
          scheduleTailTurnAppend(existing.id, turn);
        }
        scheduleHeaderFlush(existing.id);
      }
      continue;
    }
    const diff = classifyTurnsDiff(existing.turns, entry.turns);
    const compactionChanged = !compactionEquals(existing.compaction ?? null, entry.compaction ?? null);
    const merged = mergeSyncedConversation(entry, existing);
    putInCache(entry.id, merged);

    if (diff.kind === 'identical') {
      scheduleHeaderFlush(entry.id, { includeCompaction: compactionChanged });
    } else if (diff.kind === 'append-only') {
      for (const turn of diff.appended) {
        scheduleTailTurnAppend(entry.id, turn);
      }
      scheduleHeaderFlush(entry.id, { includeCompaction: compactionChanged });
    } else if (diff.kind === 'tail-replaced') {
      if (typeof diff.tailTurn.id === 'string') {
        scheduleTailTurnReplace(entry.id, diff.tailTurn.id, diff.tailTurn);
      }
      for (const turn of diff.appended) {
        scheduleTailTurnAppend(entry.id, turn);
      }
      scheduleHeaderFlush(entry.id, { includeCompaction: compactionChanged });
    } else {
      // Explicit mid-history mutation (user deleted/edited an earlier turn).
      fullFlushIds.add(entry.id);
    }
  }

  if (fullFlushIds.size > 0 || removedFolders.length > 0) {
    scheduleFlush(fullFlushIds, removedFolders);
  }
  return [...cache.values()];
}

function turnOrderKey(turn: { createdAt?: unknown; role?: unknown }): [number, number] {
  const createdAt = typeof turn.createdAt === 'number' ? turn.createdAt : 0;
  const role = turn.role;
  const roleRank = role === 'user' ? 0 : role === 'assistant' ? 1 : 2;
  return [createdAt, roleRank];
}

function turnInsertIndex(turns: unknown[], incoming: { createdAt?: unknown; role?: unknown }): number {
  const key = turnOrderKey(incoming);
  let lo = 0;
  let hi = turns.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const midKey = turnOrderKey(turns[mid] as { createdAt?: unknown; role?: unknown });
    const cmp = midKey[0] !== key[0] ? midKey[0] - key[0] : midKey[1] - key[1];
    if (cmp < 0) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function applyTurnPatches(patches: unknown[]): void {
  ensureInitialized();
  const fullFlushIds = new Set<string>();

  for (const raw of patches) {
    if (typeof raw !== 'object' || raw === null) continue;
    const patch = raw as {
      conversationId?: unknown;
      turnId?: unknown;
      turn?: unknown;
    };
    if (typeof patch.conversationId !== 'string' || patch.conversationId.length === 0) continue;
    if (typeof patch.turnId !== 'string' || patch.turnId.length === 0) continue;
    const record = getOrLoadConversation(patch.conversationId);
    if (!record) continue;

    const turns = (Array.isArray(record.turns) ? record.turns : []) as unknown[];
    const index = turns.findIndex(
      (entry) => typeof entry === 'object' && entry !== null && (entry as { id?: unknown }).id === patch.turnId,
    );

    if (patch.turn === null) {
      if (index === -1) continue;
      const isDeletingLastTurn = index === turns.length - 1 && turns.length >= 2;
      turns.splice(index, 1);
      record.turns = turns;
      const prevRev = typeof record.rev === 'number' && Number.isFinite(record.rev) ? record.rev : 0;
      const prevAt = typeof record.updatedAt === 'number' && Number.isFinite(record.updatedAt) ? record.updatedAt : 0;
      record.rev = prevRev + 1;
      record.updatedAt = Math.max(Date.now(), prevAt + 1);
      summaryCache.set(patch.conversationId, summarizeConversation(record));
      if (isDeletingLastTurn) {
        // Tail deletion can truncate directly after the new final turn instead of rewriting 200 MB!
        const newTail = turns[turns.length - 1] as Record<string, unknown>;
        if (newTail && typeof newTail.id === 'string') {
          scheduleTailTurnTruncateAfter(patch.conversationId, patch.turnId, newTail);
          scheduleHeaderFlush(patch.conversationId);
          continue;
        }
      }
      fullFlushIds.add(patch.conversationId);
      continue;
    }

    const turn = patch.turn;
    if (typeof turn !== 'object' || turn === null) continue;
    if (typeof (turn as { id?: unknown }).id !== 'string') continue;
    const cleanTurn = { ...(turn as Record<string, unknown>) };
    stripTurnPayloads(cleanTurn);
    const turnJsonLen = Buffer.byteLength(JSON.stringify(cleanTurn), 'utf8');
    if (turnJsonLen > MAX_TURN_JSON_BYTES) {
      reportPersistenceError(
        'turn-too-large',
        patch.conversationId,
        new Error(`Turn "${patch.turnId}" exceeds ${MAX_TURN_JSON_BYTES} bytes (${turnJsonLen}).`),
      );
      continue;
    }

    if (index === -1) {
      // Never append a standalone `kind: 'harness-event'` turn after a live unsealed
      // assistant tail turn — doing so shifts the disk tail away from the active turn
      // and breaks O(1) tail-seek segment appends.
      if (cleanTurn.kind === 'harness-event' && turns.length > 0) {
        const lastTurn = turns[turns.length - 1] as Record<string, unknown> | undefined;
        const lastId = typeof lastTurn?.id === 'string' ? lastTurn.id : '';
        const isLiveAssistantTail =
          lastTurn &&
          lastTurn.role === 'assistant' &&
          lastTurn.kind === undefined &&
          !lastTurn.finishReason &&
          !lastTurn.error &&
          (pendingTailAppends.has(patch.conversationId) ||
            (lastId !== '' && tailCursors.get(patch.conversationId)?.turnId === lastId));
        if (isLiveAssistantTail) {
          continue;
        }
      }
      const insertAt = turnInsertIndex(turns, cleanTurn as { createdAt?: unknown; role?: unknown });
      const isAppendingAtTail = insertAt === turns.length;
      turns.splice(insertAt, 0, cleanTurn);
      record.turns = turns;
      summaryCache.set(patch.conversationId, summarizeConversation(record));
      if (isAppendingAtTail) {
        scheduleTailTurnAppend(patch.conversationId, cleanTurn);
        scheduleHeaderFlush(patch.conversationId);
      } else {
        fullFlushIds.add(patch.conversationId);
      }
    } else if (index === turns.length - 1) {
      const existingTurn = turns[index] as Record<string, unknown> | undefined;
      const sealKey = `${patch.conversationId}:${patch.turnId}`;
      if (existingTurn && sealedTailTurns.has(sealKey) && isRedundantPostSealPatch(existingTurn, cleanTurn)) {
        const mergedTurn: Record<string, unknown> = {
          ...existingTurn,
          ...cleanTurn,
          ...(existingTurn.finishReason && !cleanTurn.finishReason ? { finishReason: existingTurn.finishReason } : {}),
          ...(existingTurn.error && !cleanTurn.error ? { error: existingTurn.error } : {}),
          ...(existingTurn.usage && !cleanTurn.usage ? { usage: existingTurn.usage } : {}),
        };
        turns[index] = mergedTurn;
        record.turns = turns;
        summaryCache.set(patch.conversationId, summarizeConversation(record));
        scheduleHeaderFlush(patch.conversationId);
        continue;
      }
      sealedTailTurns.delete(sealKey);
      turns[index] = cleanTurn;
      record.turns = turns;
      summaryCache.set(patch.conversationId, summarizeConversation(record));
      scheduleTailTurnReplace(patch.conversationId, patch.turnId, cleanTurn);
      scheduleHeaderFlush(patch.conversationId);
    } else if (index === turns.length - 2) {
      // Near-tail update (e.g. assistant turn updated right after user queued/sent next turn):
      // overwrite ONLY the final 2 turns at tail without rewriting the 200 MB prefix!
      turns[index] = cleanTurn;
      record.turns = turns;
      summaryCache.set(patch.conversationId, summarizeConversation(record));
      const finalTurn = turns[turns.length - 1] as Record<string, unknown>;
      scheduleTailSecondLastReplace(patch.conversationId, patch.turnId, cleanTurn, finalTurn);
      scheduleHeaderFlush(patch.conversationId);
    } else {
      turns[index] = cleanTurn;
      record.turns = turns;
      summaryCache.set(patch.conversationId, summarizeConversation(record));
      fullFlushIds.add(patch.conversationId);
    }
  }

  if (fullFlushIds.size > 0) {
    scheduleFlush(fullFlushIds, []);
  }
}

export function updateTurnInMemory(
  conversationId: string,
  turnId: string,
  turn: Record<string, unknown>,
): void {
  if (!conversationId || !turnId) return;
  const record = getOrLoadConversation(conversationId);
  if (!record) return;
  const turns = (Array.isArray(record.turns) ? record.turns : []) as unknown[];
  const index = turns.findIndex(
    (entry) => typeof entry === 'object' && entry !== null && (entry as { id?: unknown }).id === turnId,
  );
  if (index === -1) {
    turns.splice(turnInsertIndex(turns, turn as { createdAt?: unknown; role?: unknown }), 0, turn);
  } else {
    turns[index] = turn;
  }
  record.turns = turns;
  summaryCache.set(conversationId, summarizeConversation(record));
}

export function appendStoredTurnSegments(
  conversationId: string,
  turnId: string,
  newSegments: Array<Record<string, unknown>>,
  turnSnapshot?: Record<string, unknown>,
): void {
  if (!conversationId || !turnId || newSegments.length === 0) return;
  const record = getOrLoadConversation(conversationId);
  if (!record) return;

  const cleaned = newSegments.map((seg) => ({ ...seg }));
  stripTurnPayloads({ segments: cleaned });

  if (turnSnapshot) {
    const cleanTurn = { ...turnSnapshot };
    stripTurnPayloads(cleanTurn);
    updateTurnInMemory(conversationId, turnId, cleanTurn);
  } else {
    const turns = (Array.isArray(record.turns) ? record.turns : []) as unknown[];
    const existing = turns.find(
      (entry): entry is Record<string, unknown> =>
        typeof entry === 'object' && entry !== null && (entry as { id?: unknown }).id === turnId,
    );
    if (existing) {
      const prev = Array.isArray(existing.segments) ? (existing.segments as unknown[]) : [];
      existing.segments = [...prev, ...cleaned];
    }
  }

  const queued = pendingTailAppends.get(conversationId);
  if (queued && queued.turnId === turnId) {
    queued.segments.push(...cleaned);
    if (turnSnapshot) queued.snapshot = turnSnapshot;
  } else {
    pendingTailAppends.set(conversationId, {
      turnId,
      segments: cleaned,
      snapshot: turnSnapshot,
    });
  }
  scheduleTailAppendFlush();
}

function isRedundantPostSealPatch(
  existingTurn: Record<string, unknown>,
  incomingTurn: Record<string, unknown>,
): boolean {
  const exSegs = Array.isArray(existingTurn.segments) ? existingTurn.segments : [];
  const inSegs = Array.isArray(incomingTurn.segments) ? incomingTurn.segments : [];
  if (inSegs.length !== exSegs.length) return false;
  const exContent = typeof existingTurn.content === 'string' ? existingTurn.content : '';
  const inContent = typeof incomingTurn.content === 'string' ? incomingTurn.content : '';
  const exReasoning = typeof existingTurn.reasoning === 'string' ? existingTurn.reasoning : '';
  const inReasoning = typeof incomingTurn.reasoning === 'string' ? incomingTurn.reasoning : '';
  if (inContent.length > exContent.length || inReasoning.length > exReasoning.length) return false;
  if (inContent !== exContent && inContent.length + inReasoning.length !== exContent.length + exReasoning.length) {
    return false;
  }
  if (incomingTurn.error && incomingTurn.error !== existingTurn.error) return false;
  if (incomingTurn.finishReason && incomingTurn.finishReason !== existingTurn.finishReason) return false;
  return true;
}

export function sealStoredTurnTail(
  conversationId: string,
  turnId: string,
  remainingSegments: Array<Record<string, unknown>>,
  terminalMeta: TurnTerminalTailMeta,
  turnSnapshot: Record<string, unknown>,
): void {
  if (!conversationId || !turnId) return;
  const record = getOrLoadConversation(conversationId);
  if (!record) return;

  const cleanTurn = { ...turnSnapshot };
  stripTurnPayloads(cleanTurn);
  updateTurnInMemory(conversationId, turnId, cleanTurn);

  const cleanedRemaining = remainingSegments.map((seg) => ({ ...seg }));
  stripTurnPayloads({ segments: cleanedRemaining });

  const queuedSegs = pendingTailAppends.get(conversationId);
  let mergedRemaining = cleanedRemaining;
  if (queuedSegs && queuedSegs.turnId === turnId) {
    mergedRemaining = [...queuedSegs.segments, ...cleanedRemaining];
    pendingTailAppends.delete(conversationId);
  }

  const diskTurnFallback: Record<string, unknown> = { ...cleanTurn };
  if (Array.isArray(diskTurnFallback.segments) && diskTurnFallback.segments.length > 0) {
    delete diskTurnFallback.content;
    delete diskTurnFallback.reasoning;
  }

  sealedTailTurns.add(`${conversationId}:${turnId}`);
  scheduleTailTurnSeal(conversationId, turnId, mergedRemaining, terminalMeta, diskTurnFallback);
  scheduleHeaderFlush(conversationId);
}

export function getTailCursorStats(conversationId: string): {
  hasCursor: boolean;
  arrayCloseOffset: number;
  segmentCount: number;
  tailAppends: number;
  fullWrites: number;
} {
  const cursor = tailCursors.get(conversationId);
  const counters = tailStats.get(conversationId);
  return {
    hasCursor: Boolean(cursor),
    arrayCloseOffset: cursor?.arrayCloseOffset ?? -1,
    segmentCount: cursor?.segmentCount ?? 0,
    tailAppends: counters?.tailAppends ?? 0,
    fullWrites: counters?.fullWrites ?? 0,
  };
}

const TRASH_DIR = 'trash';
const TRASH_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

function trashDir(): string {
  return path.join(conversationDir, TRASH_DIR);
}

function sweepTrash(): void {
  try {
    if (!existsSync(trashDir())) return;
    const cutoff = Date.now() - TRASH_MAX_AGE_MS;
    for (const entry of readdirSync(trashDir(), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      try {
        if (statSync(path.join(trashDir(), entry.name)).mtimeMs < cutoff) {
          rmSync(path.join(trashDir(), entry.name), { recursive: true, force: true });
        }
      } catch (error) {
        reportPersistenceError('sweep-trash-item', entry.name, error);
      }
    }
  } catch (error) {
    reportPersistenceError('sweep-trash', TRASH_DIR, error);
  }
}

function moveToTrash(folder: string): void {
  const from = path.join(conversationDir, folder);
  if (!existsSync(from)) return;
  try {
    mkdirSync(trashDir(), { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    renameSync(from, path.join(trashDir(), `${folder}-${stamp}`));
  } catch (error) {
    reportPersistenceError('move-to-trash', folder, error);
  }
}

type TailTurnOp =
  | { op: 'append'; turnId: string; turn: Record<string, unknown> }
  | { op: 'replace-tail'; turnId: string; turn: Record<string, unknown> }
  | {
      op: 'seal-tail';
      turnId: string;
      remainingSegments: Array<Record<string, unknown>>;
      terminalMeta: TurnTerminalTailMeta;
      fullTurnFallback: Record<string, unknown>;
    }
  | {
      op: 'replace-second-last';
      turnId: string;
      turn: Record<string, unknown>;
      trailingTurn: Record<string, unknown>;
    }
  | {
      op: 'truncate-last';
      deletedTurnId: string;
      newTailTurn: Record<string, unknown>;
    };

const pendingFlushIds = new Set<string>();
const pendingRemovedFolders = new Set<string>();
const pendingHeaderFlushes = new Map<string, { includeCompaction: boolean }>();
const pendingCompactionFlushes = new Set<string>();
const tailCursors = new Map<string, JsonTailCursor>();
const pendingTailAppends = new Map<
  string,
  { turnId: string; segments: Array<Record<string, unknown>>; snapshot?: Record<string, unknown> }
>();
const pendingTailTurnOps = new Map<string, TailTurnOp[]>();
const sealedTailTurns = new Set<string>();
const tailStats = new Map<string, { tailAppends: number; fullWrites: number }>();
let manifestDirty = false;
let flushScheduled = false;
let tailFlushScheduled = false;
let headerFlushScheduled = false;
let compactionFlushScheduled = false;

function bumpTailStat(conversationId: string, field: 'tailAppends' | 'fullWrites'): void {
  const entry = tailStats.get(conversationId) ?? { tailAppends: 0, fullWrites: 0 };
  entry[field] += 1;
  tailStats.set(conversationId, entry);
}

function ensureFolderForId(id: string): string | null {
  const active = manifest!;
  if (active.folders[id]) return active.folders[id];
  const record = cache.get(id) ?? detachedHeaderRecords.get(id);
  if (!record) return null;
  const seq = active.nextSeq;
  active.nextSeq += 1;
  const folder = chatFolderName(
    seq,
    typeof record.createdAt === 'number' ? record.createdAt : 0,
  );
  active.folders[id] = folder;
  active.order.push(id);
  manifestDirty = true;
  return folder;
}

function scheduleCompactionFlush(id: string): void {
  ensureFolderForId(id);
  pendingCompactionFlushes.add(id);
  if (compactionFlushScheduled) return;
  compactionFlushScheduled = true;
  writeChain = writeChain
    .then(async () => {
      compactionFlushScheduled = false;
      const batch = [...pendingCompactionFlushes];
      pendingCompactionFlushes.clear();
      if (batch.length === 0) return;
      mkdirSync(conversationDir, { recursive: true });
      for (const convId of batch) {
        const record = cache.get(convId) ?? detachedHeaderRecords.get(convId);
        if (!record) continue;
        const folder = ensureFolderForId(convId);
        if (!folder) continue;
        const compactionPath = path.join(conversationDir, folder, COMPACTION_FILENAME);
        try {
          if (record.compaction && typeof record.compaction === 'object') {
            await atomicWriteJsonAsync(compactionPath, record.compaction, { pretty: true });
          } else if (existsSync(compactionPath)) {
            rmSync(compactionPath, { force: true });
          }
        } catch (error) {
          reportPersistenceError('flush-compaction', convId, error);
        }
      }
      evictConversationsIfNeeded();
    })
    .catch((error) => {
      reportPersistenceError('compaction-chain', 'batch', error);
    });
}

function scheduleHeaderFlush(id: string, opts?: { includeCompaction?: boolean }): void {
  ensureFolderForId(id);
  const prev = pendingHeaderFlushes.get(id);
  pendingHeaderFlushes.set(id, {
    includeCompaction: Boolean(prev?.includeCompaction || opts?.includeCompaction),
  });
  if (headerFlushScheduled) return;
  headerFlushScheduled = true;
  writeChain = writeChain
    .then(async () => {
      headerFlushScheduled = false;
      const batch = [...pendingHeaderFlushes.entries()];
      pendingHeaderFlushes.clear();
      if (batch.length === 0) return;
      mkdirSync(conversationDir, { recursive: true });
      for (const [convId, flags] of batch) {
        const record = cache.get(convId) ?? detachedHeaderRecords.get(convId);
        if (!record) continue;
        const folder = ensureFolderForId(convId);
        if (!folder) continue;
        const folderDir = path.join(conversationDir, folder);
        const sum = summaryCache.get(convId);
        try {
          await atomicWriteJsonAsync(
            path.join(folderDir, CHAT_HEADER_FILENAME),
            extractHeaderPayload(record, sum?.turnCount, sum?.preview),
          );
          if (flags.includeCompaction) {
            const compactionPath = path.join(folderDir, COMPACTION_FILENAME);
            if (record.compaction && typeof record.compaction === 'object') {
              await atomicWriteJsonAsync(compactionPath, record.compaction, { pretty: true });
            } else if (existsSync(compactionPath)) {
              rmSync(compactionPath, { force: true });
            }
          }
        } catch (error) {
          reportPersistenceError('flush-header', convId, error);
        }
      }
      if (manifestDirty && manifest) {
        manifestDirty = false;
        const order = [...manifest.order];
        const folders = Object.fromEntries(order.map((cid) => [cid, manifest!.folders[cid]]));
        await atomicWriteJsonAsync(MANIFEST_FILE, {
          version: 1,
          nextSeq: manifest.nextSeq,
          order,
          folders,
        });
      }
      await atomicWriteJsonAsync(INDEX_FILE, buildIndex());
      evictConversationsIfNeeded();
    })
    .catch((error) => {
      reportPersistenceError('header-chain', 'batch', error);
    });
}

function scheduleTailTurnAppend(conversationId: string, turn: Record<string, unknown>): void {
  const turnId = typeof turn.id === 'string' ? turn.id : '';
  if (!turnId) return;
  const list = pendingTailTurnOps.get(conversationId) ?? [];
  const last = list[list.length - 1];
  if (last && (last.op === 'append' || last.op === 'replace-tail') && last.turnId === turnId) {
    last.turn = turn;
  } else {
    list.push({ op: 'append', turnId, turn });
  }
  pendingTailTurnOps.set(conversationId, list);
  scheduleTailAppendFlush();
}

function scheduleTailTurnReplace(conversationId: string, turnId: string, turn: Record<string, unknown>): void {
  if (!turnId) return;
  const list = pendingTailTurnOps.get(conversationId) ?? [];
  const last = list[list.length - 1];
  if (last && (last.op === 'append' || last.op === 'replace-tail') && last.turnId === turnId) {
    last.turn = turn;
  } else {
    list.push({ op: 'replace-tail', turnId, turn });
  }
  pendingTailTurnOps.set(conversationId, list);
  scheduleTailAppendFlush();
}

function scheduleTailTurnSeal(
  conversationId: string,
  turnId: string,
  remainingSegments: Array<Record<string, unknown>>,
  terminalMeta: TurnTerminalTailMeta,
  fullTurnFallback: Record<string, unknown>,
): void {
  if (!turnId) return;
  const list = pendingTailTurnOps.get(conversationId) ?? [];
  const last = list[list.length - 1];
  if (last && last.op === 'seal-tail' && last.turnId === turnId) {
    last.remainingSegments.push(...remainingSegments);
    last.terminalMeta = terminalMeta;
    last.fullTurnFallback = fullTurnFallback;
  } else if (last && (last.op === 'append' || last.op === 'replace-tail') && last.turnId === turnId) {
    last.turn = fullTurnFallback;
  } else {
    list.push({
      op: 'seal-tail',
      turnId,
      remainingSegments,
      terminalMeta,
      fullTurnFallback,
    });
  }
  pendingTailTurnOps.set(conversationId, list);
  scheduleTailAppendFlush();
}

function scheduleTailSecondLastReplace(
  conversationId: string,
  turnId: string,
  turn: Record<string, unknown>,
  trailingTurn: Record<string, unknown>,
): void {
  if (!turnId) return;
  const list = pendingTailTurnOps.get(conversationId) ?? [];
  list.push({ op: 'replace-second-last', turnId, turn, trailingTurn });
  pendingTailTurnOps.set(conversationId, list);
  scheduleTailAppendFlush();
}

function scheduleTailTurnTruncateAfter(
  conversationId: string,
  deletedTurnId: string,
  newTailTurn: Record<string, unknown>,
): void {
  const list = pendingTailTurnOps.get(conversationId) ?? [];
  list.push({ op: 'truncate-last', deletedTurnId, newTailTurn });
  pendingTailTurnOps.set(conversationId, list);
  scheduleTailAppendFlush();
}

function setCursorAfterTurnWrite(
  id: string,
  filePath: string,
  turnId: string,
  cursor: JsonTailCursor | null,
  lastTurnStartOffset: number,
): void {
  if (cursor) {
    tailCursors.set(id, cursor);
  } else {
    tailCursors.set(id, {
      filePath,
      conversationId: id,
      turnId,
      arrayCloseOffset: -1,
      lastTurnStartOffset,
      hasItems: false,
      segmentCount: 0,
    });
  }
}

function findUnflushedSuffixAfterDiskTail(
  record: StoredConversation,
  diskTailTurnId: string | null,
  targetTurnId: string,
  targetTurn: Record<string, unknown>,
): Array<Record<string, unknown>> | null {
  const turns = Array.isArray(record.turns) ? (record.turns as Array<Record<string, unknown>>) : [];
  if (turns.length === 0) return null;
  const targetIdx = turns.findIndex((t) => t && t.id === targetTurnId);
  if (targetIdx === -1) return null;
  const startIdx =
    diskTailTurnId === null
      ? 0
      : (() => {
          const diskIdx = turns.findIndex((t) => t && t.id === diskTailTurnId);
          return diskIdx >= 0 && diskIdx < targetIdx ? diskIdx + 1 : -1;
        })();
  if (startIdx < 0 || startIdx > targetIdx) return null;
  const out: Array<Record<string, unknown>> = [];
  for (let i = startIdx; i <= targetIdx; i += 1) {
    if (i === targetIdx) {
      out.push(targetTurn);
    } else {
      const clean = { ...turns[i]! };
      stripTurnPayloads(clean);
      out.push(clean);
    }
  }
  return out;
}

function scheduleTailAppendFlush(): void {
  if (tailFlushScheduled || (pendingTailAppends.size === 0 && pendingTailTurnOps.size === 0)) return;
  tailFlushScheduled = true;
  writeChain = writeChain
    .then(async () => {
      tailFlushScheduled = false;
      const segEntries = [...pendingTailAppends.entries()];
      pendingTailAppends.clear();
      const turnOpsEntries = [...pendingTailTurnOps.entries()];
      pendingTailTurnOps.clear();
      if (turnOpsEntries.length === 0 && segEntries.length === 0) return;
      mkdirSync(conversationDir, { recursive: true });

      const turnOpConversationIds = new Set(turnOpsEntries.map(([cid]) => cid));

      // 1) Process incremental segment batches first (unless a full terminal turn op is already queued for this turn).
      for (const [id, batch] of segEntries) {
        if (pendingFlushIds.has(id)) continue;
        // If `flushTerminal` already queued a final `replace-tail` / `append` for this exact turnId,
        // let `turnOpsEntries` write the complete final turn once rather than double-writing.
        const pendingOpsForConv = turnOpsEntries.find(([cid]) => cid === id)?.[1];
        if (
          pendingOpsForConv?.some(
            (op) => (op.op === 'append' || op.op === 'replace-tail' || op.op === 'seal-tail') && op.turnId === batch.turnId,
          )
        ) {
          continue;
        }

        const record = cache.get(id);
        if (!record) continue;
        const folder = ensureFolderForId(id);
        if (!folder) continue;
        const folderDir = path.join(conversationDir, folder);
        const filePath = path.join(folderDir, CHAT_DATA_FILENAME);

        if (!existsSync(filePath)) {
          try {
            const pureContext = extractPureContextPayload(record);
            const nextCursor = await writeCanonicalConversationFile(filePath, pureContext, batch.turnId);
            if (nextCursor) tailCursors.set(id, nextCursor);
            await atomicWriteJsonAsync(path.join(folderDir, CHAT_HEADER_FILENAME), extractHeaderPayload(record));
            bumpTailStat(id, 'fullWrites');
          } catch (error) {
            reportPersistenceError('create-initial-chat-data', id, error);
          }
          continue;
        }

        let existingCursor = tailCursors.get(id);
        if (!existingCursor || existingCursor.turnId !== batch.turnId || existingCursor.filePath !== filePath) {
          const probe = await probeJsonTailCursorFromDisk(filePath, id);
          if (!probe.ok) {
            reportPersistenceError(
              'segment-tail-probe',
              id,
              new Error(`Cannot probe tail of ${filePath}: ${probe.reason}`),
            );
            continue;
          }
          if (probe.turnId === batch.turnId) {
            if (probe.cursor && probe.cursor.arrayCloseOffset >= 0) {
              existingCursor = probe.cursor;
              tailCursors.set(id, existingCursor);
            } else if (probe.lastTurnStartOffset >= 10) {
              const cleanSnap: Record<string, unknown> = batch.snapshot
                ? { ...batch.snapshot }
                : { ...(probe.turn ?? {}), id: batch.turnId, role: 'assistant', segments: batch.segments };
              stripTurnPayloads(cleanSnap);
              const repRes = await replaceLastTurnAtJsonTail(filePath, id, probe.lastTurnStartOffset, cleanSnap);
              if (!repRes.ok) {
                reportPersistenceError('segment-canonicalize-tail', id, new Error(repRes.reason));
                continue;
              }
              setCursorAfterTurnWrite(id, filePath, batch.turnId, repRes.cursor, repRes.lastTurnStartOffset);
              bumpTailStat(id, 'tailAppends');
              continue;
            }
          } else {
            const seedTurn: Record<string, unknown> = batch.snapshot
              ? { ...batch.snapshot, segments: batch.segments }
              : { id: batch.turnId, role: 'assistant', createdAt: Date.now(), segments: batch.segments };
            if (Array.isArray(seedTurn.segments) && seedTurn.segments.length > 0) {
              delete seedTurn.content;
              delete seedTurn.reasoning;
            }
            stripTurnPayloads(seedTurn);
            const suffix = findUnflushedSuffixAfterDiskTail(
              record,
              probe.emptyTurns ? null : probe.turnId,
              batch.turnId,
              seedTurn,
            );
            if (!suffix || suffix.length === 0) {
              // Self-heal if a trailing `kind: 'harness-event'` turn was previously written
              // after this live assistant turn on disk: replace from the previous turn's offset
              // so the active assistant turn returns to the tail without a full-file rewrite.
              if (
                probe.turn &&
                probe.turn.kind === 'harness-event' &&
                probe.previousTurnId === batch.turnId &&
                probe.previousTurnStartOffset >= 10
              ) {
                const turnsArr = Array.isArray(record.turns)
                  ? (record.turns as Array<Record<string, unknown>>)
                  : [];
                const cleanedTurns = turnsArr.filter(
                  (t) => !(t && t.kind === 'harness-event' && t.id === probe.turnId),
                );
                record.turns = cleanedTurns;
                const healTurn: Record<string, unknown> = batch.snapshot
                  ? { ...batch.snapshot }
                  : { ...seedTurn };
                stripTurnPayloads(healTurn);
                const repRes = await replaceLastTurnAtJsonTail(
                  filePath,
                  id,
                  probe.previousTurnStartOffset,
                  healTurn,
                );
                if (repRes.ok) {
                  setCursorAfterTurnWrite(id, filePath, batch.turnId, repRes.cursor, repRes.lastTurnStartOffset);
                  bumpTailStat(id, 'tailAppends');
                  continue;
                }
              }
              reportPersistenceError(
                'segment-tail-order',
                id,
                new Error(`Disk tail turn "${probe.turnId}" does not precede segment batch turn "${batch.turnId}".`),
              );
              continue;
            }
            let okAll = true;
            for (const stepTurn of suffix) {
              const appendRes = await appendTurnToJsonTail(filePath, id, stepTurn);
              if (!appendRes.ok) {
                reportPersistenceError('segment-seed-turn', id, new Error(appendRes.reason));
                okAll = false;
                break;
              }
              setCursorAfterTurnWrite(
                id,
                filePath,
                String(stepTurn.id),
                appendRes.cursor,
                appendRes.lastTurnStartOffset,
              );
              bumpTailStat(id, 'tailAppends');
            }
            if (okAll) continue;
            continue;
          }
        }

        if (existingCursor && existingCursor.turnId === batch.turnId && existingCursor.arrayCloseOffset >= 0) {
          const outcome = await appendSegmentsToJsonTail(existingCursor, batch.segments);
          if (outcome.ok) {
            tailCursors.set(id, outcome.cursor);
            bumpTailStat(id, 'tailAppends');
            continue;
          }
          // Re-probe tail once in case file tail offset shifted, and replace ONLY the last turn (never full file).
          const reprobe = await probeJsonTailCursorFromDisk(filePath, id);
          if (reprobe.ok && reprobe.turnId === batch.turnId && reprobe.lastTurnStartOffset >= 10 && batch.snapshot) {
            const cleanSnap = { ...batch.snapshot };
            stripTurnPayloads(cleanSnap);
            const repRes = await replaceLastTurnAtJsonTail(filePath, id, reprobe.lastTurnStartOffset, cleanSnap);
            if (repRes.ok) {
              setCursorAfterTurnWrite(id, filePath, batch.turnId, repRes.cursor, repRes.lastTurnStartOffset);
              bumpTailStat(id, 'tailAppends');
              continue;
            }
            reportPersistenceError('segment-reprobe-replace', id, new Error(repRes.reason));
          } else {
            tailCursors.delete(id);
            reportPersistenceError('segment-tail-append', id, new Error(outcome.reason));
          }
        }
      }

      // 2) Process turn-level tail operations (append, replace-tail, replace-second-last, truncate-last).
      for (const [id, ops] of turnOpsEntries) {
        if (pendingFlushIds.has(id)) continue;
        const record = cache.get(id);
        if (!record) continue;
        const folder = ensureFolderForId(id);
        if (!folder) continue;
        const folderDir = path.join(conversationDir, folder);
        const filePath = path.join(folderDir, CHAT_DATA_FILENAME);

        if (!existsSync(filePath)) {
          try {
            const pureContext = extractPureContextPayload(record);
            const lastId = lastTurnIdOf(record.turns) ?? undefined;
            const nextCursor = await writeCanonicalConversationFile(filePath, pureContext, lastId);
            if (nextCursor) tailCursors.set(id, nextCursor);
            cacheBytes.set(id, estimateFileBytes(folder));
            bumpTailStat(id, 'fullWrites');
          } catch (error) {
            reportPersistenceError('create-chat-data-from-turnop', id, error);
          }
          continue;
        }

        for (const item of ops) {
          if (item.op === 'truncate-last') {
            const probe = await probeJsonTailCursorFromDisk(filePath, id);
            if (!probe.ok) {
              reportPersistenceError('truncate-last-probe', id, new Error(probe.reason));
              continue;
            }
            if (
              probe.turnId === item.deletedTurnId &&
              probe.previousTurnId === item.newTailTurn.id &&
              probe.previousTurnStartOffset >= 10
            ) {
              const res = await replaceLastTurnAtJsonTail(
                filePath,
                id,
                probe.previousTurnStartOffset,
                item.newTailTurn,
              );
              if (res.ok) {
                setCursorAfterTurnWrite(
                  id,
                  filePath,
                  String(item.newTailTurn.id),
                  res.cursor,
                  res.lastTurnStartOffset,
                );
                cacheBytes.set(id, estimateFileBytes(folder));
                bumpTailStat(id, 'tailAppends');
                continue;
              }
              reportPersistenceError('truncate-last-write', id, new Error(res.reason));
            }
            continue;
          }

          if (item.op === 'replace-second-last') {
            const probe = await probeJsonTailCursorFromDisk(filePath, id);
            if (!probe.ok) {
              reportPersistenceError('replace-second-last-probe', id, new Error(probe.reason));
              continue;
            }
            if (probe.previousTurnId === item.turnId && probe.previousTurnStartOffset >= 10) {
              const res = await replaceLastTurnAtJsonTail(
                filePath,
                id,
                probe.previousTurnStartOffset,
                item.turn,
                [item.trailingTurn],
              );
              if (res.ok) {
                setCursorAfterTurnWrite(
                  id,
                  filePath,
                  String(item.trailingTurn.id),
                  res.cursor,
                  res.lastTurnStartOffset,
                );
                cacheBytes.set(id, estimateFileBytes(folder));
                bumpTailStat(id, 'tailAppends');
                continue;
              }
              reportPersistenceError('replace-second-last-write', id, new Error(res.reason));
            } else if (probe.turnId === item.turnId && probe.lastTurnStartOffset >= 10) {
              const res = await replaceLastTurnAtJsonTail(
                filePath,
                id,
                probe.lastTurnStartOffset,
                item.turn,
                [item.trailingTurn],
              );
              if (res.ok) {
                setCursorAfterTurnWrite(
                  id,
                  filePath,
                  String(item.trailingTurn.id),
                  res.cursor,
                  res.lastTurnStartOffset,
                );
                cacheBytes.set(id, estimateFileBytes(folder));
                bumpTailStat(id, 'tailAppends');
                continue;
              }
              reportPersistenceError('replace-second-last-append-write', id, new Error(res.reason));
            } else {
              reportPersistenceError(
                'replace-second-last-mismatch',
                id,
                new Error(`Expected "${item.turnId}" near disk tail, found "${probe.previousTurnId}" / "${probe.turnId}".`),
              );
            }
            continue;
          }

          const existingCursor = tailCursors.get(id);

          if (item.op === 'seal-tail') {
            if (
              existingCursor &&
              existingCursor.turnId === item.turnId &&
              existingCursor.arrayCloseOffset >= 0
            ) {
              const res = await sealTurnAtJsonTail(
                existingCursor,
                item.remainingSegments,
                item.terminalMeta,
              );
              if (res.ok) {
                tailCursors.set(id, res.cursor);
                cacheBytes.set(id, estimateFileBytes(folder));
                bumpTailStat(id, 'tailAppends');
                continue;
              }
            }

            const probe = await probeJsonTailCursorFromDisk(filePath, id);
            if (!probe.ok) {
              reportPersistenceError('seal-tail-probe', id, new Error(probe.reason));
              continue;
            }

            if (probe.turnId === item.turnId) {
              if (probe.cursor && probe.cursor.arrayCloseOffset >= 0) {
                const res = await sealTurnAtJsonTail(
                  probe.cursor,
                  item.remainingSegments,
                  item.terminalMeta,
                );
                if (res.ok) {
                  tailCursors.set(id, res.cursor);
                  cacheBytes.set(id, estimateFileBytes(folder));
                  bumpTailStat(id, 'tailAppends');
                  continue;
                }
              }
              if (probe.lastTurnStartOffset >= 10) {
                const targetOffset =
                  probe.previousTurnId === item.turnId && probe.previousTurnStartOffset >= 10
                    ? probe.previousTurnStartOffset
                    : probe.lastTurnStartOffset;
                const res = await replaceLastTurnAtJsonTail(filePath, id, targetOffset, item.fullTurnFallback);
                if (!res.ok) {
                  reportPersistenceError('seal-tail-replace-fallback', id, new Error(res.reason));
                  continue;
                }
                setCursorAfterTurnWrite(id, filePath, item.turnId, res.cursor, res.lastTurnStartOffset);
                cacheBytes.set(id, estimateFileBytes(folder));
                bumpTailStat(id, 'tailAppends');
                continue;
              }
            }

            if (probe.previousTurnId === item.turnId && probe.previousTurnStartOffset >= 10 && probe.turn) {
              const res = await replaceLastTurnAtJsonTail(
                filePath,
                id,
                probe.previousTurnStartOffset,
                item.fullTurnFallback,
                [probe.turn],
              );
              if (!res.ok) {
                reportPersistenceError('seal-tail-with-successor', id, new Error(res.reason));
                continue;
              }
              setCursorAfterTurnWrite(
                id,
                filePath,
                String(probe.turnId),
                res.cursor,
                res.lastTurnStartOffset,
              );
              cacheBytes.set(id, estimateFileBytes(folder));
              bumpTailStat(id, 'tailAppends');
              continue;
            }

            const suffix = findUnflushedSuffixAfterDiskTail(
              record,
              probe.emptyTurns ? null : probe.turnId,
              item.turnId,
              item.fullTurnFallback,
            );
            if (suffix && suffix.length > 0) {
              for (const stepTurn of suffix) {
                const appendRes = await appendTurnToJsonTail(filePath, id, stepTurn);
                if (!appendRes.ok) {
                  reportPersistenceError('seal-tail-initial-append', id, new Error(appendRes.reason));
                  break;
                }
                setCursorAfterTurnWrite(
                  id,
                  filePath,
                  String(stepTurn.id),
                  appendRes.cursor,
                  appendRes.lastTurnStartOffset,
                );
                cacheBytes.set(id, estimateFileBytes(folder));
                bumpTailStat(id, 'tailAppends');
              }
              continue;
            }

            reportPersistenceError(
              'seal-tail-order-mismatch',
              id,
              new Error(`Cannot tail-seal turn "${item.turnId}" when disk tail is "${probe.turnId}".`),
            );
            continue;
          }

          if (item.op === 'append') {
            // Guard against duplicate append when cursor or disk ALREADY has `item.turnId` at the tail.
            if (
              existingCursor &&
              existingCursor.turnId === item.turnId &&
              typeof existingCursor.lastTurnStartOffset === 'number' &&
              existingCursor.lastTurnStartOffset >= 10
            ) {
              const rep = await replaceLastTurnAtJsonTail(
                filePath,
                id,
                existingCursor.lastTurnStartOffset,
                item.turn,
              );
              if (rep.ok) {
                setCursorAfterTurnWrite(id, filePath, item.turnId, rep.cursor, rep.lastTurnStartOffset);
                cacheBytes.set(id, estimateFileBytes(folder));
                bumpTailStat(id, 'tailAppends');
                continue;
              }
            }
            if (!existingCursor) {
              const probe = await probeJsonTailCursorFromDisk(filePath, id);
              if (!probe.ok) {
                reportPersistenceError('append-tail-probe', id, new Error(probe.reason));
                continue;
              }
              if (probe.turnId === item.turnId && probe.lastTurnStartOffset >= 10) {
                const rep = await replaceLastTurnAtJsonTail(filePath, id, probe.lastTurnStartOffset, item.turn);
                if (!rep.ok) {
                  reportPersistenceError('append-dedupe-replace', id, new Error(rep.reason));
                  continue;
                }
                setCursorAfterTurnWrite(id, filePath, item.turnId, rep.cursor, rep.lastTurnStartOffset);
                cacheBytes.set(id, estimateFileBytes(folder));
                bumpTailStat(id, 'tailAppends');
                continue;
              }
            }

            const res = await appendTurnToJsonTail(filePath, id, item.turn);
            if (!res.ok) {
              reportPersistenceError('append-turn-tail', id, new Error(res.reason));
              continue;
            }
            setCursorAfterTurnWrite(id, filePath, item.turnId, res.cursor, res.lastTurnStartOffset);
            cacheBytes.set(id, estimateFileBytes(folder));
            bumpTailStat(id, 'tailAppends');
            continue;
          }

          // `item.op === 'replace-tail'`
          if (
            existingCursor &&
            existingCursor.turnId === item.turnId &&
            typeof existingCursor.lastTurnStartOffset === 'number' &&
            existingCursor.lastTurnStartOffset >= 10
          ) {
            const res = await replaceLastTurnAtJsonTail(
              filePath,
              id,
              existingCursor.lastTurnStartOffset,
              item.turn,
            );
            if (res.ok) {
              setCursorAfterTurnWrite(id, filePath, item.turnId, res.cursor, res.lastTurnStartOffset);
              cacheBytes.set(id, estimateFileBytes(folder));
              bumpTailStat(id, 'tailAppends');
              continue;
            }
          }

          // In-memory cursor missing or pointing to an earlier turn: ALWAYS probe disk tail first
          // so we NEVER blindly append a duplicate copy of a turn that is already on disk!
          const probe = await probeJsonTailCursorFromDisk(filePath, id);
          if (!probe.ok) {
            reportPersistenceError('replace-tail-probe', id, new Error(probe.reason));
            continue;
          }

          if (probe.turnId === item.turnId && probe.lastTurnStartOffset >= 10) {
            // Heal adjacent duplicate if disk had `[item.turnId, item.turnId]` at the tail.
            const targetOffset =
              probe.previousTurnId === item.turnId && probe.previousTurnStartOffset >= 10
                ? probe.previousTurnStartOffset
                : probe.lastTurnStartOffset;
            const res = await replaceLastTurnAtJsonTail(filePath, id, targetOffset, item.turn);
            if (!res.ok) {
              reportPersistenceError('replace-tail-disk-recovered', id, new Error(res.reason));
              continue;
            }
            setCursorAfterTurnWrite(id, filePath, item.turnId, res.cursor, res.lastTurnStartOffset);
            cacheBytes.set(id, estimateFileBytes(folder));
            bumpTailStat(id, 'tailAppends');
            continue;
          }

          if (probe.previousTurnId === item.turnId && probe.previousTurnStartOffset >= 10 && probe.turn) {
            // Another turn (e.g. next user message) already landed after `item.turnId` on disk.
            const res = await replaceLastTurnAtJsonTail(
              filePath,
              id,
              probe.previousTurnStartOffset,
              item.turn,
              [probe.turn],
            );
            if (!res.ok) {
              reportPersistenceError('replace-tail-with-successor', id, new Error(res.reason));
              continue;
            }
            setCursorAfterTurnWrite(
              id,
              filePath,
              String(probe.turnId),
              res.cursor,
              res.lastTurnStartOffset,
            );
            cacheBytes.set(id, estimateFileBytes(folder));
            bumpTailStat(id, 'tailAppends');
            continue;
          }

          const suffix = findUnflushedSuffixAfterDiskTail(
            record,
            probe.emptyTurns ? null : probe.turnId,
            item.turnId,
            item.turn,
          );
          if (suffix && suffix.length > 0) {
            for (const stepTurn of suffix) {
              const appendRes = await appendTurnToJsonTail(filePath, id, stepTurn);
              if (!appendRes.ok) {
                reportPersistenceError('replace-tail-initial-append', id, new Error(appendRes.reason));
                break;
              }
              setCursorAfterTurnWrite(
                id,
                filePath,
                String(stepTurn.id),
                appendRes.cursor,
                appendRes.lastTurnStartOffset,
              );
              cacheBytes.set(id, estimateFileBytes(folder));
              bumpTailStat(id, 'tailAppends');
            }
            continue;
          }

          reportPersistenceError(
            'replace-tail-order-mismatch',
            id,
            new Error(`Cannot tail-replace turn "${item.turnId}" when disk tail is "${probe.turnId}".`),
          );
        }
      }

      for (const cid of turnOpConversationIds) {
        const folder = manifest?.folders[cid];
        if (folder && cache.has(cid)) {
          cacheBytes.set(cid, estimateFileBytes(folder));
        }
      }

      if (manifestDirty && manifest) {
        manifestDirty = false;
        const order = [...manifest.order];
        const folders = Object.fromEntries(order.map((id) => [id, manifest!.folders[id]]));
        await atomicWriteJsonAsync(MANIFEST_FILE, {
          version: 1,
          nextSeq: manifest.nextSeq,
          order,
          folders,
        });
      }
    })
    .catch((error) => {
      reportPersistenceError('tail-flush-chain', 'batch', error);
    });
}

function scheduleFlush(changed: Set<string>, removedFolders: string[]): void {
  mkdirSync(conversationDir, { recursive: true });
  for (const id of changed) {
    pendingFlushIds.add(id);
    tailCursors.delete(id);
    pendingTailAppends.delete(id);
    pendingTailTurnOps.delete(id);
    for (const key of [...sealedTailTurns]) {
      if (key.startsWith(`${id}:`)) sealedTailTurns.delete(key);
    }
    ensureFolderForId(id);
  }
  for (const folder of removedFolders) {
    pendingRemovedFolders.add(folder);
    manifestDirty = true;
  }
  if (flushScheduled || (pendingFlushIds.size === 0 && pendingRemovedFolders.size === 0)) {
    return;
  }
  flushScheduled = true;
  writeChain = writeChain
    .then(async () => {
      flushScheduled = false;
      const batchIds = [...pendingFlushIds];
      const batchFolders = [...pendingRemovedFolders];
      pendingFlushIds.clear();
      pendingRemovedFolders.clear();
      const activeManifest = manifest!;
      const nextSeq = activeManifest.nextSeq;
      const order = [...activeManifest.order];
      const folders = Object.fromEntries(order.map((id) => [id, activeManifest.folders[id]]));
      for (const id of batchIds) {
        const folder = folders[id];
        if (!folder) continue;
        const record = cache.get(id);
        if (!record) continue;
        tailCursors.delete(id);
        try {
          const folderDir = path.join(conversationDir, folder);
          const pureContext = extractPureContextPayload(record);
          const lastId = lastTurnIdOf(record.turns) ?? undefined;
          const nextCursor = await writeCanonicalConversationFile(
            path.join(folderDir, CHAT_DATA_FILENAME),
            pureContext,
            lastId,
          );
          if (nextCursor) tailCursors.set(id, nextCursor);
          cacheBytes.set(id, estimateFileBytes(folder));
          await atomicWriteJsonAsync(path.join(folderDir, CHAT_HEADER_FILENAME), extractHeaderPayload(record));
          const compactionPath = path.join(folderDir, COMPACTION_FILENAME);
          if (record.compaction && typeof record.compaction === 'object') {
            await atomicWriteJsonAsync(compactionPath, record.compaction, { pretty: true });
          } else if (existsSync(compactionPath)) {
            rmSync(compactionPath, { force: true });
          }
          bumpTailStat(id, 'fullWrites');
        } catch (error) {
          reportPersistenceError('canonical-flush', id, error);
        }
      }
      for (const folder of batchFolders) {
        moveToTrash(folder);
      }
      if (manifestDirty || batchFolders.length > 0 || !existsSync(MANIFEST_FILE)) {
        manifestDirty = false;
        await atomicWriteJsonAsync(MANIFEST_FILE, { version: 1, nextSeq, order, folders });
      }
      await atomicWriteJsonAsync(INDEX_FILE, buildIndex());
      evictConversationsIfNeeded();
    })
    .catch((error) => {
      reportPersistenceError('flush-chain', 'batch', error);
    });
}

export async function flushConversationWrites(): Promise<void> {
  while (flushScheduled || tailFlushScheduled || headerFlushScheduled || compactionFlushScheduled) {
    await writeChain;
  }
  await writeChain;
}

export interface TrashEntry {
  id: string;
  folder: string;
  title: string;
  updatedAt: number;
  turnCount: number;
  deletedAt: number;
}

function splitTrashFolder(folder: string): { original: string; id: string | null } | null {
  const match = /^((chat-\d{3,})-\d{8})-/.exec(folder);
  if (!match) return null;
  try {
    const header = readHeaderObjectFromFolder(path.join(trashDir(), folder));
    if (header && typeof header.id === 'string') {
      return { original: match[1], id: header.id };
    }
    const loaded = readConversationFromFolder(path.join(trashDir(), folder));
    if (loaded) return { original: match[1], id: loaded.record.id };
  } catch (error) {
    reportPersistenceError('split-trash-folder', folder, error);
  }
  return { original: match[1], id: null };
}

export function listTrash(): TrashEntry[] {
  sweepTrash();
  const entries: TrashEntry[] = [];
  try {
    if (!existsSync(trashDir())) return entries;
    for (const entry of readdirSync(trashDir(), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      try {
        const folderPath = path.join(trashDir(), entry.name);
        const summary = readSummaryFromFolder(folderPath);
        if (summary) {
          entries.push({
            id: summary.id,
            folder: entry.name,
            title: summary.title,
            updatedAt: summary.updatedAt,
            turnCount: summary.turnCount,
            deletedAt: statSync(folderPath).mtimeMs,
          });
          continue;
        }
        const loaded = readConversationFromFolder(folderPath);
        if (!loaded) continue;
        const parsed = loaded.record;
        entries.push({
          id: parsed.id,
          folder: entry.name,
          title: typeof parsed.title === 'string' ? parsed.title : 'Untitled',
          updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : 0,
          turnCount: Array.isArray(parsed.turns) ? parsed.turns.length : 0,
          deletedAt: statSync(folderPath).mtimeMs,
        });
      } catch (error) {
        reportPersistenceError('list-trash-item', entry.name, error);
      }
    }
  } catch (error) {
    reportPersistenceError('list-trash', TRASH_DIR, error);
  }
  return entries.sort((a, b) => b.deletedAt - a.deletedAt);
}

export function restoreFromTrash(folder: string): string | null {
  if (!/^([\w.-]+)$/.test(folder)) return null;
  const from = path.join(trashDir(), folder);
  if (!existsSync(from)) return null;
  const split = splitTrashFolder(folder);
  if (!split) return null;
  try {
    const summary = readSummaryFromFolder(from);
    const loaded = summary ? null : readConversationFromFolder(from);
    const id = summary?.id ?? loaded?.record.id;
    const createdAt = summary?.createdAt ?? (typeof loaded?.record.createdAt === 'number' ? loaded.record.createdAt : Date.now());
    if (!id) return null;
    ensureInitialized();
    const active = manifest!;
    let target = split.original;
    if (existsSync(path.join(conversationDir, target)) || Object.values(active.folders).includes(target)) {
      target = chatFolderName(active.nextSeq, createdAt);
      active.nextSeq += 1;
      while (existsSync(path.join(conversationDir, target))) {
        target = chatFolderName(active.nextSeq, createdAt);
        active.nextSeq += 1;
      }
    }
    renameSync(from, path.join(conversationDir, target));
    active.folders[id] = target;
    active.order.push(id);
    active.order.sort((a, b) => {
      const seqA = Number(CHAT_DIR_RE.exec(active.folders[a] ?? '')?.[1] ?? 0);
      const seqB = Number(CHAT_DIR_RE.exec(active.folders[b] ?? '')?.[1] ?? 0);
      return seqA - seqB;
    });
    manifestDirty = true;
    if (summary) {
      summaryCache.set(id, summary);
      scheduleHeaderFlush(id, { includeCompaction: true });
    } else if (loaded) {
      putInCache(id, loaded.record);
      scheduleHeaderFlush(id, { includeCompaction: true });
    }
    return id;
  } catch (error) {
    reportPersistenceError('restore-from-trash', folder, error);
    return null;
  }
}

export function emptyTrash(): number {
  sweepTrash();
  let removed = 0;
  try {
    if (!existsSync(trashDir())) return 0;
    for (const entry of readdirSync(trashDir(), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      try {
        rmSync(path.join(trashDir(), entry.name), { recursive: true, force: true });
        removed += 1;
      } catch (error) {
        reportPersistenceError('empty-trash-item', entry.name, error);
      }
    }
  } catch (error) {
    reportPersistenceError('empty-trash', TRASH_DIR, error);
  }
  return removed;
}
