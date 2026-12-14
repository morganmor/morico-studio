/**
 * NVMe-friendly Tail-Seek JSON persistence helper for `chat-data.json`.
 *
 * Keeps every conversation file 100% standard valid JSON while avoiding full
 * rewrites and avoiding monolithic V8 string allocations on large conversations:
 *  1. `writeCanonicalConversationFile` streams turn-by-turn in bounded ~1 MB
 *     chunks to a `.tmp` descriptor (never building a single 200+ MB string in
 *     V8 heap) and guarantees a deterministic tail layout where `"segments"` is
 *     the final key of the active assistant turn (`]}]}\n`).
 *  2. `probeJsonTailCursorFromDisk` recovers the exact `JsonTailCursor` and
 *     `lastTurnStartOffset` directly from the tail bytes of `chat-data.json`
 *     (O(size of last turn), never reading the full file) when the in-memory
 *     cursor cache misses (e.g. after server restart).
 *  3. `appendSegmentsToJsonTail`, `appendTurnToJsonTail`, and
 *     `replaceLastTurnAtJsonTail` mutate ONLY the tail bytes via `r+` seek +
 *     truncate without touching earlier turns on disk.
 */

import { open, type FileHandle } from 'node:fs/promises';
import { atomicReplaceViaTmpAsync, enqueueFileWrite } from './atomicWrite.js';

export const TAIL_SENTINEL = ']}]' + '}\n';
const TAIL_SENTINEL_BYTES = Buffer.from(TAIL_SENTINEL, 'utf8');
const TURNS_CLOSE_SENTINEL = ']}\n';
const STREAM_CHUNK_THRESHOLD_BYTES = 1024 * 1024; // 1 MB bounded write buffer
const INITIAL_TAIL_SCAN_BYTES = 256 * 1024; // 256 KB initial reverse-scan window

export interface JsonTailCursor {
  filePath: string;
  conversationId: string;
  turnId: string;
  /** Exact UTF-8 byte offset of the `]` closing the active turn's `segments` array, or -1 if non-segment tail turn. */
  arrayCloseOffset: number;
  /** Exact UTF-8 byte offset where the last turn object `{` begins in `chat-data.json`. */
  lastTurnStartOffset?: number;
  hasItems: boolean;
  segmentCount: number;
}

export type TailAppendOutcome =
  | { ok: true; cursor: JsonTailCursor; bytesWritten: number }
  | { ok: false; reason: string };

export type DiskTailProbeOutcome =
  | {
      ok: true;
      emptyTurns: boolean;
      fileSize: number;
      turnsCloseOffset: number;
      lastTurnStartOffset: number;
      turnId: string | null;
      turn: Record<string, unknown> | null;
      cursor: JsonTailCursor | null;
      previousTurnId: string | null;
      previousTurnStartOffset: number;
    }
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

/**
 * Stream-write `chat-data.json` turn-by-turn in bounded ~1 MB chunks so V8
 * NEVER allocates a single 200+ MB monolithic JSON string in memory.
 */
export async function writeCanonicalConversationFile(
  filePath: string,
  record: Record<string, unknown>,
  activeTurnId?: string,
): Promise<JsonTailCursor | null> {
  const rawTurns = Array.isArray(record.turns) ? (record.turns as unknown[]) : [];
  const lastTurn = rawTurns.length > 0 ? rawTurns[rawTurns.length - 1] : null;
  const tailTurnObj =
    lastTurn && typeof lastTurn === 'object' && !Array.isArray(lastTurn)
      ? (lastTurn as Record<string, unknown>)
      : null;
  const tailTurnId = typeof tailTurnObj?.id === 'string' ? tailTurnObj.id : null;

  let cursorResult: JsonTailCursor | null = null;

  await atomicReplaceViaTmpAsync(filePath, async (tmpPath) => {
    let handle: FileHandle | null = null;
    const bufferedChunks: string[] = [];
    let bufferedBytes = 0;
    let totalBytes = 0;

    const flushBuffer = async (): Promise<void> => {
      if (bufferedChunks.length === 0 || !handle) return;
      const payload = Buffer.from(bufferedChunks.join(''), 'utf8');
      bufferedChunks.length = 0;
      bufferedBytes = 0;
      let written = 0;
      while (written < payload.length) {
        const res = await handle.write(payload, written, payload.length - written, null);
        if (res.bytesWritten <= 0) {
          throw new Error(`Short write while streaming canonical JSON to ${tmpPath}`);
        }
        written += res.bytesWritten;
      }
    };

    const pushText = async (chunk: string): Promise<void> => {
      if (!chunk) return;
      const byteLen = Buffer.byteLength(chunk, 'utf8');
      bufferedChunks.push(chunk);
      bufferedBytes += byteLen;
      totalBytes += byteLen;
      if (bufferedBytes >= STREAM_CHUNK_THRESHOLD_BYTES) {
        await flushBuffer();
      }
    };

    handle = await open(tmpPath, 'w');
    try {
      await pushText('{');
      let wroteRootField = false;
      for (const [key, value] of Object.entries(record)) {
        if (key === 'turns' || value === undefined) continue;
        const encoded = JSON.stringify(value);
        if (encoded === undefined) continue;
        if (wroteRootField) await pushText(',');
        await pushText(`${JSON.stringify(key)}:${encoded}`);
        wroteRootField = true;
      }
      if (wroteRootField) await pushText(',');
      await pushText('"turns":[');

      if (!tailTurnObj || !tailTurnId) {
        await pushText(']}\n');
        await flushBuffer();
        cursorResult = null;
        return;
      }

      for (let i = 0; i < rawTurns.length - 1; i += 1) {
        if (i > 0) await pushText(',');
        await pushText(JSON.stringify(rawTurns[i]));
      }
      if (rawTurns.length > 1) {
        await pushText(',');
      }

      const lastTurnStartOffset = totalBytes;
      const tailSerialized = serializeCanonicalTurnForTail(tailTurnObj);
      await pushText(tailSerialized.json);
      await pushText(TURNS_CLOSE_SENTINEL);
      await flushBuffer();

      if (tailSerialized.hasSegmentsTail && typeof record.id === 'string') {
        cursorResult = {
          filePath,
          conversationId: record.id,
          turnId: activeTurnId ?? tailTurnId,
          arrayCloseOffset: totalBytes - TAIL_SENTINEL_BYTES.length,
          lastTurnStartOffset,
          hasItems: tailSerialized.segmentCount > 0,
          segmentCount: tailSerialized.segmentCount,
        };
      } else if (typeof record.id === 'string') {
        cursorResult = {
          filePath,
          conversationId: record.id,
          turnId: activeTurnId ?? tailTurnId,
          arrayCloseOffset: -1,
          lastTurnStartOffset,
          hasItems: false,
          segmentCount: 0,
        };
      } else {
        cursorResult = null;
      }
    } finally {
      await handle.close();
    }
  });

  if (cursorResult && (cursorResult as JsonTailCursor).arrayCloseOffset < 0) {
    // Preserve public contract of writeCanonicalConversationFile returning null when tail turn has no segments array.
    return null;
  }
  return cursorResult;
}

function isAsciiWhitespace(byte: number): boolean {
  return byte === 0x20 || byte === 0x0a || byte === 0x0d || byte === 0x09;
}

async function countPrecedingBackslashes(
  handle: FileHandle,
  buf: Buffer,
  windowStart: number,
  quoteIndexInBuf: number,
): Promise<number> {
  let count = 0;
  let idx = quoteIndexInBuf - 1;
  while (idx >= 0 && buf[idx] === 0x5c) {
    count += 1;
    idx -= 1;
  }
  if (idx >= 0 || windowStart === 0) {
    return count;
  }
  // Quote sat right against a chain of `\` reaching index 0 of our window; read preceding bytes.
  let pos = windowStart;
  const lookback = Buffer.alloc(64);
  while (pos > 0) {
    const readLen = Math.min(64, pos);
    pos -= readLen;
    const { bytesRead } = await handle.read(lookback, 0, readLen, pos);
    if (bytesRead !== readLen) break;
    for (let j = readLen - 1; j >= 0; j -= 1) {
      if (lookback[j] === 0x5c) {
        count += 1;
      } else {
        return count;
      }
    }
  }
  return count;
}

/**
 * Scan backwards from `objectEndExclusive` (where the last non-whitespace byte
 * before `objectEndExclusive` is `}`) to locate the matching `{` of a JSON
 * object without reading the rest of a multi-hundred-MB file.
 */
async function findJsonObjectStartBackwards(
  handle: FileHandle,
  objectEndExclusive: number,
): Promise<{ ok: true; startOffset: number; endExclusive: number; objectBuffer: Buffer; precedingByte: number; precedingOffset: number } | { ok: false; reason: string }> {
  let windowSize = Math.min(objectEndExclusive, INITIAL_TAIL_SCAN_BYTES);
  while (windowSize > 0) {
    const windowStart = objectEndExclusive - windowSize;
    const buf = Buffer.allocUnsafe(windowSize);
    const { bytesRead } = await handle.read(buf, 0, windowSize, windowStart);
    if (bytesRead !== windowSize) {
      return { ok: false, reason: 'short_read_during_tail_scan' };
    }

    let endIdx = windowSize - 1;
    while (endIdx >= 0 && isAsciiWhitespace(buf[endIdx]!)) {
      endIdx -= 1;
    }
    if (endIdx < 0 || buf[endIdx] !== 0x7d) {
      return { ok: false, reason: 'tail_turn_missing_closing_brace' };
    }

    let inString = false;
    let braceDepth = 0;
    for (let i = endIdx; i >= 0; i -= 1) {
      const b = buf[i]!;
      if (inString) {
        if (b !== 0x22) continue;
        const slashes = await countPrecedingBackslashes(handle, buf, windowStart, i);
        if ((slashes & 1) === 0) {
          inString = false;
        }
        continue;
      }
      if (b === 0x22) {
        inString = true;
      } else if (b === 0x7d) {
        braceDepth += 1;
      } else if (b === 0x7b) {
        braceDepth -= 1;
        if (braceDepth < 0) {
          return { ok: false, reason: 'unbalanced_braces_in_tail' };
        }
        if (braceDepth === 0) {
          const startOffset = windowStart + i;
          const endOffset = windowStart + endIdx + 1;
          // Find the non-whitespace byte immediately preceding `{`.
          let prevIdx = i - 1;
          let precedingByte = -1;
          let precedingOffset = -1;
          while (prevIdx >= 0 && isAsciiWhitespace(buf[prevIdx]!)) {
            prevIdx -= 1;
          }
          if (prevIdx >= 0) {
            precedingByte = buf[prevIdx]!;
            precedingOffset = windowStart + prevIdx;
          } else if (startOffset > 0) {
            let probeEnd = startOffset;
            const preBuf = Buffer.alloc(64);
            while (probeEnd > 0 && precedingByte === -1) {
              const len = Math.min(64, probeEnd);
              probeEnd -= len;
              const preRes = await handle.read(preBuf, 0, len, probeEnd);
              for (let k = preRes.bytesRead - 1; k >= 0; k -= 1) {
                if (!isAsciiWhitespace(preBuf[k]!)) {
                  precedingByte = preBuf[k]!;
                  precedingOffset = probeEnd + k;
                  break;
                }
              }
            }
          }
          return {
            ok: true,
            startOffset,
            endExclusive: endOffset,
            objectBuffer: buf.subarray(i, endIdx + 1),
            precedingByte,
            precedingOffset,
          };
        }
      }
    }

    if (windowStart === 0) {
      return { ok: false, reason: 'turn_start_brace_not_found' };
    }
    windowSize = Math.min(objectEndExclusive, windowSize * 4);
  }
  return { ok: false, reason: 'empty_tail_window' };
}

function objectBufferHasSegmentsAsLastKey(turnBuf: Buffer): boolean {
  // Verify the turn JSON ends with `]}` and that the key owning that final `[...]` is `"segments"`.
  let i = turnBuf.length - 1;
  while (i >= 0 && isAsciiWhitespace(turnBuf[i]!)) i -= 1;
  if (i < 1 || turnBuf[i] !== 0x7d) return false;
  i -= 1;
  while (i >= 0 && isAsciiWhitespace(turnBuf[i]!)) i -= 1;
  if (i < 1 || turnBuf[i] !== 0x5d) return false;

  let inString = false;
  let bracketDepth = 0;
  let braceDepth = 0;
  for (let p = i; p >= 0; p -= 1) {
    const b = turnBuf[p]!;
    if (inString) {
      if (b !== 0x22) continue;
      let slashes = 0;
      let s = p - 1;
      while (s >= 0 && turnBuf[s] === 0x5c) {
        slashes += 1;
        s -= 1;
      }
      if ((slashes & 1) === 0) inString = false;
      continue;
    }
    if (b === 0x22) {
      inString = true;
    } else if (b === 0x5d) {
      bracketDepth += 1;
    } else if (b === 0x5b) {
      bracketDepth -= 1;
      if (bracketDepth === 0 && braceDepth === 0) {
        // Preceding tokens before `[` must be `:` and `"segments"`.
        let k = p - 1;
        while (k >= 0 && isAsciiWhitespace(turnBuf[k]!)) k -= 1;
        if (k < 0 || turnBuf[k] !== 0x3a) return false;
        k -= 1;
        while (k >= 0 && isAsciiWhitespace(turnBuf[k]!)) k -= 1;
        const keyLiteral = Buffer.from('"segments"', 'utf8');
        const keyStart = k - keyLiteral.length + 1;
        if (keyStart < 0) return false;
        return Buffer.compare(turnBuf.subarray(keyStart, k + 1), keyLiteral) === 0;
      }
    } else if (b === 0x7d) {
      braceDepth += 1;
    } else if (b === 0x7b) {
      braceDepth -= 1;
    }
  }
  return false;
}

/**
 * Recover the exact tail cursor + last turn metadata directly from the tail of
 * `chat-data.json` on disk without loading or parsing the whole file.
 */
export async function probeJsonTailCursorFromDisk(
  filePath: string,
  conversationId: string,
): Promise<DiskTailProbeOutcome> {
  return enqueueFileWrite(filePath, async () => {
    let handle: FileHandle | null = null;
    try {
      handle = await open(filePath, 'r');
      const stats = await handle.stat();
      if (stats.size < 12) {
        return { ok: false, reason: `file_too_small:${stats.size}` };
      }

      const probeLen = Math.min(stats.size, 64);
      const probe = Buffer.alloc(probeLen);
      const probeStart = stats.size - probeLen;
      const { bytesRead } = await handle.read(probe, 0, probeLen, probeStart);
      let endIdx = bytesRead - 1;
      while (endIdx >= 0 && isAsciiWhitespace(probe[endIdx]!)) {
        endIdx -= 1;
      }
      if (endIdx < 1 || probe[endIdx] !== 0x7d || probe[endIdx - 1] !== 0x5d) {
        return { ok: false, reason: 'missing_turns_close_sentinel' };
      }
      const turnsCloseOffset = probeStart + endIdx - 1;

      // Check byte immediately before `]` (skipping whitespace) to detect `"turns":[]`.
      let beforeCloseByte = -1;
      let bIdx = endIdx - 2;
      while (bIdx >= 0 && isAsciiWhitespace(probe[bIdx]!)) {
        bIdx -= 1;
      }
      if (bIdx >= 0) {
        beforeCloseByte = probe[bIdx]!;
      } else if (turnsCloseOffset > 0) {
        const pre = Buffer.alloc(Math.min(64, turnsCloseOffset));
        const preStart = turnsCloseOffset - pre.length;
        const preRes = await handle.read(pre, 0, pre.length, preStart);
        for (let k = preRes.bytesRead - 1; k >= 0; k -= 1) {
          if (!isAsciiWhitespace(pre[k]!)) {
            beforeCloseByte = pre[k]!;
            break;
          }
        }
      }

      if (beforeCloseByte === 0x5b) {
        return {
          ok: true,
          emptyTurns: true,
          fileSize: stats.size,
          turnsCloseOffset,
          lastTurnStartOffset: -1,
          turnId: null,
          turn: null,
          cursor: null,
          previousTurnId: null,
          previousTurnStartOffset: -1,
        };
      }

      const found = await findJsonObjectStartBackwards(handle, turnsCloseOffset);
      if (!found.ok) {
        return found;
      }
      if (found.precedingByte !== 0x2c && found.precedingByte !== 0x5b) {
        return { ok: false, reason: `unexpected_turn_prefix_byte:${found.precedingByte}` };
      }

      let parsedTurn: Record<string, unknown>;
      try {
        const raw = JSON.parse(found.objectBuffer.toString('utf8')) as unknown;
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          return { ok: false, reason: 'last_turn_not_an_object' };
        }
        parsedTurn = raw as Record<string, unknown>;
      } catch (err) {
        return {
          ok: false,
          reason: `last_turn_parse_error:${err instanceof Error ? err.message : String(err)}`,
        };
      }

      const turnId = typeof parsedTurn.id === 'string' && parsedTurn.id ? parsedTurn.id : null;
      if (!turnId) {
        return { ok: false, reason: 'last_turn_missing_id' };
      }

      // Optionally inspect the turn immediately before the last turn (if preceded by `,`) so
      // callers can detect adjacent duplicate turn IDs or confirm predecessor turn ID.
      let previousTurnId: string | null = null;
      let previousTurnStartOffset = -1;
      if (found.precedingByte === 0x2c && found.precedingOffset > 10) {
        const prevFound = await findJsonObjectStartBackwards(handle, found.precedingOffset);
        if (prevFound.ok && (prevFound.precedingByte === 0x2c || prevFound.precedingByte === 0x5b)) {
          try {
            const prevParsed = JSON.parse(prevFound.objectBuffer.toString('utf8')) as { id?: unknown };
            if (prevParsed && typeof prevParsed === 'object' && typeof prevParsed.id === 'string') {
              previousTurnId = prevParsed.id;
              previousTurnStartOffset = prevFound.startOffset;
            }
          } catch {
          }
        }
      }

      const tailMatchesSentinel =
        stats.size >= TAIL_SENTINEL_BYTES.length &&
        bytesRead >= TAIL_SENTINEL_BYTES.length &&
        Buffer.compare(
          probe.subarray(bytesRead - TAIL_SENTINEL_BYTES.length, bytesRead),
          TAIL_SENTINEL_BYTES,
        ) === 0;

      const segments = Array.isArray(parsedTurn.segments) ? (parsedTurn.segments as unknown[]) : undefined;
      const canonicalSegmentsTail =
        tailMatchesSentinel &&
        segments !== undefined &&
        found.endExclusive === turnsCloseOffset &&
        objectBufferHasSegmentsAsLastKey(found.objectBuffer);

      const cursor: JsonTailCursor = {
        filePath,
        conversationId,
        turnId,
        arrayCloseOffset: canonicalSegmentsTail ? stats.size - TAIL_SENTINEL_BYTES.length : -1,
        lastTurnStartOffset: found.startOffset,
        hasItems: (segments?.length ?? 0) > 0,
        segmentCount: segments?.length ?? 0,
      };

      return {
        ok: true,
        emptyTurns: false,
        fileSize: stats.size,
        turnsCloseOffset,
        lastTurnStartOffset: found.startOffset,
        turnId,
        turn: parsedTurn,
        cursor,
        previousTurnId,
        previousTurnStartOffset,
      };
    } catch (error) {
      return {
        ok: false,
        reason: error instanceof Error ? error.message : String(error),
      };
    } finally {
      if (handle) {
        await handle.close();
      }
    }
  });
}

export interface TurnTerminalTailMeta {
  finishReason?: string | null;
  error?: string | null;
  usage?: unknown;
  steers?: unknown[];
  injections?: unknown[];
}

/**
 * Seal an active assistant turn at its `segments` array tail (`cursor.arrayCloseOffset`)
 * by appending any remaining unflushed segments, closing `"segments":[...]`, and writing
 * terminal metadata (`finishReason`, `error`, `usage`) right before `}]}\n` —
 * rewriting ZERO bytes of already-flushed segments or earlier turns.
 */
export async function sealTurnAtJsonTail(
  cursor: JsonTailCursor,
  remainingSegments: readonly Record<string, unknown>[],
  terminalMeta: TurnTerminalTailMeta,
): Promise<TailAppendOutcome> {
  return enqueueFileWrite(cursor.filePath, async () => {
    const segSerialized =
      remainingSegments.length > 0
        ? `${cursor.hasItems ? ',' : ''}${remainingSegments.map((segment) => JSON.stringify(segment)).join(',')}`
        : '';

    const footerParts: string[] = [];
    if (Array.isArray(terminalMeta.injections) && terminalMeta.injections.length > 0) {
      footerParts.push(`"injections":${JSON.stringify(terminalMeta.injections)}`);
    }
    if (Array.isArray(terminalMeta.steers) && terminalMeta.steers.length > 0) {
      footerParts.push(`"steers":${JSON.stringify(terminalMeta.steers)}`);
    }
    if (terminalMeta.usage !== undefined && terminalMeta.usage !== null) {
      footerParts.push(`"usage":${JSON.stringify(terminalMeta.usage)}`);
    }
    if (typeof terminalMeta.error === 'string' && terminalMeta.error.length > 0) {
      footerParts.push(`"error":${JSON.stringify(terminalMeta.error)}`);
    }
    if (typeof terminalMeta.finishReason === 'string' && terminalMeta.finishReason.length > 0) {
      footerParts.push(`"finishReason":${JSON.stringify(terminalMeta.finishReason)}`);
    }

    const hasFooter = footerParts.length > 0;
    const payloadStr = hasFooter
      ? `${segSerialized}],${footerParts.join(',')}}${TURNS_CLOSE_SENTINEL}`
      : `${segSerialized}${TAIL_SENTINEL}`;
    const payload = Buffer.from(payloadStr, 'utf8');

    let handle: FileHandle | null = null;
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
      const newSize = cursor.arrayCloseOffset + payload.length;
      await handle.truncate(newSize);
      const nextSegmentCount = cursor.segmentCount + remainingSegments.length;
      return {
        ok: true,
        bytesWritten: payload.length,
        cursor: {
          ...cursor,
          arrayCloseOffset: hasFooter ? -1 : newSize - TAIL_SENTINEL_BYTES.length,
          hasItems: cursor.hasItems || remainingSegments.length > 0,
          segmentCount: nextSegmentCount,
        },
      };
    } catch (error) {
      return {
        ok: false,
        reason: error instanceof Error ? error.message : String(error),
      };
    } finally {
      if (handle) {
        await handle.close();
      }
    }
  });
}

export async function appendSegmentsToJsonTail(
  cursor: JsonTailCursor,
  newSegments: readonly Record<string, unknown>[],
): Promise<TailAppendOutcome> {
  if (newSegments.length === 0) {
    return { ok: true, cursor, bytesWritten: 0 };
  }
  return enqueueFileWrite(cursor.filePath, async () => {
    const serialized = newSegments.map((segment) => JSON.stringify(segment)).join(',');
    const payload = Buffer.from(
      `${cursor.hasItems ? ',' : ''}${serialized}${TAIL_SENTINEL}`,
      'utf8',
    );

    let handle: FileHandle | null = null;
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
        await handle.close();
      }
    }
  });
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
  return enqueueFileWrite(filePath, async () => {
    let handle: FileHandle | null = null;
    try {
      handle = await open(filePath, 'r+');
      const stats = await handle.stat();
      if (stats.size < 12) return { ok: false, reason: 'file_too_small' };
      const probeLen = Math.min(stats.size, 64);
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
      let isEmptyArray = beforeClose.endsWith('[');
      if (!beforeClose && turnsCloseOffset > 0) {
        const preLen = Math.min(64, turnsCloseOffset);
        const pre = Buffer.alloc(preLen);
        const preRes = await handle.read(pre, 0, preLen, turnsCloseOffset - preLen);
        isEmptyArray = pre.toString('utf8', 0, preRes.bytesRead).trimEnd().endsWith('[');
      }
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
        await handle.close();
      }
    }
  });
}

/**
 * Replace ONLY the final turn (or a suffix of turns starting at `turnStartOffset`)
 * in `chat-data.json` without rewriting earlier turns.
 */
export async function replaceLastTurnAtJsonTail(
  filePath: string,
  conversationId: string,
  lastTurnStartOffset: number,
  turnObj: Record<string, unknown>,
  extraTrailingTurns: ReadonlyArray<Record<string, unknown>> = [],
): Promise<{ ok: true; cursor: JsonTailCursor | null; lastTurnStartOffset: number } | { ok: false; reason: string }> {
  const allTurns = [turnObj, ...extraTrailingTurns];
  const finalTurn = allTurns[allTurns.length - 1]!;
  const finalTurnId = typeof finalTurn.id === 'string' ? finalTurn.id : '';
  if (!finalTurnId || lastTurnStartOffset < 10) return { ok: false, reason: 'invalid_offset' };
  return enqueueFileWrite(filePath, async () => {
    let handle: FileHandle | null = null;
    try {
      handle = await open(filePath, 'r+');
      const stats = await handle.stat();
      if (stats.size <= lastTurnStartOffset) return { ok: false, reason: 'offset_past_eof' };
      const check = Buffer.alloc(1);
      const { bytesRead } = await handle.read(check, 0, 1, lastTurnStartOffset);
      if (bytesRead !== 1 || check[0] !== 0x7b) {
        return { ok: false, reason: 'turn_start_brace_mismatch' };
      }

      const prefixParts: string[] = [];
      for (let i = 0; i < allTurns.length - 1; i += 1) {
        prefixParts.push(JSON.stringify(allTurns[i]));
      }
      const prefixStr = prefixParts.length > 0 ? `${prefixParts.join(',')},` : '';
      const actualFinalStartOffset = lastTurnStartOffset + Buffer.byteLength(prefixStr, 'utf8');
      const tailSerialized = serializeCanonicalTurnForTail(finalTurn);
      const payload = Buffer.from(`${prefixStr}${tailSerialized.json}${TURNS_CLOSE_SENTINEL}`, 'utf8');
      await handle.write(payload, 0, payload.length, lastTurnStartOffset);
      const newSize = lastTurnStartOffset + payload.length;
      await handle.truncate(newSize);
      if (tailSerialized.hasSegmentsTail) {
        return {
          ok: true,
          lastTurnStartOffset: actualFinalStartOffset,
          cursor: {
            filePath,
            conversationId,
            turnId: finalTurnId,
            arrayCloseOffset: newSize - TAIL_SENTINEL_BYTES.length,
            lastTurnStartOffset: actualFinalStartOffset,
            hasItems: tailSerialized.segmentCount > 0,
            segmentCount: tailSerialized.segmentCount,
          },
        };
      }
      return { ok: true, lastTurnStartOffset: actualFinalStartOffset, cursor: null };
    } catch (error) {
      return {
        ok: false,
        reason: error instanceof Error ? error.message : String(error),
      };
    } finally {
      if (handle) {
        await handle.close();
      }
    }
  });
}

export function hydrateTurnTextFromSegments(record: Record<string, unknown>): void {
  const turns = record.turns;
  if (!Array.isArray(turns)) return;
  for (const rawTurn of turns) {
    if (!rawTurn || typeof rawTurn !== 'object') continue;
    const turn = rawTurn as Record<string, unknown>;
    if (turn.role !== 'assistant') continue;
    if (typeof turn.content !== 'string') turn.content = '';
    if (typeof turn.reasoning !== 'string') turn.reasoning = '';
    if (!Array.isArray(turn.segments) || turn.segments.length === 0) continue;
    const segments = turn.segments as Array<{ type?: unknown; text?: unknown }>;
    let text = '';
    let reasoning = '';
    for (const seg of segments) {
      if (!seg) continue;
      if (seg.type === 'text' && typeof seg.text === 'string') text += seg.text;
      else if (seg.type === 'reasoning' && typeof seg.text === 'string') reasoning += seg.text;
    }
    if (text.length > 0 && (turn.content as string).length < text.length) {
      turn.content = text;
    }
    if (reasoning.length > 0 && (turn.reasoning as string).length < reasoning.length) {
      turn.reasoning = reasoning;
    }
  }
}
