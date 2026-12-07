/**
 * NVMe-friendly Tail-Seek JSON persistence helper for `chat-data.json`.
 *
 * Keeps every conversation file 100% standard valid JSON while avoiding full
 * 3-6 MB rewrites during long agent runs:
 *  1. `serializeCanonicalConversation` guarantees a deterministic tail layout:
 *     all conversation metadata comes before `"turns"`, and on the active
 *     streaming turn all scalar fields come before `"segments"`. The file
 *     therefore always ends with the exact 5-byte sentinel `]}]}\\n`.
 *  2. `appendSegmentsToJsonTail` opens the file with `r+`, verifies the 5-byte
 *     sentinel at `cursor.arrayCloseOffset`, and overwrites ONLY those tail
 *     bytes with the newly completed segment batch + `]}]}\\n`.
 *     Bytes `0 .. arrayCloseOffset - 1` are never read, stringified, or
 *     rewritten to NAND flash.
 */

import { open } from 'node:fs/promises';
import { atomicWriteTextAsync } from './atomicWrite.js';

export const TAIL_SENTINEL = ']}]' + '}\n';
const TAIL_SENTINEL_BYTES = Buffer.from(TAIL_SENTINEL, 'utf8');

export interface JsonTailCursor {
  filePath: string;
  conversationId: string;
  turnId: string;
  /** Exact UTF-8 byte offset of the `]` closing the active turn's `segments` array. */
  arrayCloseOffset: number;
  hasItems: boolean;
  segmentCount: number;
}

export type TailAppendOutcome =
  | { ok: true; cursor: JsonTailCursor; bytesWritten: number }
  | { ok: false; reason: string };

function serializeObjectWithLastKey(record: Record<string, unknown>, lastKey: string): string {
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

export function serializeCanonicalConversation(
  record: Record<string, unknown>,
  activeTurnId?: string,
): {
  json: string;
  cursorMeta: { turnId: string; arrayCloseOffset: number; hasItems: boolean; segmentCount: number } | null;
} {
  const rawTurns = Array.isArray(record.turns) ? (record.turns as unknown[]) : [];
  const lastTurn = rawTurns.length > 0 ? rawTurns[rawTurns.length - 1] : null;
  const tailTurnObj =
    lastTurn && typeof lastTurn === 'object' && !Array.isArray(lastTurn)
      ? (lastTurn as Record<string, unknown>)
      : null;
  const tailTurnId = typeof tailTurnObj?.id === 'string' ? tailTurnObj.id : null;

  if (!activeTurnId || !tailTurnObj || tailTurnId !== activeTurnId) {
    return {
      json: `${serializeObjectWithLastKey(record, 'turns')}\n`,
      cursorMeta: null,
    };
  }

  const rootParts: string[] = [];
  for (const [key, value] of Object.entries(record)) {
    if (key === 'turns' || value === undefined) continue;
    const encoded = JSON.stringify(value);
    if (encoded === undefined) continue;
    rootParts.push(`${JSON.stringify(key)}:${encoded}`);
  }

  const prefixTurns = rawTurns.slice(0, -1).map((turn) => JSON.stringify(turn));
  const segments = Array.isArray(tailTurnObj.segments) ? (tailTurnObj.segments as unknown[]) : [];
  const canonicalTailTurn = serializeObjectWithLastKey(
    { ...tailTurnObj, segments },
    'segments',
  );
  const turnsArrayJson = `[${[...prefixTurns, canonicalTailTurn].join(',')}]`;
  rootParts.push(`"turns":${turnsArrayJson}`);
  const json = `{${rootParts.join(',')}}\n`;

  if (!json.endsWith(TAIL_SENTINEL)) {
    return { json, cursorMeta: null };
  }
  const totalBytes = Buffer.byteLength(json, 'utf8');
  return {
    json,
    cursorMeta: {
      turnId: activeTurnId,
      arrayCloseOffset: totalBytes - TAIL_SENTINEL_BYTES.length,
      hasItems: segments.length > 0,
      segmentCount: segments.length,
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
