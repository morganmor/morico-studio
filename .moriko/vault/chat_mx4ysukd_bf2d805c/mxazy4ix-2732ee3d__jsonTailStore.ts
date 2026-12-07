/**
 * NVMe-friendly Tail-Seek JSON persistence helper for `chat-data.json`.
 *
 * Keeps every conversation file 100% standard valid JSON while avoiding full
 * rewrites during long agent runs:
 *  1. `serializeCanonicalConversation` guarantees a deterministic tail layout:
 *     `chat-data.json` stores pure model context (`{ id, turns }`), and on the
 *     active turn all scalar fields come before `"segments"`. The file
 *     therefore ends with the exact 5-byte sentinel `]}]}\n` (or `]}\n` when
 *     the last turn has no segments array).
 *  2. `appendSegmentsToJsonTail` opens the file with `r+`, verifies the 5-byte
 *     sentinel at `cursor.arrayCloseOffset`, and overwrites ONLY those tail
 *     bytes with the newly completed segment batch + `]}]}\n`.
 *  3. `appendTurnToJsonTail` and `replaceLastTurnAtJsonTail` append or finalize
 *     the last turn at the tail of `"turns":[...]` without touching any earlier
 *     turns on disk.
 */

import { open } from 'node:fs/promises';
import { atomicWriteTextAsync } from './atomicWrite.js';

export const TAIL_SENTINEL = ']}]' + '}\n';
const TAIL_SENTINEL_BYTES = Buffer.from(TAIL_SENTINEL, 'utf8');
const TURNS_CLOSE_SENTINEL = ']}\n';
const TURNS_CLOSE_BYTES = Buffer.from(TURNS_CLOSE_SENTINEL, 'utf8');

export interface JsonTailCursor {
  filePath: string;
  conversationId: string;
  turnId: string;
  /** Exact UTF-8 byte offset of the `]` closing the active turn's `segments` array. */
  arrayCloseOffset: number;
  /** Exact UTF-8 byte offset where the last turn object `{` begins in `chat-data.json`. */
  lastTurnStartOffset?: number;
  hasItems: boolean;
  segmentCount: number;
}

export type TailAppendOutcome =
  | { ok: true; cursor: JsonTailCursor; bytesWritten: number }
  | { ok: false; reason: string };

export function serializeObjectWithLastKey(record: Record<string, unknown>, lastKey: string): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(record)) {
    if (key === lastKey || value === undefined) continue;
    const encoded = JSON.stringify(value);
    if (encoded === undefined) continue;
    parts.push(`${JSON.stringify(key)}:${encoded}`);
  }
  const tailValue = record[lastKey];
  parts.push(`${JSON.stringify(lastKey)}:${JSON.stringify(tailValue ?? [])}`);
  return `{${parts.join(',')}}`;
}

export function serializeCanonicalTurnForTail(turnObj: Record<string, unknown>): {
  json: string;
  hasSegmentsTail: boolean;
  segmentCount: number;
} {
  const segments = Array.isArray(turnObj.segments) ? (turnObj.segments as unknown[]) : undefined;
  if (segments !== undefined || turnObj.role === 'assistant') {
    const segList = segments ?? [];
    const json = serializeObjectWithLastKey({ ...turnObj, segments: segList }, 'segments');
    return {
      json,
      hasSegmentsTail: json.endsWith(']}'),
      segmentCount: segList.length,
    };
  }
  return {
    json: JSON.stringify(turnObj),
    hasSegmentsTail: false,
    segmentCount: 0,
  };
}

export function serializeCanonicalConversation(
  record: Record<string, unknown>,
  activeTurnId?: string,
): {
  json: string;
  cursorMeta: {
    turnId: string;
    arrayCloseOffset: number;
    lastTurnStartOffset: number;
    hasItems: boolean;
    segmentCount: number;
  } | null;
} {
  const rawTurns = Array.isArray(record.turns) ? (record.turns as unknown[]) : [];
  const lastTurn = rawTurns.length > 0 ? rawTurns[rawTurns.length - 1] : null;
  const tailTurnObj =
    lastTurn && typeof lastTurn === 'object' && !Array.isArray(lastTurn)
      ? (lastTurn as Record<string, unknown>)
      : null;
  const tailTurnId = typeof tailTurnObj?.id === 'string' ? tailTurnObj.id : null;

  const rootParts: string[] = [];
  for (const [key, value] of Object.entries(record)) {
    if (key === 'turns' || value === undefined) continue;
    const encoded = JSON.stringify(value);
    if (encoded === undefined) continue;
    rootParts.push(`${JSON.stringify(key)}:${encoded}`);
  }

  if (!tailTurnObj || !tailTurnId) {
    const json = `{${[...rootParts, '"turns":[]'].join(',')}}\n`;
    return { json, cursorMeta: null };
  }

  const prefixTurns = rawTurns.slice(0, -1).map((turn) => JSON.stringify(turn));
  const prefixTurnsJoined = prefixTurns.join(',');
  const rootPrefix = `{${rootParts.join(',')}${rootParts.length > 0 ? ',' : ''}"turns":[${prefixTurnsJoined}${prefixTurns.length > 0 ? ',' : ''}`;
  const lastTurnStartOffset = Buffer.byteLength(rootPrefix, 'utf8');
  const tailSerialized = serializeCanonicalTurnForTail(tailTurnObj);
  const json = `${rootPrefix}${tailSerialized.json}]}\n`;

  if (!tailSerialized.hasSegmentsTail || !json.endsWith(TAIL_SENTINEL)) {
    return { json, cursorMeta: null };
  }
  const totalBytes = Buffer.byteLength(json, 'utf8');
  return {
    json,
    cursorMeta: {
      turnId: activeTurnId ?? tailTurnId,
      arrayCloseOffset: totalBytes - TAIL_SENTINEL_BYTES.length,
      lastTurnStartOffset,
      hasItems: tailSerialized.segmentCount > 0,
      segmentCount: tailSerialized.segmentCount,
    },
  };
}

export async function writeCanonicalConversationFile(
  filePath: string,
  record: Record<string, unknown>,
  activeTurnId?: string,
): Promise<JsonTailCursor | null> {
  const { json, cursorMeta } = serializeCanonicalConversation(record, activeTurnId);
  await atomicWriteTextAsync(filePath, json);
  if (!cursorMeta || typeof record.id !== 'string') return null;
  return {
    filePath,
    conversationId: record.id,
    turnId: cursorMeta.turnId,
    arrayCloseOffset: cursorMeta.arrayCloseOffset,
    lastTurnStartOffset: cursorMeta.lastTurnStartOffset,
    hasItems: cursorMeta.hasItems,
    segmentCount: cursorMeta.segmentCount,
  };
}

export async function appendSegmentsToJsonTail(
  cursor: JsonTailCursor,
  newSegments: readonly Record<string, unknown>[],
): Promise<TailAppendOutcome> {
  if (newSegments.length === 0) {
    return { ok: true, cursor, bytesWritten: 0 };
  }
  const serialized = newSegments.map((segment) => JSON.stringify(segment)).join(',');
  const payload = Buffer.from(
    `${cursor.hasItems ? ',' : ''}${serialized}${TAIL_SENTINEL}`,
    'utf8',
  );

  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(cursor.filePath, 'r+');
    const stats = await handle.stat();
    const expectedSize = cursor.arrayCloseOffset + TAIL_SENTINEL_BYTES.length;
    if (stats.size !== expectedSize) {
      return { ok: false, reason: `size_mismatch:${stats.size}!=${expectedSize}` };
    }
    const probe = Buffer.alloc(TAIL_SENTINEL_BYTES.length);
    const readRes = await handle.read(probe, 0, probe.length, cursor.arrayCloseOffset);
    if (readRes.bytesRead !== TAIL_SENTINEL_BYTES.length || Buffer.compare(probe, TAIL_SENTINEL_BYTES) !== 0) {
      return { ok: false, reason: 'tail_sentinel_mismatch' };
    }
    await handle.write(payload, 0, payload.length, cursor.arrayCloseOffset);
    await handle.truncate(cursor.arrayCloseOffset + payload.length);
    return {
      ok: true,
      bytesWritten: payload.length,
      cursor: {
        ...cursor,
        arrayCloseOffset: cursor.arrayCloseOffset + payload.length - TAIL_SENTINEL_BYTES.length,
        hasItems: true,
        segmentCount: cursor.segmentCount + newSegments.length,
      },
    };
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message : String(error),
    };
  } finally {
    if (handle) {
      try {
        await handle.close();
      } catch {
      }
    }
  }
}

/**
 * Append a brand-new turn object to the end of `"turns":[...]` in `chat-data.json`
 * without rewriting earlier turns.
 */
export async function appendTurnToJsonTail(
  filePath: string,
  conversationId: string,
  turnObj: Record<string, unknown>,
): Promise<{ ok: true; cursor: JsonTailCursor | null; lastTurnStartOffset: number } | { ok: false; reason: string }> {
  const turnId = typeof turnObj.id === 'string' ? turnObj.id : '';
  if (!turnId) return { ok: false, reason: 'missing_turn_id' };
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(filePath, 'r+');
    const stats = await handle.stat();
    if (stats.size < 12) return { ok: false, reason: 'file_too_small' };
    const probeLen = Math.min(stats.size, 32);
    const probe = Buffer.alloc(probeLen);
    const probeStart = stats.size - probeLen;
    const { bytesRead } = await handle.read(probe, 0, probeLen, probeStart);
    const tailStr = probe.toString('utf8', 0, bytesRead);
    const trimmed = tailStr.replace(/\s+$/, '');
    if (!trimmed.endsWith(']}')) {
      return { ok: false, reason: 'missing_turns_close_sentinel' };
    }
    const trailingWsBytes = Buffer.byteLength(tailStr, 'utf8') - Buffer.byteLength(trimmed, 'utf8');
    const turnsCloseOffset = stats.size - trailingWsBytes - 2;
    const beforeClose = trimmed.slice(0, -2).trimEnd();
    const isEmptyArray = beforeClose.endsWith('[');
    const prefix = isEmptyArray ? '' : ',';
    const lastTurnStartOffset = turnsCloseOffset + Buffer.byteLength(prefix, 'utf8');
    const tailSerialized = serializeCanonicalTurnForTail(turnObj);
    const writeStr = `${prefix}${tailSerialized.json}${TURNS_CLOSE_SENTINEL}`;
    const payload = Buffer.from(writeStr, 'utf8');
    await handle.write(payload, 0, payload.length, turnsCloseOffset);
    const newSize = turnsCloseOffset + payload.length;
    await handle.truncate(newSize);
    if (tailSerialized.hasSegmentsTail) {
      return {
        ok: true,
        lastTurnStartOffset,
        cursor: {
          filePath,
          conversationId,
          turnId,
          arrayCloseOffset: newSize - TAIL_SENTINEL_BYTES.length,
          lastTurnStartOffset,
          hasItems: tailSerialized.segmentCount > 0,
          segmentCount: tailSerialized.segmentCount,
        },
      };
    }
    return {
      ok: true,
      lastTurnStartOffset,
      cursor: null,
    };
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message : String(error),
    };
  } finally {
    if (handle) {
      try {
        await handle.close();
      } catch {
      }
    }
  }
}

/**
 * Replace ONLY the final turn in `chat-data.json` at `lastTurnStartOffset`
 * without rewriting earlier turns.
 */
export async function replaceLastTurnAtJsonTail(
  filePath: string,
  conversationId: string,
  lastTurnStartOffset: number,
  turnObj: Record<string, unknown>,
): Promise<{ ok: true; cursor: JsonTailCursor | null } | { ok: false; reason: string }> {
  const turnId = typeof turnObj.id === 'string' ? turnObj.id : '';
  if (!turnId || lastTurnStartOffset < 10) return { ok: false, reason: 'invalid_offset' };
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(filePath, 'r+');
    const stats = await handle.stat();
    if (stats.size <= lastTurnStartOffset) return { ok: false, reason: 'offset_past_eof' };
    const check = Buffer.alloc(1);
    const { bytesRead } = await handle.read(check, 0, 1, lastTurnStartOffset);
    if (bytesRead !== 1 || check[0] !== 0x7b) {
      return { ok: false, reason: 'turn_start_brace_mismatch' };
    }
    const tailSerialized = serializeCanonicalTurnForTail(turnObj);
    const payload = Buffer.from(`${tailSerialized.json}${TURNS_CLOSE_SENTINEL}`, 'utf8');
    await handle.write(payload, 0, payload.length, lastTurnStartOffset);
    const newSize = lastTurnStartOffset + payload.length;
    await handle.truncate(newSize);
    if (tailSerialized.hasSegmentsTail) {
      return {
        ok: true,
        cursor: {
          filePath,
          conversationId,
          turnId,
          arrayCloseOffset: newSize - TAIL_SENTINEL_BYTES.length,
          lastTurnStartOffset,
          hasItems: tailSerialized.segmentCount > 0,
          segmentCount: tailSerialized.segmentCount,
        },
      };
    }
    return { ok: true, cursor: null };
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message : String(error),
    };
  } finally {
    if (handle) {
      try {
        await handle.close();
      } catch {
      }
    }
  }
}

export function hydrateTurnTextFromSegments(record: Record<string, unknown>): void {
  const turns = record.turns;
  if (!Array.isArray(turns)) return;
  for (const rawTurn of turns) {
    if (!rawTurn || typeof rawTurn !== 'object') continue;
    const turn = rawTurn as Record<string, unknown>;
    if (turn.role !== 'assistant' || !Array.isArray(turn.segments) || turn.segments.length === 0) continue;
    const segments = turn.segments as Array<{ type?: unknown; text?: unknown }>;
    if (typeof turn.content !== 'string' || turn.content.length === 0) {
      let text = '';
      for (const seg of segments) {
        if (seg && seg.type === 'text' && typeof seg.text === 'string') text += seg.text;
      }
      if (text.length > 0) turn.content = text;
    }
    if (typeof turn.reasoning !== 'string' || turn.reasoning.length === 0) {
      let reasoning = '';
      for (const seg of segments) {
        if (seg && seg.type === 'reasoning' && typeof seg.text === 'string') reasoning += seg.text;
      }
      if (reasoning.length > 0) turn.reasoning = reasoning;
    }
  }
}
