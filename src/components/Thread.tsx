import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, ChevronUp } from './icons';
import type { Turn, TurnHarnessEvent, TurnSegment } from '../types';
import { useChatController } from '../hooks/useChatController';
import { flushUiStateBeacon, storage } from '../lib/storage';
import { isGhostTurn, nextSegmentId } from '../lib/turns';
import { useStore } from '../store/useStore';
import { AddonWidgetHost } from './AddonWidgetHost';
import { VisualFullscreen, type VisualSpec } from './VisualCard';
import { CompactionCard } from './thread/CompactionCard';
import { MessageRow } from './thread/MessageRow';
import {
  WorkspacePeerNotifPanel,
  useWorkspacePeersForActiveChat,
} from './thread/Notifications';
import { PendingSteerBubble } from './thread/StreamPrimitives';
import {
  WINDOW_CHUNK,
  WINDOW_INITIAL,
  type ThreadNavigation,
  type ThreadProps,
} from './thread/types';
import {
  resolveThreadScroller,
  threadStreamSignature,
  useStickToBottom,
} from './thread/useStickToBottom';

export { WorkspacePeerNotifPanel, threadStreamSignature, useStickToBottom };
export type { ThreadNavigation };

interface RenderedTurnEntry {
  turn: Turn;
  fullIndex: number;
}

export const Thread = memo(function Thread({
  turns,
  streaming,
  bottomPad = 144,
  onRegenerate,
  onEditTurn,
  onRegenerateFrom,
  onBranchTurn,
  onDeleteTurn,
  onNavigationReady,
}: ThreadProps) {
  const { continueChat, cancelAutoContinue, resumeCrashedRun } = useChatController();

  const [fullscreenVisual, setFullscreenVisual] = useState<VisualSpec | null>(null);

  const activeId = useStore((state) => state.activeId);
  const compactingLive = useStore((state) =>
    Boolean(state.activeId && state.compactingId === state.activeId),
  );
  const crashedRun = useStore((state) => (activeId ? state.crashedRuns[activeId] : undefined));
  const autoContinuePending = useStore((state) =>
    activeId ? state.autoContinuePending[activeId] : undefined,
  );
  const handleCancelAutoContinue = useCallback(() => {
    if (activeId) cancelAutoContinue(activeId);
  }, [activeId, cancelAutoContinue]);
  const pendingSteers = useStore((state) =>
    activeId ? state.pendingSteers[activeId] : undefined,
  );

  const [windowSize, setWindowSize] = useState(WINDOW_INITIAL);

  const clearOutput = useCallback((turnId: string) => {
    const state = useStore.getState();
    const conversation = state.activeConversation();
    if (!conversation) return;
    const turn = conversation.turns.find((entry) => entry.id === turnId);
    if (!turn) return;
    const keptReasoning = (turn.segments ?? []).filter((segment) => segment.type === 'reasoning');
    if (turn.reasoning || keptReasoning.length) {
      state.updateTurn(
        conversation.id,
        turnId,
        {
          content: '',
          segments: keptReasoning,
          error: undefined,
        },
        { syncNow: true },
      );
    } else {
      state.deleteTurn(conversation.id, turnId);
    }
  }, []);

  const editAssistantSegments = useCallback(
    (turnId: string, content: string, segments?: TurnSegment[]) => {
      const state = useStore.getState();
      const conversation = state.activeConversation();
      if (!conversation) return;
      state.updateTurn(
        conversation.id,
        turnId,
        {
          content,
          segments:
            segments && segments.length
              ? segments
              : [{ id: nextSegmentId('text'), type: 'text', text: content }],
          error: undefined,
        },
        { syncNow: true },
      );
    },
    [],
  );

  const clearReasoning = useCallback((turnId: string) => {
    const state = useStore.getState();
    const conversation = state.activeConversation();
    if (!conversation) return;
    const turn = conversation.turns.find((entry) => entry.id === turnId);
    if (!turn) return;
    const kept = (turn.segments ?? []).filter((segment) => segment.type !== 'reasoning');
    if (!turn.content && !kept.length) {
      state.deleteTurn(conversation.id, turnId);
    } else {
      state.updateTurn(
        conversation.id,
        turnId,
        {
          reasoning: '',
          segments: kept,
        },
        { syncNow: true },
      );
    }
  }, []);

  const deleteToolCall = useCallback((turnId: string, segmentId: string, toolCallId?: string) => {
    const state = useStore.getState();
    const conversation = state.activeConversation();
    if (!conversation) return;
    void state.deleteToolCall(conversation.id, turnId, segmentId, toolCallId);
  }, []);

  const deferredTurns = turns;
  const hiddenCount = Math.max(0, deferredTurns.length - windowSize);
  const visibleTurns = hiddenCount > 0 ? deferredTurns.slice(hiddenCount) : deferredTurns;

  const showPendingCompactionCard =
    compactingLive &&
    !visibleTurns.some((turn) => turn.kind === 'compaction' && !turn.compactionMeta);
  const lastVisibleTurn = visibleTurns[visibleTurns.length - 1];
  const harnessEventSignatureCount = visibleTurns.reduce(
    (sum, turn) =>
      sum +
      (turn.kind === 'harness-event' ? 1 : 0) +
      (turn.harnessEvents?.length ?? 0),
    0,
  );
  const streamSignature = `${visibleTurns.length}:${harnessEventSignatureCount}:${lastVisibleTurn ? threadStreamSignature([lastVisibleTurn]) : ''}${showPendingCompactionCard ? '|cp-live' : ''}`;
  const {
    endRef,
    navigateTo,
    jumpToTurnStart,
    jumpToTurnEnd,
    reanchorToEdge,
    teleportTo,
    pinnedRef,
  } = useStickToBottom(streamSignature);

  const previousFirstTurn = useCallback(() => {
    setWindowSize((size) => Math.max(size, deferredTurns.length));
    jumpToTurnStart();
  }, [deferredTurns.length, jumpToTurnStart]);

  const pendingTurnRef = useRef<number | null>(null);
  const goToTurn = useCallback(
    (turnNumber: number) => {
      const scroller = resolveThreadScroller(endRef.current);
      const row = scroller?.querySelector<HTMLElement>(`[data-turn="${turnNumber}"]`) ?? null;
      if (row && scroller) {
        navigateTo(
          () => row.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop,
        );
        return;
      }
      if (hiddenCount > 0) {
        pendingTurnRef.current = turnNumber;
        setWindowSize(deferredTurns.length);
      }
    },
    [deferredTurns.length, hiddenCount, navigateTo, endRef],
  );
  useEffect(() => {
    const pending = pendingTurnRef.current;
    if (pending === null) return;
    pendingTurnRef.current = null;
    const scroller = resolveThreadScroller(endRef.current);
    if (!scroller) return;
    const row = scroller.querySelector<HTMLElement>(`[data-turn="${pending}"]`);
    if (!row) return;
    navigateTo(
      () => row.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop,
    );
  }, [windowSize, navigateTo, endRef]);

  useEffect(() => {
    onNavigationReady?.({ toFirstTurn: previousFirstTurn, toLatest: jumpToTurnEnd, toTurn: goToTurn });
    return () => onNavigationReady?.(null);
  }, [goToTurn, onNavigationReady, previousFirstTurn, jumpToTurnEnd]);

  const anchorRef = useRef<{ turnId: string; offset: number } | null>(null);
  const anchorPhaseRef = useRef<'idle' | 'wait-reset' | 'active' | 'settling'>('idle');
  const lastAnchorIdRef = useRef<string | null>(null);
  const settleRafRef = useRef(0);
  const settleStableRef = useRef(0);
  const settleDeadlineRef = useRef(0);
  const SETTLE_MAX_MS = 1_500;

  const stopSettling = useCallback(() => {
    if (settleRafRef.current) cancelAnimationFrame(settleRafRef.current);
    settleRafRef.current = 0;
    if (anchorPhaseRef.current === 'settling') anchorPhaseRef.current = 'idle';
  }, []);

  const startSettling = useCallback(() => {
    if (settleRafRef.current) cancelAnimationFrame(settleRafRef.current);
    const tick = () => {
      const anchor = anchorRef.current;
      const scroller = resolveThreadScroller(endRef.current);
      if (
        anchorPhaseRef.current !== 'settling' ||
        !anchor ||
        !scroller ||
        Date.now() > settleDeadlineRef.current
      ) {
        settleRafRef.current = 0;
        if (anchorPhaseRef.current === 'settling') anchorPhaseRef.current = 'idle';
        return;
      }
      const row = scroller.querySelector<HTMLElement>(
        `[data-turnid="${CSS.escape(anchor.turnId)}"]`,
      );
      if (!row) {
        settleRafRef.current = 0;
        anchorPhaseRef.current = 'idle';
        return;
      }
      const drift =
        row.getBoundingClientRect().top - scroller.getBoundingClientRect().top - anchor.offset;
      if (Math.abs(drift) > 2) {
        scroller.scrollTop += drift;
        settleStableRef.current = 0;
      } else if ((settleStableRef.current += 1) >= 4) {
        settleRafRef.current = 0;
        anchorPhaseRef.current = 'idle';
        return;
      }
      settleRafRef.current = requestAnimationFrame(tick);
    };
    settleRafRef.current = requestAnimationFrame(tick);
  }, [endRef]);

  useEffect(() => {
    const onGesture = (event: Event) => {
      if (
        event instanceof KeyboardEvent &&
        !['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)
      ) {
        return;
      }
      stopSettling();
    };
    window.addEventListener('wheel', onGesture, { capture: true, passive: true });
    window.addEventListener('touchstart', onGesture, { capture: true, passive: true });
    window.addEventListener('keydown', onGesture, { capture: true });
    return () => {
      window.removeEventListener('wheel', onGesture, { capture: true });
      window.removeEventListener('touchstart', onGesture, { capture: true });
      window.removeEventListener('keydown', onGesture, { capture: true });
    };
  }, [stopSettling]);
  useEffect(() => () => stopSettling(), [stopSettling]);

  useEffect(() => {
    if (lastAnchorIdRef.current === activeId) return;
    lastAnchorIdRef.current = activeId;
    stopSettling();
    const anchor = activeId ? storage.loadViewAnchor(activeId) : null;
    anchorRef.current = anchor ? { turnId: anchor.turnId, offset: anchor.offset } : null;
    anchorPhaseRef.current = !anchorRef.current
      ? 'idle'
      : windowSize === WINDOW_INITIAL
        ? 'active'
        : 'wait-reset';
  }, [activeId]); // eslint-disable-line react-hooks/exhaustive-deps

  const windowContextRef = useRef({ id: activeId, len: deferredTurns.length });
  useEffect(() => {
    const prev = windowContextRef.current;
    windowContextRef.current = { id: activeId, len: deferredTurns.length };
    if (prev.id !== activeId) {
      setWindowSize(WINDOW_INITIAL);
      return;
    }
    const delta = deferredTurns.length - prev.len;
    if (delta > 0 && !pinnedRef.current) setWindowSize((size) => size + delta);
  }, [activeId, deferredTurns.length, pinnedRef]);

  const pendingExpandRef = useRef<{ height: number; top: number } | null>(null);
  const loadEarlier = useCallback(() => {
    const scroller = resolveThreadScroller(endRef.current);
    if (scroller) {
      pendingExpandRef.current = { height: scroller.scrollHeight, top: scroller.scrollTop };
    }
    setWindowSize((size) => size + WINDOW_CHUNK);
  }, [endRef]);
  useEffect(() => {
    const pending = pendingExpandRef.current;
    if (!pending) return;
    pendingExpandRef.current = null;
    const scroller = resolveThreadScroller(endRef.current);
    if (scroller) scroller.scrollTop = pending.top + (scroller.scrollHeight - pending.height);
  });

  useEffect(() => {
    const conversationId = activeId;
    if (!conversationId) return;
    const saveNow = () => {
      if (anchorPhaseRef.current !== 'idle' && anchorRef.current) {
        storage.saveViewAnchor(conversationId, { ...anchorRef.current, savedAt: Date.now() });
        flushUiStateBeacon();
        return;
      }
      const scroller = resolveThreadScroller(endRef.current);
      if (!scroller) return;
      const scrollerTop = scroller.getBoundingClientRect().top;
      let turnId = '';
      let offset = 0;
      for (const row of scroller.querySelectorAll<HTMLElement>('[data-turnid]')) {
        const rect = row.getBoundingClientRect();
        if (rect.bottom > scrollerTop + 1) {
          turnId = row.dataset.turnid ?? '';
          offset = rect.top - scrollerTop;
          break;
        }
      }
      if (!turnId) return;
      storage.saveViewAnchor(conversationId, { turnId, offset, savedAt: Date.now() });
      flushUiStateBeacon();
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') saveNow();
    };
    window.addEventListener('pagehide', saveNow);
    document.addEventListener('visibilitychange', onVisibility);
    const unsubscribe = useStore.subscribe((state, previous) => {
      if (state.activeId !== previous.activeId) saveNow();
    });
    return () => {
      unsubscribe();
      window.removeEventListener('pagehide', saveNow);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [activeId, endRef]);

  useEffect(() => {
    if (anchorPhaseRef.current === 'idle' || anchorPhaseRef.current === 'settling') return;
    if (anchorPhaseRef.current === 'wait-reset') {
      if (windowSize !== WINDOW_INITIAL) return;
      anchorPhaseRef.current = 'active';
    }
    const anchor = anchorRef.current;
    if (!anchor) {
      anchorPhaseRef.current = 'idle';
      return;
    }
    if (deferredTurns.length === 0) return;
    const inCurrentWindow = visibleTurns.some((turn) => turn.id === anchor.turnId);
    if (!inCurrentWindow) {
      anchorRef.current = null;
      anchorPhaseRef.current = 'idle';
      return;
    }
    const scroller = resolveThreadScroller(endRef.current);
    if (!scroller) return;
    const row = scroller.querySelector<HTMLElement>(
      `[data-turnid="${CSS.escape(anchor.turnId)}"]`,
    );
    if (!row) {
      anchorRef.current = null;
      anchorPhaseRef.current = 'idle';
      return;
    }
    anchorPhaseRef.current = 'settling';
    settleStableRef.current = 0;
    settleDeadlineRef.current = Date.now() + SETTLE_MAX_MS;
    const delta =
      row.getBoundingClientRect().top - scroller.getBoundingClientRect().top - anchor.offset;
    teleportTo(scroller.scrollTop + delta);
    startSettling();
  }, [deferredTurns.length, visibleTurns, windowSize, endRef, teleportTo, startSettling]);

  const turnNumbers = useMemo(() => {
    const numbers: number[] = [];
    let counter = 0;
    for (const turn of deferredTurns) {
      if (turn.kind !== undefined) {
        numbers.push(0);
        continue;
      }
      if (turn.role === 'user') counter += 1;
      numbers.push(counter);
    }
    return numbers;
  }, [deferredTurns]);

  const prevStreamingRef = useRef(streaming);
  useEffect(() => {
    if (prevStreamingRef.current && !streaming) {
      if (pinnedRef.current) reanchorToEdge();
    }
    prevStreamingRef.current = streaming;
  });

  const hasWorkspacePeers = useWorkspacePeersForActiveChat().length > 0;

  let lastRenderedIndex = deferredTurns.length - 1;
  while (lastRenderedIndex >= 0 && deferredTurns[lastRenderedIndex].kind === 'harness-event') {
    lastRenderedIndex -= 1;
  }

  let effectiveLastIndex = deferredTurns.length - 1;
  while (
    effectiveLastIndex >= 0 &&
    (isGhostTurn(deferredTurns[effectiveLastIndex]) ||
      deferredTurns[effectiveLastIndex].kind === 'compaction' ||
      deferredTurns[effectiveLastIndex].kind === 'restore' ||
      deferredTurns[effectiveLastIndex].kind === 'harness-event' ||
      deferredTurns[effectiveLastIndex].kind === 'goal-loop')
  ) {
    effectiveLastIndex -= 1;
  }

  // Fold ALL `kind: 'harness-event'` turns into their corresponding assistant turn's RunPill
  // so no harness/configuration notification ever renders as a standalone row in the thread.
  const { renderedTurns, foldedEventsByTurnId, peerHostTurnId } = useMemo(() => {
    const ownedIds = new Set<string>();
    for (const turn of visibleTurns) {
      if (turn.role === 'assistant' && turn.kind === undefined) {
        for (const ev of turn.harnessEvents ?? []) ownedIds.add(ev.id);
        for (const seg of turn.segments ?? []) {
          if (seg.type === 'harness_event') ownedIds.add(seg.id);
        }
      }
    }

    const folded = new Map<string, TurnHarnessEvent[]>();
    const appendFolded = (targetTurnId: string, item: TurnHarnessEvent) => {
      let bucket = folded.get(targetTurnId);
      if (!bucket) {
        bucket = [];
        folded.set(targetTurnId, bucket);
      }
      if (!bucket.some((existing) => existing.id === item.id)) {
        bucket.push(item);
      }
    };

    const entries: RenderedTurnEntry[] = [];
    let lastAssistantId: string | null = null;
    const pendingBeforeFirstAssistant: TurnHarnessEvent[] = [];

    visibleTurns.forEach((turn, index) => {
      const fullIndex = hiddenCount + index;
      if (turn.kind === 'harness-event') {
        if (ownedIds.has(turn.id)) return;
        const item: TurnHarnessEvent = {
          id: turn.id,
          addonId: turn.eventAddon ?? 'addon',
          level: turn.eventLevel ?? 'info',
          text: turn.content.replace(/^\[[^\]]+\] \[[^\]]+\] /, ''),
          at: turn.createdAt,
          ...(turn.configMeta ? { configMeta: turn.configMeta } : {}),
        };
        if (lastAssistantId) {
          appendFolded(lastAssistantId, item);
        } else {
          pendingBeforeFirstAssistant.push(item);
        }
        return;
      }

      if (turn.role === 'assistant' && turn.kind === undefined) {
        lastAssistantId = turn.id;
        if (pendingBeforeFirstAssistant.length > 0) {
          for (const pending of pendingBeforeFirstAssistant) {
            appendFolded(turn.id, pending);
          }
          pendingBeforeFirstAssistant.length = 0;
        }
      }

      entries.push({ turn, fullIndex });
    });

    const effectiveTurn =
      effectiveLastIndex >= hiddenCount ? deferredTurns[effectiveLastIndex] : undefined;
    const resolvedPeerHostId =
      effectiveTurn && effectiveTurn.role === 'assistant' && effectiveTurn.kind === undefined
        ? effectiveTurn.id
        : lastAssistantId;

    return {
      renderedTurns: entries,
      foldedEventsByTurnId: folded,
      peerHostTurnId: resolvedPeerHostId,
    };
  }, [visibleTurns, hiddenCount, effectiveLastIndex, deferredTurns]);

  return (
    <div className="thread wp-focus-zone" style={{ position: 'relative', paddingBottom: bottomPad }}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 22 }}>
        {crashedRun ? (
          <div
            className="card"
            style={{
              display: 'flex',
              alignItems: 'flex-start',
              gap: 12,
              padding: 12,
              borderColor: 'rgb(var(--c-warn) / 0.42)',
              background: 'color-mix(in srgb, rgb(var(--c-warn)) 11%, rgb(var(--c-field)))',
            }}
          >
            <AlertTriangle
              className="ic"
              style={{ marginTop: 2, color: 'rgb(var(--c-warn))' }}
              aria-hidden="true"
            />
            <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div style={{ fontWeight: 500, color: 'rgb(var(--c-ink))' }}>
                This run was interrupted — the proxy died before it finished.
              </div>
              <div className="md-body md-compact" style={{ color: 'var(--muted)' }}>
                Everything the run produced is still in this thread. Resuming re-sends the history
                and replays the {crashedRun.callCount} already-executed tool{' '}
                {crashedRun.callCount === 1 ? 'call' : 'calls'} from the journal without executing
                them again — no double edits, no duplicate deletes.
              </div>
            </div>
            <div style={{ display: 'flex', flexShrink: 0, alignItems: 'center', gap: 8 }}>
              <button
                type="button"
                className="btn primary xs"
                onClick={() => {
                  if (activeId) resumeCrashedRun(activeId, crashedRun.runId);
                }}
              >
                Resume run
              </button>
              <button
                type="button"
                className="btn ghost xs"
                onClick={() => {
                  if (activeId) {
                    useStore.getState().setCrashedRun(activeId, null);
                    storage.clearJobRun(activeId);
                  }
                }}
              >
                Dismiss
              </button>
            </div>
          </div>
        ) : null}
        {hiddenCount > 0 ? (
          <div style={{ display: 'flex', justifyContent: 'center' }}>
            <button type="button" onClick={loadEarlier} className="btn sm">
              <ChevronUp className="ic" aria-hidden="true" />
              Load {Math.min(WINDOW_CHUNK, hiddenCount)} earlier message
              {Math.min(WINDOW_CHUNK, hiddenCount) === 1 ? '' : 's'}
              <span style={{ color: 'var(--faint)' }}>· {hiddenCount} hidden</span>
            </button>
          </div>
        ) : null}
        {renderedTurns.map(({ turn, fullIndex }) => (
            <div
              key={turn.id}
              className="cv-auto"
              data-turnid={turn.id}
              data-turn={
                turn.role === 'user' && turn.kind === undefined
                  ? turnNumbers[fullIndex]
                  : undefined
              }
            >
              <MessageRow
                turn={turn}
                isLast={fullIndex === lastRenderedIndex}
                isEffectivelyLast={fullIndex === effectiveLastIndex}
                streaming={streaming}
                turnNumber={
                  turn.role === 'user' && turn.kind === undefined
                    ? turnNumbers[fullIndex]
                    : undefined
                }
                onRegenerate={onRegenerate}
                onEditTurn={onEditTurn}
                onRegenerateFrom={onRegenerateFrom}
                onBranchTurn={onBranchTurn}
                onDeleteTurn={onDeleteTurn}
                onClearOutput={clearOutput}
                onClearReasoning={clearReasoning}
                onDeleteToolCall={deleteToolCall}
                onEditAssistantSegments={editAssistantSegments}
                onContinue={continueChat}
                autoContinuePending={fullIndex === effectiveLastIndex ? autoContinuePending : undefined}
                onCancelAutoContinue={handleCancelAutoContinue}
                onFullscreenVisual={setFullscreenVisual}
                foldedHarnessEvents={foldedEventsByTurnId.get(turn.id)}
                showWorkspacePeers={hasWorkspacePeers && turn.id === peerHostTurnId}
              />
            </div>
        ))}
        {showPendingCompactionCard ? (
          <div className="w-full" data-turnid="__compacting_live__">
            <CompactionCard
              turn={{
                id: '__compacting_live__',
                role: 'assistant',
                kind: 'compaction',
                content: '',
                createdAt: 0,
              }}
              live
            />
          </div>
        ) : null}
        {pendingSteers && pendingSteers.length > 0 ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            {pendingSteers.map((entry) => (
              <PendingSteerBubble key={entry.id} text={entry.text} parts={entry.parts} />
            ))}
          </div>
        ) : null}
        <div ref={endRef} />
      </div>
      <AddonWidgetHost site="thread-sidebar" streaming={streaming} />
      {fullscreenVisual ? (
        <VisualFullscreen
          visual={fullscreenVisual}
          onClose={() => setFullscreenVisual(null)}
        />
      ) : null}
    </div>
  );
});
