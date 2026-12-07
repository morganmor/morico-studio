import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';

import { allCoveredTurnIds, formatAllCheckpointsSummary, formatCumulativeSummary, stripReasoning, type PlanCompaction, type PlanCompactionCheckpoint, type PlanTurn } from '../shared/contextPlan.js';
import { atomicWriteJson, atomicWriteJsonAsync } from './atomicWrite.js';
import {
  appendSegmentsToJsonTail,
  appendTurnToJsonTail,
  hydrateTurnTextFromSegments,
  replaceLastTurnAtJsonTail,
  writeCanonicalConversationFile,
  type JsonTailCursor,
} from './jsonTailStore.js';
import { appDataDir, conversationDir, conversationIndexFile, conversationManifestFile } from './paths.js';
import { migrateAttachmentDataUrls, stripAttachmentDataUrls, stripTurnPayloads, INLINE_DATA_URL_LIMIT, putBytes } from './attachmentStore.js';
import { listLiveStreams } from './streamRegistry.js';

const INDEX_FILE = conversationIndexFile;
const MANIFEST_FILE = conversationManifestFile;
const LEGACY_ARCHIVE = path.join(appDataDir, 'conversations.json');

export const CHAT_DATA_FILENAME = 'chat-data.json';
export const CHAT_HEADER_FILENAME = 'chat-header.json';
export const COMPACTION_FILENAME = 'compaction.json';

export type StoredConversation = { id: string } & Record<string, unknown>;

const MAX_RECORD_JSON = 500_000_000;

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

function extractHeaderPayload(record: StoredConversation): Record<string, unknown> {
  const turns = Array.isArray(record.turns) ? record.turns : [];
  const header: Record<string, unknown> = {
    id: record.id,
    title: typeof record.title === 'string' ? record.title : 'Untitled',
    createdAt: typeof record.createdAt === 'number' ? record.createdAt : Date.now(),
    updatedAt: typeof record.updatedAt === 'number' ? record.updatedAt : Date.now(),
    turnCount: turns.length,
    preview: latestPreview(turns),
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

function readConversationFromFolder(folderPath: string): {
  record: StoredConversation;
  needsSeparationMigration: boolean;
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

  const headerFile = path.join(folderPath, CHAT_HEADER_FILENAME);
  const hasHeaderFile = existsSync(headerFile);
  if (hasHeaderFile) {
    try {
      const parsedHeader = JSON.parse(readFileSync(headerFile, 'utf8')) as Record<string, unknown>;
      if (parsedHeader && typeof parsedHeader === 'object') {
        for (const key of HEADER_KEYS) {
          if (parsedHeader[key] !== undefined) {
            record[key] = parsedHeader[key];
          }
        }
      }
    } catch {
    }
  }

  const compactionFile = path.join(folderPath, COMPACTION_FILENAME);
  if (existsSync(compactionFile)) {
    try {
      const parsedCompaction = JSON.parse(readFileSync(compactionFile, 'utf8')) as unknown;
      if (parsedCompaction && typeof parsedCompaction === 'object') {
        record.compaction = parsedCompaction;
      }
    } catch {
    }
  }

  migrateAttachmentDataUrls(record.id, record);
  hydrateTurnTextFromSegments(record);
  return {
    record,
    needsSeparationMigration: !hasHeaderFile || hadEmbeddedHeaderOrCompaction,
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
  } catch {
  }
  return emptyManifest();
}

function readSummaryFromFolder(folderPath: string): ConversationSummary | null {
  const headerFile = path.join(folderPath, CHAT_HEADER_FILENAME);
  if (!existsSync(headerFile)) return null;
  try {
    const parsedHeader = JSON.parse(readFileSync(headerFile, 'utf8')) as Record<string, unknown>;
    if (!parsedHeader || typeof parsedHeader !== 'object' || typeof parsedHeader.id !== 'string' || !parsedHeader.id) {
      return null;
    }
    let compaction: unknown = undefined;
    const compactionFile = path.join(folderPath, COMPACTION_FILENAME);
    if (existsSync(compactionFile)) {
      try {
        const parsedCompaction = JSON.parse(readFileSync(compactionFile, 'utf8')) as unknown;
        if (parsedCompaction && typeof parsedCompaction === 'object') {
          compaction = parsedCompaction;
        }
      } catch {
      }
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
  } catch {
    return null;
  }
}

function adoptOrphanFolders(active: ManifestFile, summaries: Map<string, ConversationSummary>): void {
  const claimed = new Set(Object.values(active.folders));
  let entries: string[] = [];
  try {
    entries = readdirSync(conversationDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && CHAT_DIR_RE.test(entry.name))
      .map((entry) => entry.name);
  } catch {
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
    } catch {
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
  } catch {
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
  } catch {
  }
}

const MAX_CACHED_CONVERSATIONS = 4;
const MAX_CACHED_BYTES = 180 * 1024 * 1024;

let initialized = false;
let cache: Map<string, StoredConversation> = new Map();
let cacheBytes: Map<string, number> = new Map();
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
  if (cache.size <= 1) return;
  let totalBytes = 0;
  for (const bytes of cacheBytes.values()) totalBytes += bytes;
  if (cache.size <= MAX_CACHED_CONVERSATIONS && totalBytes <= MAX_CACHED_BYTES) return;
  for (const id of [...cache.keys()]) {
    if (cache.size <= 1) break;
    if (cache.size <= MAX_CACHED_CONVERSATIONS && totalBytes <= MAX_CACHED_BYTES) break;
    if (id === protectId || isConversationPinned(id)) continue;
    const rec = cache.get(id);
    if (rec) {
      summaryCache.set(id, summarizeConversation(rec));
    }
    totalBytes -= cacheBytes.get(id) ?? 0;
    cache.delete(id);
    cacheBytes.delete(id);
    tailCursors.delete(id);
  }
}

function putInCache(id: string, record: StoredConversation, estimatedBytes?: number): void {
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
        void atomicWriteJsonAsync(path.join(folderPath, CHAT_HEADER_FILENAME), extractHeaderPayload(loaded.record)).catch(() => undefined);
        if (loaded.record.compaction && typeof loaded.record.compaction === 'object') {
          void atomicWriteJsonAsync(path.join(folderPath, COMPACTION_FILENAME), loaded.record.compaction, { pretty: true }).catch(() => undefined);
        }
      } else {
        delete active.folders[id];
      }
    } catch {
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
    const bytes = estimateFileBytes(folder);
    putInCache(id, loaded.record, bytes);
    if (
      !existsSync(path.join(folderPath, CHAT_HEADER_FILENAME)) ||
      (loaded.record.compaction && !existsSync(path.join(folderPath, COMPACTION_FILENAME)))
    ) {
      void atomicWriteJsonAsync(path.join(folderPath, CHAT_HEADER_FILENAME), extractHeaderPayload(loaded.record)).catch(() => undefined);
      if (loaded.record.compaction && typeof loaded.record.compaction === 'object') {
        void atomicWriteJsonAsync(path.join(folderPath, COMPACTION_FILENAME), loaded.record.compaction, { pretty: true }).catch(() => undefined);
      }
    }
    return loaded.record;
  } catch {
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
  // Compaction toggle writes ONLY compaction.json (pretty) without triggering scheduleHeaderFlush.
  if (patch.hasCompaction && !headerChanged) {
    scheduleCompactionFlush(id);
  } else {
    scheduleHeaderFlush(id, { includeCompaction: Boolean(patch.hasCompaction) });
  }
  return next;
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
      : ('summary' in raw || 'checkpoints' in raw)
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
  const existing = getOrLoadConversation(id);
  if (!existing) return;
  existing.liveContext = chooseNewerLiveContext(liveContext, existing.liveContext);
  summaryCache.set(id, summarizeConversation(existing));
  if (flush) scheduleHeaderFlush(id);
}

export function replaceStoredLiveContext(
  id: string,
  liveContext: Record<string, unknown> | undefined,
  flush = true,
): Record<string, unknown> | undefined {
  if (!id) return undefined;
  const existing = getOrLoadConversation(id);
  if (!existing) return undefined;
  if (!liveContext) {
    delete existing.liveContext;
    summaryCache.set(id, summarizeConversation(existing));
    if (flush) scheduleHeaderFlush(id);
    return undefined;
  }
  const prevAt = liveContextMeta(existing.liveContext)?.at ?? 0;
  const rawAt = typeof liveContext.at === 'number' && Number.isFinite(liveContext.at) ? liveContext.at : Date.now();
  const nextLive = { ...liveContext, at: Math.max(Date.now(), rawAt, prevAt + 1) };
  existing.liveContext = nextLive;
  summaryCache.set(id, summarizeConversation(existing));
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
    if (JSON.stringify(base).length > MAX_RECORD_JSON) return null;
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
  // User explicitly deleted reasoning from turns -> full rewrite of chat-data.json is permitted.
  scheduleFlush(new Set([id]), []);
  return { conversation: next, trimmed };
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
    } catch {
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
  const seen = new Set<string>();
  let dirty = false;
  for (const turn of turns) {
    const id2 = typeof turn === 'object' && turn !== null ? (turn as { id?: unknown }).id : null;
    if (typeof id2 === 'string') {
      if (seen.has(id2)) dirty = true;
      else seen.add(id2);
    }
  }
  if (!dirty) return record;
  return {
    ...record,
    turns: turns.filter((turn) => {
      const id2 = typeof turn === 'object' && turn !== null ? (turn as { id?: unknown }).id : null;
      if (typeof id2 !== 'string') return true;
      if (!seen.has(id2)) return false;
      seen.delete(id2);
      return true;
    }),
  };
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
    } catch {
    }
  }
  const dir = path.join(conversationDir, folder);
  try {
    mkdirSync(dir, { recursive: true });
  } catch {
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
): { kind: 'identical' } | { kind: 'append-only'; appended: Array<Record<string, unknown>> } | { kind: 'tail-replaced'; tailTurn: Record<string, unknown>; appended: Array<Record<string, unknown>> } | { kind: 'mutated' } {
  const existingTurns = Array.isArray(existingTurnsRaw) ? (existingTurnsRaw as Array<Record<string, unknown>>) : [];
  const incomingTurns = Array.isArray(incomingTurnsRaw) ? (incomingTurnsRaw as Array<Record<string, unknown>>) : [];
  if (incomingTurns.length < existingTurns.length) {
    return { kind: 'mutated' };
  }
  for (let i = 0; i < existingTurns.length; i += 1) {
    const ex = existingTurns[i];
    const inc = incomingTurns[i];
    if (!ex || !inc || ex.id !== inc.id) return { kind: 'mutated' };
    const isLastExisting = i === existingTurns.length - 1;
    if (
      ex.content !== inc.content ||
      ex.reasoning !== inc.reasoning ||
      (Array.isArray(ex.segments) ? ex.segments.length : 0) !== (Array.isArray(inc.segments) ? inc.segments.length : 0)
    ) {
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
      const seen = new Set<string>();
      let dirty = false;
      for (const turn of entry.turns) {
        const tid = typeof turn === 'object' && turn !== null ? (turn as { id?: unknown }).id : null;
        if (typeof tid === 'string') {
          if (seen.has(tid)) dirty = true;
          else seen.add(tid);
        }
      }
      if (dirty) {
        const kept: unknown[] = [];
        const pending = new Set(seen);
        for (const turn of entry.turns) {
          const tid = typeof turn === 'object' && turn !== null ? (turn as { id?: unknown }).id : null;
          if (typeof tid !== 'string') {
            kept.push(turn);
            continue;
          }
          if (!pending.has(tid)) continue;
          pending.delete(tid);
          kept.push(turn);
        }
        entry.turns = kept;
      }
    }
    const existing = getOrLoadConversation(entry.id);
    if (!existing) {
      if (JSON.stringify(entry).length > MAX_RECORD_JSON) continue;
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
    const compactionChanged = JSON.stringify(existing.compaction ?? null) !== JSON.stringify(entry.compaction ?? null);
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
      // User regenerated, deleted turns, or edited an earlier turn -> full rewrite allowed.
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
      // User deleted a turn or regenerated response -> sequential bump + full rewrite.
      if (index === -1) continue;
      turns.splice(index, 1);
      record.turns = turns;
      const prevRev = typeof record.rev === 'number' && Number.isFinite(record.rev) ? record.rev : 0;
      const prevAt = typeof record.updatedAt === 'number' && Number.isFinite(record.updatedAt) ? record.updatedAt : 0;
      record.rev = prevRev + 1;
      record.updatedAt = Math.max(Date.now(), prevAt + 1);
      summaryCache.set(patch.conversationId, summarizeConversation(record));
      fullFlushIds.add(patch.conversationId);
      continue;
    }

    const turn = patch.turn;
    if (typeof turn !== 'object' || turn === null) continue;
    if (typeof (turn as { id?: unknown }).id !== 'string') continue;
    const cleanTurn = { ...(turn as Record<string, unknown>) };
    stripTurnPayloads(cleanTurn);
    if (JSON.stringify(cleanTurn).length > MAX_RECORD_JSON) continue;

    if (index === -1) {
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
      turns[index] = cleanTurn;
      record.turns = turns;
      summaryCache.set(patch.conversationId, summarizeConversation(record));
      scheduleTailTurnReplace(patch.conversationId, patch.turnId, cleanTurn);
      scheduleHeaderFlush(patch.conversationId);
    } else {
      // User edited an earlier input/output turn -> full rewrite allowed.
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

/**
 * Update the in-memory conversation cache for an active streaming turn without
 * triggering a full `chat-data.json` rewrite or synchronous JSON.stringify.
 */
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

/**
 * Append a completed batch of segments directly to the tail of `chat-data.json`
 * without rewriting the preceding conversation body on disk.
 */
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
  if (JSON.stringify(cleaned).length > MAX_RECORD_JSON) return;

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
      } catch {
      }
    }
  } catch {
  }
}

function moveToTrash(folder: string): void {
  const from = path.join(conversationDir, folder);
  if (!existsSync(from)) return;
  try {
    mkdirSync(trashDir(), { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    renameSync(from, path.join(trashDir(), `${folder}-${stamp}`));
  } catch {
  }
}

const pendingFlushIds = new Set<string>();
const pendingRemovedFolders = new Set<string>();
const pendingHeaderFlushes = new Map<string, { includeCompaction: boolean }>();
const pendingCompactionFlushes = new Set<string>();
const tailCursors = new Map<string, JsonTailCursor>();
const pendingTailAppends = new Map<
  string,
  { turnId: string; segments: Array<Record<string, unknown>>; snapshot?: Record<string, unknown> }
>();
const pendingTailTurnOps = new Map<
  string,
  Array<{ op: 'append' | 'replace-tail'; turnId: string; turn: Record<string, unknown> }>
>();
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
  const record = cache?.get(id);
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
        const record = cache.get(convId);
        if (!record) continue;
        const folder = ensureFolderForId(convId);
        if (!folder) continue;
        const compactionPath = path.join(conversationDir, folder, COMPACTION_FILENAME);
        if (record.compaction && typeof record.compaction === 'object') {
          await atomicWriteJsonAsync(compactionPath, record.compaction, { pretty: true });
        } else if (existsSync(compactionPath)) {
          try {
            rmSync(compactionPath, { force: true });
          } catch {
          }
        }
      }
      evictConversationsIfNeeded();
    })
    .catch(() => {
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
        const record = cache.get(convId);
        if (!record) continue;
        const folder = ensureFolderForId(convId);
        if (!folder) continue;
        const folderDir = path.join(conversationDir, folder);
        await atomicWriteJsonAsync(path.join(folderDir, CHAT_HEADER_FILENAME), extractHeaderPayload(record));
        if (flags.includeCompaction) {
          const compactionPath = path.join(folderDir, COMPACTION_FILENAME);
          if (record.compaction && typeof record.compaction === 'object') {
            await atomicWriteJsonAsync(compactionPath, record.compaction, { pretty: true });
          } else if (existsSync(compactionPath)) {
            try {
              rmSync(compactionPath, { force: true });
            } catch {
            }
          }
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
    .catch(() => {
    });
}

function scheduleTailTurnAppend(conversationId: string, turn: Record<string, unknown>): void {
  const turnId = typeof turn.id === 'string' ? turn.id : '';
  if (!turnId) return;
  const list = pendingTailTurnOps.get(conversationId) ?? [];
  list.push({ op: 'append', turnId, turn });
  pendingTailTurnOps.set(conversationId, list);
  scheduleTailAppendFlush();
}

function scheduleTailTurnReplace(conversationId: string, turnId: string, turn: Record<string, unknown>): void {
  if (!turnId) return;
  const list = pendingTailTurnOps.get(conversationId) ?? [];
  const last = list[list.length - 1];
  if (last && last.turnId === turnId) {
    last.turn = turn;
  } else {
    list.push({ op: 'replace-tail', turnId, turn });
  }
  pendingTailTurnOps.set(conversationId, list);
  scheduleTailAppendFlush();
}

function scheduleTailAppendFlush(): void {
  if (tailFlushScheduled || (pendingTailAppends.size === 0 && pendingTailTurnOps.size === 0)) return;
  tailFlushScheduled = true;
  writeChain = writeChain
    .then(async () => {
      tailFlushScheduled = false;
      const turnOpsEntries = [...pendingTailTurnOps.entries()];
      pendingTailTurnOps.clear();
      const segEntries = [...pendingTailAppends.entries()];
      pendingTailAppends.clear();
      if (turnOpsEntries.length === 0 && segEntries.length === 0) return;
      mkdirSync(conversationDir, { recursive: true });

      for (const [id, ops] of turnOpsEntries) {
        if (pendingFlushIds.has(id)) continue;
        const record = cache?.get(id);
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
            bumpTailStat(id, 'fullWrites');
          } catch {
          }
          continue;
        }
        for (const item of ops) {
          const existingCursor = tailCursors.get(id);
          if (item.op === 'append') {
            const res = await appendTurnToJsonTail(filePath, id, item.turn);
            if (res.ok) {
              if (res.cursor) {
                tailCursors.set(id, res.cursor);
              } else {
                tailCursors.set(id, {
                  filePath,
                  conversationId: id,
                  turnId: item.turnId,
                  arrayCloseOffset: -1,
                  lastTurnStartOffset: res.lastTurnStartOffset,
                  hasItems: false,
                  segmentCount: 0,
                });
              }
              bumpTailStat(id, 'tailAppends');
              continue;
            }
          } else if (
            item.op === 'replace-tail' &&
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
              if (res.cursor) {
                tailCursors.set(id, res.cursor);
              } else {
                tailCursors.set(id, {
                  ...existingCursor,
                  arrayCloseOffset: -1,
                });
              }
              bumpTailStat(id, 'tailAppends');
              continue;
            }
          }
          // If the turn was not yet on disk, try appending it at tail before falling back.
          if (item.op === 'replace-tail' && (!existingCursor || existingCursor.turnId !== item.turnId)) {
            const appendRes = await appendTurnToJsonTail(filePath, id, item.turn);
            if (appendRes.ok) {
              if (appendRes.cursor) {
                tailCursors.set(id, appendRes.cursor);
              } else {
                tailCursors.set(id, {
                  filePath,
                  conversationId: id,
                  turnId: item.turnId,
                  arrayCloseOffset: -1,
                  lastTurnStartOffset: appendRes.lastTurnStartOffset,
                  hasItems: false,
                  segmentCount: 0,
                });
              }
              bumpTailStat(id, 'tailAppends');
              continue;
            }
          }
        }
      }

      for (const [id, batch] of segEntries) {
        if (pendingFlushIds.has(id)) continue;
        const record = cache?.get(id);
        if (!record) continue;
        const folder = ensureFolderForId(id);
        if (!folder) continue;
        const folderDir = path.join(conversationDir, folder);
        const filePath = path.join(folderDir, CHAT_DATA_FILENAME);
        let existingCursor = tailCursors.get(id);
        if ((!existingCursor || existingCursor.turnId !== batch.turnId) && existsSync(filePath)) {
          const seedTurn: Record<string, unknown> = batch.snapshot
            ? { ...batch.snapshot, segments: batch.segments }
            : { id: batch.turnId, role: 'assistant', content: '', createdAt: Date.now(), segments: batch.segments };
          stripTurnPayloads(seedTurn);
          const appendRes = await appendTurnToJsonTail(filePath, id, seedTurn);
          if (appendRes.ok && appendRes.cursor) {
            tailCursors.set(id, appendRes.cursor);
            bumpTailStat(id, 'tailAppends');
            continue;
          }
        }
        existingCursor = tailCursors.get(id);
        if (
          existingCursor &&
          existingCursor.turnId === batch.turnId &&
          existingCursor.filePath === filePath &&
          existingCursor.arrayCloseOffset >= 0
        ) {
          const outcome = await appendSegmentsToJsonTail(existingCursor, batch.segments);
          if (outcome.ok) {
            tailCursors.set(id, outcome.cursor);
            bumpTailStat(id, 'tailAppends');
            continue;
          }
          if (typeof existingCursor.lastTurnStartOffset === 'number' && existingCursor.lastTurnStartOffset >= 10 && batch.snapshot) {
            const cleanSnap = { ...batch.snapshot };
            stripTurnPayloads(cleanSnap);
            const repRes = await replaceLastTurnAtJsonTail(filePath, id, existingCursor.lastTurnStartOffset, cleanSnap);
            if (repRes.ok && repRes.cursor) {
              tailCursors.set(id, repRes.cursor);
              bumpTailStat(id, 'tailAppends');
              continue;
            }
          }
          tailCursors.delete(id);
        }
        try {
          const pureRecord = extractPureContextPayload(
            batch.snapshot
              ? {
                  ...record,
                  turns: (Array.isArray(record.turns) ? record.turns : []).map((t) =>
                    typeof t === 'object' && t !== null && (t as { id?: unknown }).id === batch.turnId
                      ? batch.snapshot
                      : t,
                  ),
                }
              : record,
          );
          const nextCursor = await writeCanonicalConversationFile(filePath, pureRecord, batch.turnId);
          if (nextCursor) tailCursors.set(id, nextCursor);
          await atomicWriteJsonAsync(path.join(folderDir, CHAT_HEADER_FILENAME), extractHeaderPayload(record));
          bumpTailStat(id, 'fullWrites');
        } catch {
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
    .catch(() => {
    });
}

function scheduleFlush(changed: Set<string>, removedFolders: string[]): void {
  mkdirSync(conversationDir, { recursive: true });
  for (const id of changed) {
    pendingFlushIds.add(id);
    tailCursors.delete(id);
    pendingTailAppends.delete(id);
    pendingTailTurnOps.delete(id);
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
        const record = cache?.get(id);  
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
            try {
              rmSync(compactionPath, { force: true });
            } catch {
            }
          }
          bumpTailStat(id, 'fullWrites');
        } catch {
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
    .catch(() => {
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
    const loaded = readConversationFromFolder(path.join(trashDir(), folder));
    if (loaded) return { original: match[1], id: loaded.record.id };
  } catch {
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
        const loaded = readConversationFromFolder(path.join(trashDir(), entry.name));
        if (!loaded) continue;
        const parsed = loaded.record;
        entries.push({
          id: parsed.id,
          folder: entry.name,
          title: typeof parsed.title === 'string' ? parsed.title : 'Untitled',
          updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : 0,
          turnCount: Array.isArray(parsed.turns) ? parsed.turns.length : 0,
          deletedAt: statSync(path.join(trashDir(), entry.name)).mtimeMs,
        });
      } catch {
      }
    }
  } catch {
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
    const loaded = readConversationFromFolder(from);
    if (!loaded) return null;
    const parsed = loaded.record;
    ensureInitialized();
    const active = manifest!;
    let target = split.original;
    if (existsSync(path.join(conversationDir, target)) || Object.values(active.folders).includes(target)) {
      target = chatFolderName(active.nextSeq, typeof parsed.createdAt === 'number' ? parsed.createdAt : Date.now());
      active.nextSeq += 1;
      while (existsSync(path.join(conversationDir, target))) {
        target = chatFolderName(active.nextSeq, typeof parsed.createdAt === 'number' ? parsed.createdAt : Date.now());
        active.nextSeq += 1;
      }
    }
    renameSync(from, path.join(conversationDir, target));
    active.folders[parsed.id] = target;
    active.order.push(parsed.id);
    active.order.sort((a, b) => {
      const seqA = Number(CHAT_DIR_RE.exec(active.folders[a] ?? '')?.[1] ?? 0);
      const seqB = Number(CHAT_DIR_RE.exec(active.folders[b] ?? '')?.[1] ?? 0);
      return seqA - seqB;
    });
    manifestDirty = true;
    putInCache(parsed.id, parsed);
    scheduleHeaderFlush(parsed.id, { includeCompaction: true });
    return parsed.id;
  } catch {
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
      } catch {
      }
    }
  } catch {
  }
  return removed;
}
