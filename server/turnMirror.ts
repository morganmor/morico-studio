
import type { StreamEvent } from './contracts.js';
import {
  appendStoredTurnSegments,
  getStoredConversation,
  sealStoredTurnTail,
  setStoredLiveContext,
  updateTurnInMemory,
} from './conversationStore.js';
import { recordUsage } from './usageLedger.js';


export const MIRROR_FLUSH_MS = 5_000;
const MEMORY_MIRROR_MS = 400;
const DISK_BATCH_SEGMENT_THRESHOLD = 25;

export interface MirrorLiveContext {
  promptTokens: number;
  completionTokens: number;
  addedTokens: number;
  liveContextTokens: number;
  contextLimit: number | null;
  ratio: number | null;
  buckets?: {
    systemTokens: number;
    toolsTokens: number;
    inputTokens: number;
    outputTokens: number;
    reasoningTokens: number;
    totalTokens: number;
  };
  at: number;
}


export interface MirrorTurn {
  id: string;
  role: 'assistant';
  content: string;
  reasoning: string;
  createdAt: number;
  model: string;
  providerId: string;
  segments: MirrorSegment[];
  injections: Array<{ id: string; title: string; content: string }>;
  steers: Array<{ id: string; text: string }>;
  usage: {
    promptTokens?: number;
    completionTokens?: number;
    totalTokens?: number;
    cacheReadTokens?: number;
    lastPromptTokens?: number;
    lastCompletionTokens?: number;
    lastReasoningTokens?: number;
    lastBuckets?: {
      systemTokens: number;
      toolsTokens: number;
      inputTokens: number;
      outputTokens: number;
      reasoningTokens: number;
      totalTokens: number;
    };
  } | null;
  error: string | null;
  finishReason: string | null;
  
  terminal: boolean;
  liveContext?: MirrorLiveContext;
}

export type MirrorSegment =
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text: string }
  | {
      type: 'tool';
      serverName: string;
      toolName: string;
      args?: string;
      toolCallId?: string;
      summary?: string;
      ok?: boolean;
      diff?: string;
      diffstat?: { added: number; removed: number };
      toolImages?: Array<{ mime: string; dataUrl?: string; dataRef?: { hash: string; mime: string; byteSize: number } }>;
      
      visual?: {
        id: string;
        html?: string;
        htmlRef?: { hash: string; byteSize: number };
        title: string;
        height: number;
        replaces?: true;
        variants?: Array<{ id: string; html?: string; htmlRef?: { hash: string; byteSize: number }; title: string; height: number }>;
      };
    }
  | { type: 'steer'; id: string; text: string }
  | {
      type: 'harness_event';
      id: string;
      addonId: string;
      level: 'info' | 'warn' | 'block';
      text: string;
      at: number;
      configMeta?: import('./contracts.js').HarnessConfigEventMetaDTO;
    };

export function createMirrorTurn(options: {
  id: string;
  model: string;
  providerId: string;
  createdAt?: number;
}): MirrorTurn {
  return {
    id: options.id,
    role: 'assistant',
    content: '',
    reasoning: '',
    createdAt: options.createdAt ?? Date.now(),
    model: options.model,
    providerId: options.providerId,
    segments: [],
    injections: [],
    steers: [],
    usage: null,
    error: null,
    finishReason: null,
    terminal: false,
  };
}


export function applyMirrorEvent(
  state: MirrorTurn,
  event: StreamEvent,
  options: { suppressText?: boolean } = {},
): void {
  switch (event.type) {
    case 'meta':
      if (event.model) state.model = event.model;
      if (event.providerId) state.providerId = event.providerId;
      break;
    case 'text': {
      if (options.suppressText) break;
      const delta = typeof event.delta === 'string' ? event.delta : '';
      if (!delta) break;
      state.content += delta;
      const last = state.segments[state.segments.length - 1];
      if (last && last.type === 'text') last.text += delta;
      else state.segments.push({ type: 'text', text: delta });
      break;
    }
    case 'reasoning': {
      const delta = typeof event.delta === 'string' ? event.delta : '';
      if (!delta) break;
      state.reasoning += delta;
      const last = state.segments[state.segments.length - 1];
      if (last && last.type === 'reasoning') last.text += delta;
      else state.segments.push({ type: 'reasoning', text: delta });
      break;
    }
    case 'tool_call':
      state.segments.push({
        type: 'tool',
        toolCallId: event.toolCallId,
        serverName: event.serverName ?? '?',
        toolName: event.toolName ?? '?',
        args: event.args,
      });
      break;
    case 'tool_result': {
      for (let i = state.segments.length - 1; i >= 0; i -= 1) {
        const segment = state.segments[i];
        if (segment.type !== 'tool' || segment.summary !== undefined) continue;
        const paired = event.toolCallId
          ? segment.toolCallId === event.toolCallId
          : segment.toolName === event.toolName;
        if (!paired) continue;
        segment.summary = typeof event.summary === 'string' ? event.summary : '';
        segment.ok = event.ok !== false;
        if (event.diff) segment.diff = event.diff;
        if (event.diffstat) segment.diffstat = event.diffstat;
        if (event.images) segment.toolImages = event.images;
        if (event.visual) segment.visual = event.visual;
        break;
      }
      break;
    }
    case 'steer':
      if (event.text) {
        state.steers.push({ id: event.id ?? `steer_${state.steers.length}`, text: event.text });
        state.segments.push({ type: 'steer', id: event.id ?? `steer_${state.steers.length}`, text: event.text });
      }
      break;
    case 'harness_event':
      if (event.id && !state.segments.some((seg) => seg.type === 'harness_event' && seg.id === event.id)) {
        state.segments.push({
          type: 'harness_event',
          id: event.id,
          addonId: event.addonId ?? 'addon',
          level: (event.level ?? 'info') as 'info' | 'warn' | 'block',
          text: event.text ?? '',
          at: event.at ?? Date.now(),
          ...(event.configMeta ? { configMeta: event.configMeta } : {}),
        });
      }
      break;
    case 'harness_injection':
      if (event.title || event.content) {
        state.injections.push({
          id: event.id ?? `inj_${state.injections.length}`,
          title: event.title ?? 'Injection',
          content: event.content ?? '',
        });
      }
      break;
    case 'context_telemetry':
      state.liveContext = {
        promptTokens: event.promptTokens ?? 0,
        completionTokens: event.completionTokens ?? 0,
        addedTokens: 0,
        liveContextTokens: event.liveContextTokens ?? 0,
        contextLimit: event.contextLimit ?? null,
        ratio: event.ratio ?? null,
        buckets: state.liveContext?.buckets,
        at: Date.now(),
      };
      break;
    case 'context_live': {
      const buckets = {
        systemTokens: event.systemTokens ?? 0,
        toolsTokens: event.toolsTokens ?? 0,
        inputTokens: event.inputTokens ?? 0,
        outputTokens: event.outputTokens ?? 0,
        reasoningTokens: event.reasoningTokens ?? 0,
        totalTokens: event.totalTokens ?? 0,
      };
      const prev = state.liveContext;
      const limit = event.contextLimit ?? prev?.contextLimit ?? null;
      state.liveContext = {
        promptTokens: prev?.promptTokens ?? 0,
        completionTokens: prev?.completionTokens ?? 0,
        addedTokens: 0,
        liveContextTokens: buckets.totalTokens,
        contextLimit: limit,
        ratio: limit ? Math.min(1, buckets.totalTokens / limit) : prev?.ratio ?? null,
        buckets,
        at: Date.now(),
      };
      break;
    }
    case 'usage':
      state.usage = {
        promptTokens: event.promptTokens,
        completionTokens: event.completionTokens,
        totalTokens: event.totalTokens,
        cacheReadTokens: event.cacheReadTokens,
        ...(event.lastPromptTokens !== undefined ? { lastPromptTokens: event.lastPromptTokens } : {}),
        ...(event.lastCompletionTokens !== undefined ? { lastCompletionTokens: event.lastCompletionTokens } : {}),
        ...(event.lastReasoningTokens !== undefined ? { lastReasoningTokens: event.lastReasoningTokens } : {}),
        ...(event.lastBuckets ? { lastBuckets: event.lastBuckets } : {}),
      };
      recordUsage({
        providerId: state.providerId,
        model: state.model,
        prompt: event.promptTokens ?? 0,
        completion: event.completionTokens ?? 0,
        total: event.totalTokens ?? (event.promptTokens ?? 0) + (event.completionTokens ?? 0),
        cacheRead: event.cacheReadTokens ?? 0,
      });
      break;
    case 'error':
      state.error =
        event.detail && event.detail !== event.message
          ? `${event.message ?? 'Unknown provider error.'}\nProvider: ${event.detail}`
          : (event.message ?? 'Unknown provider error.');
      state.terminal = true;
      break;
    case 'done':
      if (event.finishReason) state.finishReason = event.finishReason;
      state.terminal = true;
      break;
    default:
      break;
  }
}


export function serializeMirrorTurn(state: MirrorTurn): Record<string, unknown> {
  const turn: Record<string, unknown> = {
    id: state.id,
    role: state.role,
    content: state.content,
    reasoning: state.reasoning,
    createdAt: state.createdAt,
    model: state.model,
    providerId: state.providerId,
    ...(state.injections.length > 0 ? { injections: state.injections.map((injection) => ({ ...injection })) } : {}),
    ...(state.steers.length > 0 ? { steers: state.steers.map((steer) => ({ ...steer })) } : {}),
    ...(state.usage ? { usage: state.usage } : {}),
    ...(state.error ? { error: state.error } : {}),
    ...(state.finishReason ? { finishReason: state.finishReason } : {}),
    segments: state.segments.map((segment) => ({ ...segment })),
  };
  return turn;
}


function storeTurnIsTerminal(conversationId: string, turnId: string): boolean {
  const record = getStoredConversation(conversationId);
  const turns = Array.isArray(record?.turns) ? record!.turns : [];
  const turn = turns.find(
    (entry): entry is { id: string; finishReason?: unknown; error?: unknown } =>
      typeof entry === 'object' && entry !== null && (entry as { id?: unknown }).id === turnId,
  );
  if (!turn) return false;
  return (
    turn.finishReason !== undefined ||
    (typeof turn.error === 'string' && turn.error.length > 0)
  );
}

export interface TurnMirrorHandle {
  apply(event: StreamEvent): void;
  flushFinal(): void;
  stopStopped(): void;
}


export function startTurnMirror(options: {
  conversationId: string;
  turnId: string;
  model: string;
  providerId: string;
  suppressText?: boolean;
  flushIntervalMs?: number;
}): TurnMirrorHandle | null {
  if (!options.conversationId || !options.turnId) return null;
  const state = createMirrorTurn({
    id: options.turnId,
    model: options.model,
    providerId: options.providerId,
  });
  const interval = options.flushIntervalMs ?? MIRROR_FLUSH_MS;
  const inFlightToolKeys = new Set<string>();
  let anonymousToolSeq = 0;
  let flushedSegmentCount = 0;
  let lastMemorySyncAt = 0;
  let lastDiskFlushAt = Date.now();
  let diskBatchDue = false;

  const sealedPrefixEnd = (): number => {
    let end = flushedSegmentCount;
    for (let i = flushedSegmentCount; i < state.segments.length; i += 1) {
      const seg = state.segments[i];
      if (seg.type === 'tool' && seg.summary === undefined) break;
      const isTrailingOpenText =
        i === state.segments.length - 1 &&
        !state.terminal &&
        (seg.type === 'text' || seg.type === 'reasoning');
      if (isTrailingOpenText) break;
      end = i + 1;
    }
    return end;
  };

  const syncMemory = (): void => {
    if (state.liveContext) {
      setStoredLiveContext(options.conversationId, state.liveContext, false);
    }
    if (storeTurnIsTerminal(options.conversationId, options.turnId)) return;
    updateTurnInMemory(options.conversationId, options.turnId, {
      ...serializeMirrorTurn(state),
      content: state.content,
      reasoning: state.reasoning,
    });
    lastMemorySyncAt = Date.now();
  };

  const flushCompletedBatchToDisk = (): void => {
    if (storeTurnIsTerminal(options.conversationId, options.turnId)) return;
    if (inFlightToolKeys.size > 0) {
      diskBatchDue = true;
      return;
    }
    const end = sealedPrefixEnd();
    if (end <= flushedSegmentCount) {
      diskBatchDue = false;
      lastDiskFlushAt = Date.now();
      return;
    }
    const batch = state.segments.slice(flushedSegmentCount, end).map((seg) => ({ ...seg }));
    const sealedSnapshot: Record<string, unknown> = {
      ...serializeMirrorTurn(state),
      segments: state.segments.slice(0, end).map((seg) => ({ ...seg })),
    };
    delete sealedSnapshot.content;
    delete sealedSnapshot.reasoning;
    delete sealedSnapshot.steers;
    appendStoredTurnSegments(options.conversationId, options.turnId, batch, sealedSnapshot);
    flushedSegmentCount = end;
    diskBatchDue = false;
    lastDiskFlushAt = Date.now();
  };

  const flushTerminal = (): void => {
    if (state.liveContext) {
      setStoredLiveContext(options.conversationId, state.liveContext, true);
    }
    if (storeTurnIsTerminal(options.conversationId, options.turnId)) return;
    const remaining = state.segments.slice(flushedSegmentCount).map((seg) => ({ ...seg }));
    const finalTurn = serializeMirrorTurn(state);
    sealStoredTurnTail(
      options.conversationId,
      options.turnId,
      remaining,
      {
        ...(state.steers.length > 0 ? { steers: state.steers.map((steer) => ({ ...steer })) } : {}),
        ...(state.usage ? { usage: state.usage } : {}),
        ...(state.error ? { error: state.error } : {}),
        ...(state.finishReason ? { finishReason: state.finishReason } : {}),
      },
      finalTurn,
    );
    flushedSegmentCount = state.segments.length;
    diskBatchDue = false;
    lastDiskFlushAt = Date.now();
    lastMemorySyncAt = Date.now();
  };

  return {
    apply(event: StreamEvent): void {
      if (event.type === 'tool_call') {
        const key = event.toolCallId ?? `${event.toolName ?? '?'}#${++anonymousToolSeq}`;
        inFlightToolKeys.add(key);
      } else if (event.type === 'tool_result') {
        if (event.toolCallId && inFlightToolKeys.has(event.toolCallId)) {
          inFlightToolKeys.delete(event.toolCallId);
        } else {
          const prefix = `${event.toolName ?? '?'}#`;
          for (const key of inFlightToolKeys) {
            if (key.startsWith(prefix)) {
              inFlightToolKeys.delete(key);
              break;
            }
          }
        }
      }

      applyMirrorEvent(state, event, { suppressText: options.suppressText });

      if (state.terminal) {
        flushTerminal();
        return;
      }

      const now = Date.now();
      if (
        event.type === 'tool_call' ||
        event.type === 'tool_result' ||
        event.type === 'steer' ||
        event.type === 'harness_injection' ||
        event.type === 'usage' ||
        now - lastMemorySyncAt >= MEMORY_MIRROR_MS
      ) {
        syncMemory();
      }

      const pendingCompleted = sealedPrefixEnd() - flushedSegmentCount;
      if (
        event.type === 'usage' ||
        now - lastDiskFlushAt >= interval ||
        pendingCompleted >= DISK_BATCH_SEGMENT_THRESHOLD
      ) {
        diskBatchDue = true;
      }
      if (diskBatchDue && inFlightToolKeys.size === 0) {
        flushCompletedBatchToDisk();
      }
    },
    flushFinal(): void {
      flushTerminal();
    },
    
    stopStopped(): void {
      if (state.terminal) return;
      state.finishReason = 'user_stop';
      state.terminal = true;
      flushTerminal();
    },
  };
}
