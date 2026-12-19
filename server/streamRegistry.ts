import type { ServerResponse } from 'node:http';
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import path from 'node:path';

import { runsDir as RUNS_DIR } from './paths.js';
import { publishBusEvent } from './addons/bus.js';
import { enqueueSessionLiveNotice } from './agents/harness-state.js';
import type { HarnessConfigEventMetaDTO } from './contracts.js';




const GRACE_MS = 180_000;

const RETENTION_MS = 60_000;

const MAX_BUFFER_BYTES = 8_000_000;


type JournalLine =
  | { kind: 'meta'; conversationId: string | null; startedAt: number }
  | { kind: 'frame'; frame: string }
  | { kind: 'end' }
  | { kind: 'overflow' };

function runFile(id: string): string {
  return path.join(RUNS_DIR, `${id.replace(/[^a-zA-Z0-9_-]/g, '_')}.jsonl`);
}

interface LiveStream {
  id: string;
  
  frames: string[];
  bytes: number;
  
  resumable: boolean;
  ended: boolean;
  subscribers: Set<ServerResponse>;
  abortUpstream: () => void;
  onEnded: () => void;
  
  onStop: (() => void) | null;
  graceTimer: NodeJS.Timeout | null;
  purgeTimer: NodeJS.Timeout | null;
  
  conversationId: string | null;
  
  startedAt: number;
  
  lastFrameAt: number;
  
  journalFd: number | null;
}

const streams = new Map<string, LiveStream>();
const pendingConversationAborts = new Map<string, Set<AbortController>>();

export function registerPendingConversationAbort(
  conversationId: string | null | undefined,
  controller: AbortController,
): void {
  if (!conversationId) return;
  let set = pendingConversationAborts.get(conversationId);
  if (!set) {
    set = new Set();
    pendingConversationAborts.set(conversationId, set);
  }
  set.add(controller);
}

export function unregisterPendingConversationAbort(
  conversationId: string | null | undefined,
  controller: AbortController,
): void {
  if (!conversationId) return;
  const set = pendingConversationAborts.get(conversationId);
  if (!set) return;
  set.delete(controller);
  if (set.size === 0) pendingConversationAborts.delete(conversationId);
}

/**
 * A proxy (Vite/http-proxy) or browser tab can drop an SSE socket while the
 * agent keeps running — `ECONNRESET` / `write ECONNABORTED`. Writing into that
 * dead response emits an 'error' on the stream, which without a listener is an
 * uncaught exception that takes the whole Moriko server (and every live run)
 * down with it. Every write therefore goes through these guards.
 */
function responseWritable(res: ServerResponse): boolean {
  if (res.writableEnded || res.destroyed) return false;
  if (res.writable === false) return false;
  const socket = res.socket;
  if (socket && socket.destroyed) return false;
  return true;
}

/** Write one SSE chunk, or report that the subscriber socket is gone. */
export function writeSseChunk(res: ServerResponse, chunk: string): boolean {
  if (!responseWritable(res)) return false;
  try {
    res.write(chunk);
    return true;
  } catch {
    return false;
  }
}

/**
 * Arm an SSE response so a socket error is handled (response destroyed and
 * detached) instead of surfacing as an uncaught 'error' event mid-run.
 */
export function guardSseResponse(id: string, res: ServerResponse): void {
  res.on('error', () => {
    try {
      res.destroy();
    } catch {
    }
    detachStream(id, res);
  });
}


function journalWrite(stream: LiveStream, line: JournalLine): void {
  if (stream.journalFd === null) return;
  try {
    appendFileSync(stream.journalFd, `${JSON.stringify(line)}\n`);
  } catch {
  }
}


function journalDrop(stream: LiveStream): void {
  if (stream.journalFd === null) return;
  try {
    closeSync(stream.journalFd);
  } catch {
  }
  stream.journalFd = null;
  try {
    unlinkSync(runFile(stream.id));
  } catch {
  }
}


export const STALL_TIMEOUT_MS = 240_000;

const STALL_SWEEP_MS = 30_000;

let stallSweepTimer: ReturnType<typeof setInterval> | null = null;


function sweepStalledStreams(): void {
  const now = Date.now();
  for (const stream of streams.values()) {
    if (stream.ended) continue;
    const idle = now - stream.lastFrameAt;
    if (idle <= STALL_TIMEOUT_MS) continue;
    if (idle > STALL_TIMEOUT_MS * 2) {
      
      finishStream(stream.id);
      continue;
    }
    try {
      stream.abortUpstream();
    } catch {
    }
  }
}


export function startStallSweeper(): void {
  if (stallSweepTimer) return;
  stallSweepTimer = setInterval(sweepStalledStreams, STALL_SWEEP_MS);
  stallSweepTimer.unref?.();
}


export function stopStallSweeper(): void {
  if (stallSweepTimer) {
    clearInterval(stallSweepTimer);
    stallSweepTimer = null;
  }
}


export function _resetForTests(): void {
  for (const stream of streams.values()) {
    if (stream.graceTimer) clearTimeout(stream.graceTimer);
    if (stream.purgeTimer) clearTimeout(stream.purgeTimer);
  }
  streams.clear();
  if (stallSweepTimer) {
    clearInterval(stallSweepTimer);
    stallSweepTimer = null;
  }
}

export function createStream(
  id: string,
  hooks: { abortUpstream: () => void; onEnded: () => void; onStop?: () => void },
  meta: { conversationId?: string | null } = {},
): void {
  const conversationId = meta.conversationId ?? null;
  let journalFd: number | null = null;
  try {
    mkdirSync(RUNS_DIR, { recursive: true });
    journalFd = openSync(runFile(id), 'w');
  } catch {
  }
  streams.set(id, {
    id,
    frames: [],
    bytes: 0,
    resumable: true,
    ended: false,
    subscribers: new Set(),
    abortUpstream: hooks.abortUpstream,
    onEnded: hooks.onEnded,
    onStop: hooks.onStop ?? null,
    graceTimer: null,
    purgeTimer: null,
    conversationId,
    startedAt: Date.now(),
    lastFrameAt: Date.now(),
    journalFd,
  });
  if (journalFd !== null) {
    journalWrite(streams.get(id)!, { kind: 'meta', conversationId, startedAt: Date.now() });
  }
}


export function listLiveStreams(): Array<{ id: string; conversationId: string | null; startedAt: number; lastFrameAt: number }> {
  const live: Array<{ id: string; conversationId: string | null; startedAt: number; lastFrameAt: number }> = [];
  for (const stream of streams.values()) {
    if (!stream.ended) {
      live.push({
        id: stream.id,
        conversationId: stream.conversationId,
        startedAt: stream.startedAt,
        lastFrameAt: stream.lastFrameAt,
      });
    }
  }
  return live;
}


export function touchStream(id: string): void {
  const stream = streams.get(id);
  if (!stream || stream.ended) return;
  stream.lastFrameAt = Date.now();
}


export function publishFrame(id: string, frame: string): void {
  const stream = streams.get(id);
  if (!stream || stream.ended) return;
  stream.lastFrameAt = Date.now();
  if (stream.resumable) {
    if (stream.bytes + frame.length > MAX_BUFFER_BYTES) {
      stream.resumable = false;
      stream.frames = [];
      stream.bytes = 0;
      journalWrite(stream, { kind: 'overflow' });
      journalDrop(stream);
    } else {
      stream.frames.push(frame);
      stream.bytes += frame.length;
      journalWrite(stream, { kind: 'frame', frame });
    }
  }
  for (const res of stream.subscribers) {
    writeSseChunk(res, frame);
  }
}

export function broadcastConversationEvent(conversationId: string, payload: unknown): number {
  if (!conversationId) return 0;
  const frame = `data: ${JSON.stringify(payload)}\n\n`;
  let delivered = 0;
  for (const stream of streams.values()) {
    if (stream.ended || stream.conversationId !== conversationId) continue;
    publishFrame(stream.id, frame);
    delivered += 1;
  }
  return delivered;
}

export function emitConversationHarnessEvent(
  conversationId: string,
  event: {
    id: string;
    addonId: string;
    level: 'info' | 'warn' | 'block';
    text: string;
    at: number;
    configMeta?: HarnessConfigEventMetaDTO;
  },
): void {
  if (!conversationId) return;
  const delivered = broadcastConversationEvent(conversationId, {
    type: 'harness_event',
    ...event,
  });
  // When no SSE stream is currently open, publish on the global bus so idle sessions
  // receive real-time config updates without racing an active stream's tail turn order.
  if (delivered === 0) {
    void publishBusEvent('harness:event', { conversationId, event }, event.addonId);
  }

  // If a run is currently active, enqueue non-specialized harness events into the model's
  // live context notice queue so the running model receives them immediately at the next round.
  if (delivered > 0) {
    const kind = event.configMeta?.kind;
    const handledByDedicatedMonitor =
      kind === 'probation' ||
      kind === 'enforcement' ||
      kind === 'mute_output' ||
      kind === 'read_only';
    if (!handledByDedicatedMonitor && kind !== 'system_prompt' && kind !== 'tools_bucket' && kind !== 'shell_list' && kind !== 'workflow') {
      enqueueSessionLiveNotice(conversationId, {
        id: `live-ev-${event.id}`,
        title: `Context injection · ${event.configMeta?.title ?? event.addonId}`,
        content: `[HARNESS LIVE NOTIFICATION · ${event.addonId}]\n${event.text}`,
        at: event.at,
      });
    }
  }
}


export function attachStream(id: string, res: ServerResponse): void {
  const stream = streams.get(id);
  if (!stream) return;
  res.on('error', () => detachStream(id, res));
  stream.subscribers.add(res);
}


export function detachStream(id: string, res: ServerResponse): void {
  const stream = streams.get(id);
  if (!stream) return;
  stream.subscribers.delete(res);
  if (stream.subscribers.size === 0 && !stream.ended) {
    disarmGrace(stream);
    stream.graceTimer = setTimeout(() => {
      stream.graceTimer = null;
      if (stream.subscribers.size === 0 && !stream.ended) stream.abortUpstream();
    }, GRACE_MS);
  }
}

function disarmGrace(stream: LiveStream): void {
  if (stream.graceTimer) {
    clearTimeout(stream.graceTimer);
    stream.graceTimer = null;
  }
}


export function finishStream(id: string): void {
  const stream = streams.get(id);
  if (!stream || stream.ended) return;
  stream.ended = true;
  disarmGrace(stream);
  for (const res of stream.subscribers) {
    if (!res.writableEnded && !res.destroyed) {
      try {
        res.end();
      } catch {
      }
    }
  }
  stream.subscribers.clear();
  journalWrite(stream, { kind: 'end' });
  stream.purgeTimer = setTimeout(() => {
    const current = streams.get(id);
    if (current === stream) streams.delete(id);
    journalDrop(stream);
  }, RETENTION_MS);
  stream.onEnded();
}


export function abortStream(id: string): boolean {
  const stream = streams.get(id);
  if (!stream || stream.ended) return false;
  disarmGrace(stream);
  
  try {
    stream.onStop?.();
  } catch (error) {
    console.error('[streams] stop hook failed:', error);
  }
  stream.abortUpstream();
  
  
  finishStream(id);
  return true;
}

export function abortConversationStreams(conversationId: string): boolean {
  if (!conversationId) return false;
  let abortedAny = false;
  const pending = pendingConversationAborts.get(conversationId);
  if (pending) {
    for (const controller of [...pending]) {
      try {
        controller.abort();
        abortedAny = true;
      } catch {
      }
    }
  }
  for (const stream of [...streams.values()]) {
    if (stream.conversationId !== conversationId || stream.ended) continue;
    if (abortStream(stream.id)) abortedAny = true;
  }
  return abortedAny;
}

export type StreamProbe = 'live' | 'done' | 'unresumable' | 'unknown';

export function probeStream(id: string): StreamProbe {
  const stream = streams.get(id);
  if (!stream) return 'unknown';
  if (!stream.resumable) return 'unresumable';
  return stream.ended ? 'done' : 'live';
}


export function resumeStream(id: string, res: ServerResponse): 'tailing' | 'replayed-done' | 'unknown' | 'unresumable' {
  const stream = streams.get(id);
  if (!stream) return 'unknown';
  if (!stream.resumable) return 'unresumable';
  for (const frame of stream.frames) {
    if (!writeSseChunk(res, frame)) break;
  }
  if (stream.ended) {
    if (!res.writableEnded && !res.destroyed) {
      try {
        res.end();
      } catch {
      }
    }
    return 'replayed-done';
  }
  disarmGrace(stream);
  stream.subscribers.add(res);
  res.on('close', () => detachStream(id, res));
  res.on('error', () => detachStream(id, res));
  return 'tailing';
}



function readJournal(file: string): {
  frames: string[];
  resumable: boolean;
  terminated: boolean;
  conversationId: string | null;
  startedAt: number;
} | null {
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  const frames: string[] = [];
  let resumable = true;
  let terminated = false;
  let conversationId: string | null = null;
  let startedAt = Date.now();
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: JournalLine;
    try {
      parsed = JSON.parse(trimmed) as JournalLine;
    } catch {
      continue;
    }
    switch (parsed.kind) {
      case 'meta':
        conversationId = parsed.conversationId;
        startedAt = parsed.startedAt;
        break;
      case 'frame':
        frames.push(parsed.frame);
        break;
      case 'end':
        terminated = true;
        break;
      case 'overflow':
        resumable = false;
        break;
    }
  }
  return { frames, resumable, terminated, conversationId, startedAt };
}


export function rehydrateRuns(): string[] {
  const resurrected: string[] = [];
  try {
    if (!existsSync(RUNS_DIR)) return resurrected;
    for (const file of readdirSync(RUNS_DIR)) {
      if (!file.endsWith('.jsonl')) continue;
      const id = file.slice(0, -'.jsonl'.length);
      if (streams.has(id)) continue;
      const parsed = readJournal(path.join(RUNS_DIR, file));
      if (!parsed) continue;
      if (parsed.terminated || !parsed.resumable) {
        try {
          unlinkSync(path.join(RUNS_DIR, file));
        } catch {
        }
        continue;
      }
      streams.set(id, {
        id,
        frames: parsed.frames,
        bytes: parsed.frames.reduce((sum, frame) => sum + frame.length, 0),
        resumable: true,
        ended: true,
        subscribers: new Set(),
        lastFrameAt: parsed.startedAt,
        abortUpstream: () => undefined,
        onEnded: () => undefined,
        onStop: null,
        graceTimer: null,
        purgeTimer: setTimeout(() => {
          const current = streams.get(id);
          if (current) {
            streams.delete(id);
            journalDrop(current);
          }
        }, RETENTION_MS),
        conversationId: parsed.conversationId,
        startedAt: parsed.startedAt,
        journalFd: null,
      });
      try {
        unlinkSync(path.join(RUNS_DIR, file));
      } catch {
      }
      resurrected.push(id);
    }
  } catch (error) {
    console.error('[streams] run-journal rehydration failed:', error);
  }
  return resurrected;
}
