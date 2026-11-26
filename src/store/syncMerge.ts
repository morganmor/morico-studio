import type { Conversation } from '../types';

/**
 * Checks whether the server snapshot contains newer live-streamed turn progress
 * than the local copy (even when `turnMirror` flushed without bumping `updatedAt`).
 */
export function serverTurnHasRicherProgress(local: Conversation, fetched: Conversation): boolean {
  if (fetched.turns.length > local.turns.length) return true;
  const localLast = local.turns[local.turns.length - 1];
  const fetchedLast = fetched.turns[fetched.turns.length - 1];
  if (!fetchedLast) return false;
  if (!localLast || localLast.id !== fetchedLast.id) return false;
  const localSegs = localLast.segments?.length ?? 0;
  const fetchedSegs = fetchedLast.segments?.length ?? 0;
  if (fetchedSegs > localSegs) return true;
  const localCompletedTools =
    localLast.segments?.filter((s) => s.type === 'tool' && s.summary !== undefined).length ?? 0;
  const fetchedCompletedTools =
    fetchedLast.segments?.filter((s) => s.type === 'tool' && s.summary !== undefined).length ?? 0;
  if (fetchedCompletedTools > localCompletedTools) return true;
  if ((fetchedLast.content?.length ?? 0) > (localLast.content?.length ?? 0)) return true;
  if ((fetchedLast.reasoning?.length ?? 0) > (localLast.reasoning?.length ?? 0)) return true;
  if (!localLast.finishReason && Boolean(fetchedLast.finishReason)) return true;
  if (!localLast.error && Boolean(fetchedLast.error)) return true;
  if (!localLast.usage && Boolean(fetchedLast.usage)) return true;
  return false;
}

export function keepLocalFullBody(
  local: Conversation,
  fetched: Conversation,
  preferServerLive = false,
): boolean {
  if (preferServerLive && serverTurnHasRicherProgress(local, fetched)) return false;
  if (local.updatedAt > fetched.updatedAt) return true;
  if (local.updatedAt < fetched.updatedAt) return false;
  const localRev = local.rev ?? null;
  const fetchedRev = fetched.rev ?? null;
  if (localRev !== null && fetchedRev !== null && localRev !== fetchedRev) return localRev > fetchedRev;
  if (local.turns.length !== fetched.turns.length) return local.turns.length > fetched.turns.length;
  return JSON.stringify(local) === JSON.stringify(fetched);
}
