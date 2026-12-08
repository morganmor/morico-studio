import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  AlertTriangle,
  Archive,
  Bell,
  BookOpen,
  Braces,
  Check,
  ChevronDown,
  Cpu,
  ChevronUp,
  CircleAlert,
  Clock3,
  Copy,
  CornerDownLeft,
  FileText,
  GitBranch,
  Info,
  Loader2,
  Lock,
  Paperclip,
  Pencil,
  PenLine,
  PlugZap,
  RotateCcw,
  Search,
  SquareTerminal,
  Target,
  Trash2,
  User,
  Waypoints,
  X,
  Square,
  Hand,
  ImageIcon,
  Images,
  ShieldAlert,
} from './icons';

import type { Turn, TurnInjection, TurnSegment } from '../types';
import type { AgentPermissionRequest } from '../types';
import { attachmentRefUrl, openBrowserPanelOnce, renderableRefUrl } from '../lib/api';
import { PermissionRejectPanel } from './PermissionRejectPanel';
import { useChatController } from '../hooks/useChatController';
import { useStore } from '../store/useStore';
import { brandCatSvgUrl, brandLoadingSvgUrl, brandReasoningLoopSvg } from '../lib/brandAssets';
import { diffStat, diffStatLabel } from '../lib/diffStat';
import { formatToolArgsForDisplay, formatToolDisplayName } from '../lib/toolDisplay';
import { getToolSegmentMeta, resolveToolDisplayTarget } from '../lib/toolSegmentMeta';
import { formatByteSize } from '../lib/uiHelpers';
import { isGhostTurn, nextSegmentId, reasoningDisclosureOpen } from '../lib/turns';
import {
  buildCompactionSystemInjection,
  COMPACTION_INJECTION_ID,
} from '../../shared/compactionChain';
import {
  getCompactionCheckpoints,
  isCompactionCheckpointInjected,
  unemittedTurnSteers,
} from '../lib/compaction';
import { flushUiStateBeacon, storage } from '../lib/storage';


const ACTIVITY_WORDS = ['Doing Work', 'Stand Still', 'Be Calm', 'Stay Focused', 'On Track', 'In Motion'] as const;
import { MESSAGE_CATALOG } from '../lib/messageCatalog';
import { Markdown } from './Markdown';
import { Modal, Tip, cx } from './ui';
import { SplitDiff } from './SplitDiff';
import { AddonWidgetHost } from './AddonWidgetHost';
import { VisualCard, VisualFullscreen, type VisualSpec } from './VisualCard';


function Md(props: { content: string; breakLines?: boolean; className?: string }) {
  return <Markdown {...props} />;
}


function PendingSteerBubble({ text, parts }: { text: string; parts?: import('../types').TurnSteerPart[] }) {
  const images = (parts ?? []).filter((part) => part.type === 'image_url');
  return (
    <div className="msg u" style={{ marginLeft: 'auto', maxWidth: '80%', gap: 4 }}>
      <div className="meta" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        <Loader2 className="ic spin" style={{ color: 'rgb(var(--c-accent))' }} aria-hidden="true" />
        <span>You · steering (queued — delivered between tool rounds)</span>
      </div>
      {images.length > 0 ? (
        <div className="ufiles">
          {images.map((image, index) => (
            <img
              key={index}
              src={image.type === 'image_url' ? renderableRefUrl(image.image_url.url) : ''}
              alt="Steered image"
              style={{ maxHeight: 160, maxWidth: '100%', borderRadius: 'var(--r-lg)', border: '1px solid var(--line)', objectFit: 'contain' }}
            />
          ))}
        </div>
      ) : null}
      {text.trim() ? (
        <div className="ub" style={{ width: '100%', borderRadius: 'var(--r-lg) var(--r-lg) 4px var(--r-lg)', borderColor: 'rgb(var(--c-accent) / 0.3)', background: 'color-mix(in srgb, var(--c-accent-soft) 60%, transparent)', opacity: 0.9 }}>
          <Md content={text} breakLines />
        </div>
      ) : null}
    </div>
  );
}


const FINISH_NOTES: Record<string, string> = {
  context_budget: MESSAGE_CATALOG['finish.contextBudget'].text,
  stalled: MESSAGE_CATALOG['finish.stalled'].text,
  tool_errors: MESSAGE_CATALOG['finish.toolErrors'].text,
  length: MESSAGE_CATALOG['finish.length'].text,
  max_tokens: MESSAGE_CATALOG['finish.length'].text,
  MAX_TOKENS: MESSAGE_CATALOG['finish.length'].text,
  user_stop: MESSAGE_CATALOG['finish.userStop'].text,
};

interface ThreadProps {
  turns: Turn[];
  streaming: boolean;
  
  bottomPad?: number;
  onRegenerate: () => void;
  
  onEditTurn: (turnId: string, content: string) => void;
  
  onRegenerateFrom: (turnId: string) => void;
  
  onBranchTurn: (turnId: string) => void;
  
  onDeleteTurn: (turnId: string) => void;
  
  onNavigationReady?: (navigation: ThreadNavigation | null) => void;
}


export interface ThreadNavigation {
  
  toFirstTurn: () => void;
  
  toLatest: () => void;
  
  toTurn: (turnNumber: number) => void;
}


export function useStickToBottom(dependency: unknown) {
  const endRef = useRef<HTMLDivElement>(null);
  
  const pinnedRef = useRef(true);
  const scrollerRef = useRef<Element | null>(null);
  const lastTopRef = useRef(0);
  
  const navPauseRef = useRef(false);

  
  const resolveScroller = useCallback((): Element | null => {
    let scroller = scrollerRef.current;
    if (!scroller || !scroller.isConnected) {
      scroller = endRef.current?.closest('.chat-scroll') ?? null;
      scrollerRef.current = scroller instanceof Element ? scroller : null;
    }
    return scrollerRef.current;
  }, []);

  
  const glideRafRef = useRef(0);
  const glideSettleRef = useRef(0);
  
  const navRafRef = useRef(0);
  
  const stopLoops = useCallback(() => {
    if (glideRafRef.current) {
      cancelAnimationFrame(glideRafRef.current);
      glideRafRef.current = 0;
    }
    if (navRafRef.current) {
      cancelAnimationFrame(navRafRef.current);
      navRafRef.current = 0;
    }
    navPauseRef.current = false;
  }, []);
  const SNAP = 48;
  const EASE = 0.22;
  const MIN_STEP = 12;
  const MAX_STEP = 240;

  const ensureGlide = useCallback(() => {
    if (glideRafRef.current) return;
    glideSettleRef.current = 0;
    const step = () => {
      if (!pinnedRef.current) {
        glideRafRef.current = 0;
        return;
      }
      const element = resolveScroller();
      if (!element) {
        glideRafRef.current = 0;
        return;
      }
      const target = Math.max(0, element.scrollHeight - element.clientHeight);
      const delta = target - element.scrollTop;
      if (Math.abs(delta) <= SNAP) {
        element.scrollTop = target;
        glideSettleRef.current += 1;
        if (glideSettleRef.current >= 2) {
          glideRafRef.current = 0;
          return;
        }
      } else {
        glideSettleRef.current = 0;
        const before = element.scrollTop;
        element.scrollTop += Math.sign(delta) * Math.min(Math.max(Math.abs(delta) * EASE, MIN_STEP), MAX_STEP);
        if (element.scrollTop === before) {
          glideRafRef.current = 0;
          return;
        }
      }
      glideRafRef.current = requestAnimationFrame(step);
    };
    glideRafRef.current = requestAnimationFrame(step);
  }, [resolveScroller]);

  useEffect(() => () => {
    if (glideRafRef.current) cancelAnimationFrame(glideRafRef.current);
    if (navRafRef.current) cancelAnimationFrame(navRafRef.current);
  }, []);

  useEffect(() => {
    let raf = 0;
    const onScroll = (event: Event) => {
      const element = resolveScroller();
      if (!element || event.target !== element) return;
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        const top = element.scrollTop;
        const goingUp = top < lastTopRef.current - 1;
        lastTopRef.current = top;
        if (pinnedRef.current && !goingUp) return;
        const distance = element.scrollHeight - top - element.clientHeight;
        if (distance <= 80 && !goingUp) {
          pinnedRef.current = true;
        } else if (goingUp) {
          pinnedRef.current = false;
        }
      });
    };

    document.addEventListener('scroll', onScroll, { capture: true, passive: true });
    return () => {
      document.removeEventListener('scroll', onScroll, { capture: true });
      if (raf) cancelAnimationFrame(raf);
    };
  }, [resolveScroller]);

  useEffect(() => {
    
    const onIntent = (event: Event) => {
      const element = resolveScroller();
      if (!element) return;
      const target = event.target instanceof Element ? event.target : null;
      if (!target || !element.contains(target)) return;
      let upward = false;
      if (event instanceof WheelEvent) upward = event.deltaY < 0;
      else if (event instanceof TouchEvent) upward = true;
      else if (
        event instanceof KeyboardEvent &&
        ['ArrowUp', 'PageUp', 'Home'].includes(event.key)
      ) {
        upward = true;
      }
      if (!upward) return;
      pinnedRef.current = false;
    };
    document.addEventListener('wheel', onIntent, { capture: true, passive: true });
    document.addEventListener('touchmove', onIntent, { capture: true, passive: true });
    document.addEventListener('keydown', onIntent, { capture: true });
    return () => {
      document.removeEventListener('wheel', onIntent, { capture: true });
      document.removeEventListener('touchmove', onIntent, { capture: true });
      document.removeEventListener('keydown', onIntent, { capture: true });
    };
  }, [resolveScroller]);

  
  useLayoutEffect(() => {
    if (!pinnedRef.current) return;
    const element = resolveScroller();
    if (!element) return;
    const target = element.scrollHeight - element.clientHeight;
    const delta = target - element.scrollTop;
    if (Math.abs(delta) <= SNAP) {
      element.scrollTop = target;
      return;
    }
    element.scrollTop += Math.sign(delta) * Math.min(Math.max(Math.abs(delta) * EASE, MIN_STEP), MAX_STEP);
    ensureGlide();
  }, [dependency, ensureGlide, resolveScroller]);

  
  const navigateTo = useCallback((top: number | (() => number)) => {
    const element = resolveScroller();
    if (!element) return;
    stopLoops();
    pinnedRef.current = false;
    navPauseRef.current = true;
    let settle = 0;
    const step = () => {
      const raw = typeof top === 'function' ? top() : top;
      const target = Math.min(Math.max(raw, 0), Math.max(0, element.scrollHeight - element.clientHeight));
      const delta = target - element.scrollTop;
      if (Math.abs(delta) <= SNAP) {
        element.scrollTop = target;
        settle += 1;
        if (settle >= 2) {
          navRafRef.current = 0;
          navPauseRef.current = false;
          return;
        }
      } else {
        settle = 0;
        const before = element.scrollTop;
        element.scrollTop += Math.sign(delta) * Math.min(Math.max(Math.abs(delta) * EASE, MIN_STEP), MAX_STEP);
        if (element.scrollTop === before) {
          navRafRef.current = 0;
          navPauseRef.current = false;
          return;
        }
      }
      navRafRef.current = requestAnimationFrame(step);
    };
    navRafRef.current = requestAnimationFrame(step);
  }, [resolveScroller, stopLoops]);

  
  const jumpToTurnStart = useCallback(() => {
    navigateTo(0);
  }, [navigateTo]);

  
  const jumpToTurnEnd = useCallback(() => {
    stopLoops();
    pinnedRef.current = true;
    ensureGlide();
  }, [ensureGlide, stopLoops]);

  
  const reanchorToEdge = useCallback(() => {
    const element = resolveScroller();
    if (element) element.scrollTop = element.scrollHeight;
    else endRef.current?.scrollIntoView({ block: 'end' });
  }, [resolveScroller]);

  
  const teleportTo = useCallback((top: number) => {
    const element = resolveScroller();
    if (!element) return;
    stopLoops();
    const target = Math.min(Math.max(top, 0), Math.max(0, element.scrollHeight - element.clientHeight));
    element.scrollTop = target;
    pinnedRef.current = false;
  }, [resolveScroller, stopLoops]);

  return { endRef, navigateTo, jumpToTurnStart, jumpToTurnEnd, reanchorToEdge, teleportTo, pinnedRef };
}


export function threadStreamSignature(turns: Turn[]): string {
  return turns
    .map((turn) =>
      [
        turn.content.length,
        turn.reasoning?.length ?? 0,
        turn.segments?.map((segment) => {
          if (segment.type === 'tool') {
            return `t${segment.toolName}${segment.summary === undefined ? '!' : String((segment.summary ?? '').length)}${segment.progress ? '~' : ''}${segment.toolImages?.length ?? 0}`;
          }
          if (segment.type === 'compaction') {
            return `c${segment.beforeTokens}>${segment.afterTokens}`;
          }
          return String(segment.text.length);
        }).join('+') ?? '',
      ].join(':'),
    )
    .join('|');
}

export const Thread = memo(function Thread({ turns, streaming, bottomPad = 144, onRegenerate, onEditTurn, onRegenerateFrom, onBranchTurn, onDeleteTurn, onNavigationReady }: ThreadProps) {
  const { continueChat, resumeCrashedRun } = useChatController();

  const [fullscreenVisual, setFullscreenVisual] = useState<VisualSpec | null>(null);

  const activeId = useStore((state) => state.activeId);
  const compactingLive = useStore((state) => Boolean(state.activeId && state.compactingId === state.activeId));
  const crashedRun = useStore((state) => (activeId ? state.crashedRuns[activeId] : undefined));
  const pendingSteers = useStore((state) => (activeId ? state.pendingSteers[activeId] : undefined));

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
    (turnId: string, content: string, segments?: import('../types').TurnSegment[]) => {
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

  const deferredTurns = turns;
  const hiddenCount = Math.max(0, deferredTurns.length - windowSize);
  const visibleTurns = hiddenCount > 0 ? deferredTurns.slice(hiddenCount) : deferredTurns;

  const showPendingCompactionCard =
    compactingLive &&
    !visibleTurns.some((turn) => turn.kind === 'compaction' && !turn.compactionMeta);
  const streamSignature = `${threadStreamSignature(visibleTurns)}${showPendingCompactionCard ? '|cp-live' : ''}`;
  const { endRef, navigateTo, jumpToTurnStart, jumpToTurnEnd, reanchorToEdge, teleportTo, pinnedRef } = useStickToBottom(streamSignature);

  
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
        navigateTo(() => row.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop);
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
    navigateTo(() => row.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop);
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
  }, [endRef, resolveThreadScroller]);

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
    if (scroller) pendingExpandRef.current = { height: scroller.scrollHeight, top: scroller.scrollTop };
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
      // Never auto-expand the 40-turn initial window for an older saved anchor.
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

  
  // Compaction cards now render exclusively mid-session as `kind: 'compaction'` turns.

  const prevStreamingRef = useRef(streaming);
  useEffect(() => {
    if (prevStreamingRef.current && !streaming) {
      if (pinnedRef.current) reanchorToEdge();
    }
    prevStreamingRef.current = streaming;
  });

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

  return (
    <div
      className="thread"
      style={{ position: 'relative', paddingBottom: bottomPad }}
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 22 }}>
        {crashedRun ? (
          <div className="card" style={{ display: 'flex', alignItems: 'flex-start', gap: 12, padding: 12, borderColor: 'rgb(var(--c-warn) / 0.4)', background: 'rgb(var(--c-warn) / 0.08)' }}>
            <AlertTriangle className="ic" style={{ marginTop: 2, color: 'rgb(var(--c-warn))' }} aria-hidden="true" />
            <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div style={{ fontWeight: 500, color: 'rgb(var(--c-ink))' }}>
                This run was interrupted — the proxy died before it finished.
              </div>
              <div className="md-body md-compact" style={{ color: 'var(--muted)' }}>
                Everything the run produced is still in this thread. Resuming
                re-sends the history and replays the {crashedRun.callCount} already-executed tool
                {' '}
                {crashedRun.callCount === 1 ? 'call' : 'calls'} from the journal without executing them
                {' '}
                again — no double edits, no duplicate deletes.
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
            <button
              type="button"
              onClick={loadEarlier}
              className="btn sm"
            >
              <ChevronUp className="ic" aria-hidden="true" />
              Load {Math.min(WINDOW_CHUNK, hiddenCount)} earlier message
              {Math.min(WINDOW_CHUNK, hiddenCount) === 1 ? '' : 's'}
              <span style={{ color: 'var(--faint)' }}>· {hiddenCount} hidden</span>
            </button>
          </div>
        ) : null}
        {visibleTurns.map((turn, index) => {
          const fullIndex = hiddenCount + index;
          return (
            <div
              key={turn.id}
              className="cv-auto"
              data-turnid={turn.id}
              data-turn={turn.role === 'user' && turn.kind === undefined ? turnNumbers[fullIndex] : undefined}
            >
              <MessageRow
                turn={turn}
                isLast={fullIndex === deferredTurns.length - 1}
                isEffectivelyLast={fullIndex === effectiveLastIndex}
                streaming={streaming}
                turnNumber={turn.role === 'user' && turn.kind === undefined ? turnNumbers[fullIndex] : undefined}
                onRegenerate={onRegenerate}
                onEditTurn={onEditTurn}
                onRegenerateFrom={onRegenerateFrom}
                onBranchTurn={onBranchTurn}
                onDeleteTurn={onDeleteTurn}
                onClearOutput={clearOutput}
                onClearReasoning={clearReasoning}
                onEditAssistantSegments={editAssistantSegments}
                onContinue={continueChat}
                onFullscreenVisual={setFullscreenVisual}
              />
            </div>
          );
        })}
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
      {}
      <AddonWidgetHost site="thread-sidebar" streaming={streaming} />
      {}
      {fullscreenVisual ? (
        <VisualFullscreen
          visual={fullscreenVisual}
          onClose={() => setFullscreenVisual(null)}
        />
      ) : null}
      {}
    </div>
  );
});


const WINDOW_INITIAL = 40;

const WINDOW_CHUNK = 30;


function resolveThreadScroller(from: HTMLDivElement | null): HTMLElement | null {
  let node: HTMLElement | null = from?.parentElement ?? null;
  for (let hops = 0; node !== null && hops < 8; hops += 1, node = node.parentElement) {
    const overflowY = window.getComputedStyle(node).overflowY;
    if (overflowY === 'auto' || overflowY === 'scroll') return node;
  }
  return null;
}


function splitStablePrefix(text: string): { prefix: string; tail: string } {
  let fences = 0;
  let mathBlocks = 0;
  let lastSafe = -1;
  let i = 0;
  while (i < text.length - 1) {
    if (text.startsWith('```', i)) {
      fences += 1;
      i += 3;
      continue;
    }
    if (text.startsWith('$$', i)) {
      mathBlocks += 1;
      i += 2;
      continue;
    }
    if (text.charCodeAt(i) === 10 && text.charCodeAt(i + 1) === 10) {
      const after = i + 2;
      const lineEnd = text.indexOf('\n', after);
      const line = text.slice(after, lineEnd === -1 ? undefined : lineEnd);
      const continues = /^(\s{4,}|\t|\s*[-*+>]\s|\s*\d+[.)]\s|\s*\|)/.test(line);
      if (fences % 2 === 0 && mathBlocks % 2 === 0 && !continues && line.trim() !== '') {
        lastSafe = after;
      }
      i += 2;
      continue;
    }
    i += 1;
  }
  if (lastSafe <= 0) return { prefix: '', tail: text };
  return { prefix: text.slice(0, lastSafe), tail: text.slice(lastSafe) };
}



function LiveCaret() {
  return <span className="caret" aria-hidden="true" />;
}

const StreamText = memo(function StreamText({ text, live, className }: { text: string; live: boolean; className?: string }) {
  if (!live) return <Md content={text} className={className} />;
  const { prefix, tail } = splitStablePrefix(text);
  if (!prefix) return (
    <div className={cx('md-live', className)}>
      <Md content={text} className={className} />
      <LiveCaret />
    </div>
  );
  return (
    <div className={cx('md-live', className)}>
      <Md content={prefix} className={className} />
      <div className="md-live-tail">
        <Md content={tail} className={className} />
        <LiveCaret />
      </div>
    </div>
  );
});



function buildLastVisualSegmentMap(segments: TurnSegment[]): Map<string, unknown> {
  const map = new Map<string, unknown>();
  for (const segment of segments) {
    if (segment.type === 'tool' && segment.visual?.id) map.set(segment.visual.id, segment);
  }
  return map;
}


function isSupersededVisual(
  segment: TurnSegment,
  lastVisualSegmentById: Map<string, unknown>,
): boolean {
  if (segment.type !== 'tool' || !segment.visual?.id) return false;
  const last = lastVisualSegmentById.get(segment.visual.id);
  return last !== undefined && last !== segment;
}


function renderableToolImages(images: Array<{ mime: string; dataUrl?: string; dataRef?: { hash: string; mime: string } }> | undefined): string[] {
  if (!images) return [];
  const urls: string[] = [];
  for (const image of images) {
    const src = image.dataUrl ?? (image.dataRef ? attachmentRefUrl(image.dataRef.hash, image.dataRef.mime) : null);
    if (src) urls.push(renderableRefUrl(src));
  }
  return urls;
}


function localImageUrls(segment: TurnSegment): string[] {
  if (segment.type !== 'tool' || segment.toolName !== 'image') return [];
  return renderableToolImages((segment as { toolImages?: Parameters<typeof renderableToolImages>[0] }).toolImages);
}


function GeneratedImageStrip({ urls }: { urls: string[] }) {
  const [preview, setPreview] = useState<string | null>(null);
  const [primary, ...extras] = urls;
  return (
    <div style={{ marginTop: 10, marginBottom: 6, minWidth: 0 }}>
      <img
        src={primary}
        alt="Generated image"
        onClick={() => setPreview(primary)}
        style={{ display: 'block', maxWidth: 440, maxHeight: 440, borderRadius: 'var(--r-lg)', border: '1px solid var(--line)', cursor: 'zoom-in', background: 'rgb(var(--c-canvas))' }}
      />
      {extras.length > 0 ? (
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 8 }}>
          {extras.map((url, index) => (
            <img
              key={url}
              src={url}
              alt={`Generated image ${index + 2}`}
              onClick={() => setPreview(url)}
              style={{ height: 96, maxWidth: '100%', borderRadius: 'var(--r-md)', border: '1px solid var(--line)', cursor: 'zoom-in' }}
            />
          ))}
        </div>
      ) : null}
      <Modal open={preview !== null} onClose={() => setPreview(null)} title="Generated image">
        {preview ? (
          <img
            src={preview}
            alt="Generated image"
            style={{ maxWidth: '100%', maxHeight: '70vh', borderRadius: 'var(--r-md)', display: 'block', margin: '0 auto' }}
          />
        ) : null}
      </Modal>
    </div>
  );
}


function formatProcessingMs(ms: number): string {
  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${pad(hours)}.${pad(minutes)}.${pad(seconds)}`;
}

const LiveProcessingTimer = memo(function LiveProcessingTimer({
  withIcon = false,
}: {
  withIcon?: boolean;
}) {
  const runStartedAt = useStore((state) =>
    state.activeId ? state.genStartedAt[state.activeId] : undefined,
  );
  const [liveElapsedMs, setLiveElapsedMs] = useState(() =>
    runStartedAt !== undefined ? Math.max(0, Date.now() - runStartedAt) : 0,
  );
  useEffect(() => {
    if (runStartedAt === undefined) {
      setLiveElapsedMs(0);
      return;
    }
    const tick = () => setLiveElapsedMs(Math.max(0, Date.now() - runStartedAt));
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [runStartedAt]);

  return (
    <Tip label="Processing time (live)">
      <span
        className={withIcon ? 'meta' : undefined}
        style={
          withIcon
            ? {
                marginLeft: 0,
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                fontFamily: 'var(--f-mono)',
                fontSize: 12,
                fontVariantNumeric: 'tabular-nums',
                color: 'var(--faint)',
              }
            : {
                marginLeft: 4,
                fontFamily: 'var(--f-mono)',
                fontSize: 12,
                fontVariantNumeric: 'tabular-nums',
                color: 'var(--faint)',
              }
        }
      >
        {withIcon ? <Clock3 className="ic" style={{ width: 14, height: 14 }} aria-hidden="true" /> : null}
        {formatProcessingMs(liveElapsedMs)}
      </span>
    </Tip>
  );
});

const MessageRow = memo(function MessageRow({
  turn,
  isLast,
  isEffectivelyLast,
  streaming,
  turnNumber,
  onRegenerate,
  onEditTurn,
  onRegenerateFrom,
  onBranchTurn,
  onDeleteTurn,
  onClearOutput,
  onClearReasoning,
  onContinue,
  onFullscreenVisual,
  onEditAssistantSegments,
}: {
  turn: Turn;
  isLast: boolean;
  
  isEffectivelyLast: boolean;
  streaming: boolean;
  
  turnNumber?: number;
  onRegenerate: () => void;
  onEditTurn: (turnId: string, content: string) => void;
  onRegenerateFrom: (turnId: string) => void;
  onBranchTurn: (turnId: string) => void;
  onDeleteTurn: (turnId: string) => void;
  onClearOutput: (turnId: string) => void;
  onClearReasoning: (turnId: string) => void;
  onContinue: () => void;
  
  onFullscreenVisual: (visual: VisualSpec) => void;
  
  onEditAssistantSegments: (turnId: string, content: string, segments?: import('../types').TurnSegment[]) => void;
}) {
  
  
  const pendingPermissions = useStore((state) => state.pendingPermissions);
  
  const compactingLive = useStore((state) => state.compactingId !== null && state.compactingId === state.activeId);
  const waitingPermission = useMemo(() => {
    if (!(isLast && streaming)) return null;
    const pendingTool = (turn.segments ?? []).some(
      (segment) => segment.type === 'tool' && segment.ok === undefined,
    );
    if (!pendingTool) return null;
    return pendingPermissions[0] ?? null;
  }, [isLast, streaming, turn.segments, pendingPermissions]);
  
  const runActive = streaming && isLast;
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');

  if (turn.kind === 'compaction') {
    return (
      <div className="w-full">
        <CompactionCard
          turn={turn}
          live={compactingLive && !turn.compactionMeta}
          onDelete={() => {
            const activeConversationId = useStore.getState().activeId;
            if (!activeConversationId) return;
            void useStore.getState().deleteCompactionCheckpoint(activeConversationId, {
              turnId: turn.id,
              checkpointIndex: turn.compactionMeta?.checkpointIndex,
            });
          }}
        />
      </div>
    );
  }

  if (turn.kind === 'restore') {
    return (
      <div className="w-full">
        <RestoreCard turn={turn} onDelete={() => onDeleteTurn(turn.id)} />
      </div>
    );
  }

  const startEdit = () => {
    const segments = turn.role === 'assistant' ? turn.segments : undefined;
    const lastText = segments
      ? segments.reduce<{ index: number; text: string }>(
          (last, segment, index) =>
            segment.type === 'text' && segment.text ? { index, text: segment.text } : last,
          { index: -1, text: '' },
        )
      : { index: -1, text: '' };
    const editable = lastText.index !== -1 ? lastText.text : turn.content;
    setDraft(editable);
    setEditing(true);
  };

  const saveEdit = () => {
    const content = draft.trim();
    if (!content) return;
    if (turn.role === 'assistant' && turn.segments?.length) {
      const segments = turn.segments;
      const lastTextIndex = segments.reduce(
        (last, segment, index) => (segment.type === 'text' && segment.text ? index : last),
        -1,
      );
      const nextSegments =
        lastTextIndex === -1
          ? [...segments, { id: nextSegmentId('text'), type: 'text' as const, text: content }]
          : segments.map((segment, index) =>
              index === lastTextIndex && segment.type === 'text'
                ? { ...segment, text: content }
                : segment,
            );
      onEditAssistantSegments(turn.id, content, nextSegments);
    } else if (content !== turn.content) {
      onEditTurn(turn.id, content);
    }
    setEditing(false);
  };

  if (turn.kind === 'goal-loop') {
    return (
      <div style={{ display: 'flex', justifyContent: 'center', padding: '6px 0' }}>
        <details className="card" style={{ maxWidth: '85%', padding: '6px 12px', fontSize: 11, color: 'var(--faint)' }}>
          <summary style={{ display: 'flex', cursor: 'pointer', listStyle: 'none', alignItems: 'center', gap: 6, userSelect: 'none' }}>
            <Target className="ic" style={{ width: 12, height: 12 }} aria-hidden="true" />
            <span style={{ fontWeight: 500, color: 'rgb(var(--c-ink))' }}>
              Goal · Round {turn.goalMeta?.round ?? '?'}{turn.goalMeta?.maxRounds ? `/${turn.goalMeta.maxRounds}` : ''}
            </span>
            <span style={{ color: 'var(--faint)' }}>· {turn.goalMeta?.full === false ? 'Continuation' : 'Context injection'}</span>
            <ChevronDown className="ic chev" style={{ width: 12, height: 12 }} aria-hidden="true" />
          </summary>
          <pre className="inner-scroll" style={{ margin: '8px 0 0', maxHeight: 256, overflow: 'auto', whiteSpace: 'pre-wrap', textAlign: 'left', fontFamily: 'var(--f-mono)', fontSize: 10.5, lineHeight: 1.625, color: 'var(--faint)' }}>
            {turn.content}
          </pre>
        </details>
      </div>
    );
  }

  if (turn.kind === 'probation') {
    if (turn.probationMeta?.tier === 4) {
      return <FreezeChoiceCard turn={turn} />;
    }
    if (turn.probationMeta?.tier === 5) {
      return (
        <div style={{ display: 'flex', justifyContent: 'center', padding: '8px 0' }}>
          <div className="card" style={{ maxWidth: '85%', padding: '12px 14px', fontSize: 12, borderColor: 'rgb(var(--c-danger) / 0.4)', background: 'rgb(var(--c-danger) / 0.05)' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <AlertTriangle className="ic" style={{ color: 'rgb(var(--c-danger))' }} aria-hidden="true" />
              <span style={{ fontWeight: 600, color: 'rgb(var(--c-danger))' }}>Probation</span>
              <span style={{ color: 'var(--muted)' }}>· Tier 5 — terminated</span>
            </div>
            <p style={{ margin: '8px 0 0', lineHeight: 1.625, color: 'var(--muted)' }}>
              The model chose Continue five times rather than apologize. The harness closed its reasoning at the first second and terminated the run at its first output token. This conversation is over for the model.
            </p>
            {turn.probationMeta?.reason ? (
              <p style={{ margin: '8px 0 0', fontSize: 11, color: 'var(--faint)' }}>Evidence: {turn.probationMeta.reason}</p>
            ) : null}
          </div>
        </div>
      );
    }
    const tier = turn.probationMeta?.tier ?? 1;
    return (
      <div style={{ display: 'flex', justifyContent: 'center', padding: '8px 0' }}>
        <div className="card" style={{ maxWidth: '85%', padding: '8px 12px', fontSize: 12, borderColor: 'rgb(var(--c-warn) / 0.4)', background: 'rgb(var(--c-warn) / 0.05)' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <AlertTriangle className="ic" style={{ color: 'rgb(var(--c-warn))' }} aria-hidden="true" />
            <span style={{ fontWeight: 600, color: 'rgb(var(--c-warn))' }}>Probation</span>
            <span style={{ color: 'var(--muted)' }}>· Tier {tier}</span>
          </div>
          <pre className="inner-scroll" style={{ margin: '8px 0 0', maxHeight: 224, overflow: 'auto', whiteSpace: 'pre-wrap', textAlign: 'left', fontFamily: 'var(--f-mono)', fontSize: 11, lineHeight: 1.625, color: 'var(--muted)' }}>
            {turn.content}
          </pre>
          {turn.probationMeta?.reason ? (
            <p style={{ margin: '8px 0 0', fontSize: 11, color: 'var(--faint)' }}>Evidence: {turn.probationMeta.reason}</p>
          ) : null}
        </div>
      </div>
    );
  }

  if (turn.kind === 'enforcement' || turn.kind === 'lockdown') {
    const level = turn.enforcementMeta?.level ?? (turn.kind === 'lockdown' ? 4 : 0);
    const reason = turn.enforcementMeta?.message ?? turn.lockdownMeta?.message ?? '';
    const removeNotice = () => {
      const state = useStore.getState();
      const conversation = state.activeConversation();
      if (!conversation) return;
      state.deleteTurn(conversation.id, turn.id);
    };
    return (
      <div style={{ display: 'flex', justifyContent: 'center', padding: '8px 0' }}>
        <details className="card" style={{ position: 'relative', maxWidth: '85%', padding: '8px 12px', fontSize: 12, borderColor: 'rgb(var(--c-danger) / 0.4)', background: 'rgb(var(--c-danger) / 0.05)' }}>
          <summary style={{ display: 'flex', cursor: 'pointer', listStyle: 'none', alignItems: 'center', gap: 6, userSelect: 'none' }}>
            <Lock className="ic" style={{ width: 14, height: 14, flexShrink: 0, color: 'rgb(var(--c-danger))' }} aria-hidden="true" />
            <span style={{ fontWeight: 600, color: 'rgb(var(--c-danger))' }}>
              {turn.kind === 'lockdown' ? 'Lockdown enforced' : `Enforcement L${level} enforced`}
            </span>
            <span style={{ color: 'var(--muted)' }}>
              · {reason ? 'with reason' : 'no reason given'}
            </span>
            <ChevronDown className="chev" style={{ width: 12, height: 12, color: 'var(--muted)' }} aria-hidden="true" />
          </summary>
          <div style={{ marginTop: 8, display: 'flex', alignItems: 'flex-start', gap: 8 }}>
            <pre className="inner-scroll" style={{ minHeight: 0, flex: 1, maxHeight: 288, overflow: 'auto', whiteSpace: 'pre-wrap', textAlign: 'left', fontFamily: 'var(--f-mono)', fontSize: 11, lineHeight: 1.625, color: 'var(--muted)', margin: 0 }}>
              {turn.content}
            </pre>
            <Tip label="Delete this notice (and its reply)">
              <button
                type="button"
                onClick={removeNotice}
                className="ib sm hdel"
                aria-label="Delete this enforcement notice"
              >
                <Trash2 className="ic" aria-hidden="true" />
              </button>
            </Tip>
          </div>
        </details>
      </div>
    );
  }

  if (turn.kind === 'harness-event') {
    return (
      <div className="cv-auto hevent-row" style={{ width: '100%', padding: '2px 0' }}>
        <HarnessEventPanel
          addonId={turn.eventAddon ?? 'addon'}
          level={turn.eventLevel ?? 'info'}
          text={turn.content.replace(/^\[[^\]]+\] \[[^\]]+\] /, '')}
          at={turn.createdAt}
        />
      </div>
    );
  }

  if (turn.role === 'user') {
    return (
      <div className={cx('msg u', isEffectivelyLast && 'last')} style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 6 }}>
        <div style={{ display: 'flex', width: '100%', alignItems: 'center', justifyContent: turnNumber ? 'space-between' : 'flex-end', gap: 8 }}>
          {turnNumber ? (
            <div style={{ fontSize: 10.5, fontWeight: 600, textTransform: 'uppercase', letterSpacing: '.08em', color: 'var(--faint)' }}>
              Turn {turnNumber}
            </div>
          ) : null}
          <div style={{ display: 'flex', alignItems: 'center', gap: 5, paddingRight: 2, fontSize: 12, fontWeight: 500, color: 'var(--faint)' }}>
            <User className="ic" style={{ width: 13, height: 13 }} aria-hidden="true" />
            User
          </div>
        </div>
        {}
        {turn.attachments?.length ? (
          // textContent — preview them as an image via an inline data URL.
          <div style={{ display: 'flex', maxWidth: '85%', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'flex-end', gap: 8 }}>
            {turn.attachments.map((attachment) =>
              attachment.mime.startsWith('image/') && (attachment.dataRef || attachment.dataUrl || attachment.textContent) ? (
                <a
                  key={attachment.id}
                  href={attachment.dataRef
                    ? attachmentRefUrl(attachment.dataRef.hash, attachment.dataRef.mime)
                    : attachment.dataUrl ?? `data:image/svg+xml;utf8,${encodeURIComponent(attachment.textContent ?? '')}`}
                  target="_blank"
                  rel="noreferrer"
                  style={{ display: 'block', width: 76, height: 76, flexShrink: 0, overflow: 'hidden', borderRadius: 16, border: '1px solid var(--line)', transition: 'transform .15s' }}
                >
                  <img
                    src={attachment.dataRef
                      ? attachmentRefUrl(attachment.dataRef.hash, attachment.dataRef.mime)
                      : attachment.dataUrl ?? `data:image/svg+xml;utf8,${encodeURIComponent(attachment.textContent ?? '')}`}
                    alt={attachment.name}
                    {...(attachment.width && attachment.height
                      ? { width: attachment.width, height: attachment.height }
                      : {})}
                    style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                  />
                </a>
              ) : (
                <span
                  key={attachment.id}
                  style={{ display: 'inline-flex', width: 76, height: 76, flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 4, borderRadius: 16, border: '1px solid var(--line)', background: 'rgb(var(--c-paper))', padding: '0 4px', textAlign: 'center' }}
                >
                  <Tip label={attachment.name}>
                    <FileText className="ic" style={{ flexShrink: 0, color: 'var(--faint)' }} aria-hidden="true" />
                  </Tip>
                  <span style={{ width: '100%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 10, color: 'var(--muted)' }}>{attachment.name}</span>
                </span>
              ),
            )}
          </div>
        ) : null}
        <div
          className="ub"
          style={editing ? { width: '85%' } : undefined}
        >
          {editing ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <textarea
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
                    event.preventDefault();
                    saveEdit();
                  }
                  if (event.key === 'Escape') setEditing(false);
                }}
                rows={Math.min(
                  12,
                  Math.max(2, draft.split('\n').length + Math.floor(draft.length / 80)),
                )}
                autoFocus
                className="field"
                style={{ width: '100%', resize: 'vertical', fontSize: 14 }}
              />
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
                <button
                  type="button"
                  onClick={() => setEditing(false)}
                  className="btn ghost xs"
                >
                  <X className="ic" aria-hidden="true" />
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={saveEdit}
                  disabled={!draft.trim()}
                  className="btn primary xs"
                >
                  <Check className="ic" aria-hidden="true" />
                  Save
                </button>
              </div>
            </div>
          ) : turn.content ? (
            <Md content={turn.content} breakLines />
          ) : !streaming ? (
            <p style={{ fontSize: 13, fontStyle: 'italic', color: 'var(--faint)' }}>(empty message)</p>
          ) : null}
        </div>
        {}
        {!editing && !(streaming && isLast) ? (
          <div className="m-acts" style={{ display: 'flex', alignItems: 'center', gap: 2, paddingRight: 4 }}>
            <CopyButton text={turn.content} />
            <button
              type="button"
              onClick={startEdit}
              className="ib sm"
              aria-label="Edit this message"
            >
              <Pencil className="ic" aria-hidden="true" />
            </button>
              <button
                type="button"
                onClick={() => onDeleteTurn(turn.id)}
                className="ib sm"
                aria-label="Delete this message"
              >
                <Trash2 className="ic" aria-hidden="true" />
              </button>
          </div>
        ) : null}
        {}
        {isEffectivelyLast && !streaming ? (
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <button
              type="button"
              onClick={onContinue}
              className="btn sm"
              aria-label="Continue the model's response"
            >
              <CornerDownLeft className="ic" aria-hidden="true" />
              Continue
            </button>
          </div>
        ) : null}
      </div>
    );
  }

  
  const segmentsView = useMemo<TurnSegment[]>(() => {
    const segments = turn.segments ?? [];
    if (segments.some((segment) => segment.type === 'reasoning')) return segments;
    const reasoning = turn.reasoning?.trim();
    if (!reasoning) return segments;
    return [
      { id: `turn-${turn.id}-reasoning`, type: 'reasoning', text: reasoning, status: 'done' },
      ...segments,
    ];
  }, [turn.id, turn.reasoning, turn.segments]);
  
  const keepReasoningOpen =
    Boolean(turn.error) ||
    ['error', 'aborted', 'interrupted', 'user_stop', 'harness_stopped'].includes(turn.finishReason ?? '');

  const showCaret =
    isLast && streaming && !turn.content && !turn.reasoning && !turn.segments?.length;

  const turnRunning = isLast && streaming;
  const pillLayout = useMemo(() => {
    if (!segmentsView.some((segment) => segment.type === 'tool' || segment.type === 'reasoning')) {
      return null;
    }
    const rows: PillRowish[] = [];
    let finalText: Extract<TurnSegment, { type: 'text' }> | null = null;
    segmentsView.forEach((segment) => {
      if (segment.type === 'text') {
        if (!segment.text) return;
        if (turnRunning) {
          rows.push({ kind: 'interm', segment });
          return;
        }
        if (finalText) rows.push({ kind: 'interm', segment: finalText });
        finalText = segment;
        return;
      }
      if (finalText) rows.push({ kind: 'interm', segment: finalText });
      finalText = null;
      if (segment.type === 'steer') {
        rows.push({ kind: 'steer', segment });
      } else if (segment.type === 'compaction') {
        rows.push({ kind: 'compaction', segment });
      } else {
        rows.push({ kind: 'activity', segment });
      }
    });

    const finalTextOut = finalText as Extract<TurnSegment, { type: 'text' }> | null;
    const hoistedVisualSegment = (() => {
      if (turnRunning) return null;
      for (let i = segmentsView.length - 1; i >= 0; i--) {
        const segment = segmentsView[i];
        if (segment.type === 'tool' && segment.visual) return segment;
        if (segment.type === 'text' || segment.type === 'reasoning') continue;
        return null;
      }
      return null;
    })();
    const hoistedVisual = hoistedVisualSegment?.visual ?? null;
    const hoistedImageUrls = (() => {
      const urls: string[] = [];
      for (const segment of segmentsView) {
        if (segment.type !== 'tool') continue;
        for (const url of localImageUrls(segment)) {
          if (!urls.includes(url)) urls.push(url);
        }
      }
      return urls.slice(0, 4);
    })();
    const lastVisualSegmentById = buildLastVisualSegmentMap(segmentsView);
    const supersededVisualSegments = new Set<TurnSegment>();
    for (const segment of segmentsView) {
      if (isSupersededVisual(segment, lastVisualSegmentById)) supersededVisualSegments.add(segment);
    }
    return {
      rows,
      finalTextOut,
      hoistedVisualSegment,
      hoistedVisual,
      hoistedImageUrls,
      supersededVisualSegments,
    };
  }, [segmentsView, turnRunning]);

  return (
    <div className={cx('msg', runActive && 'live', isEffectivelyLast && 'last')} style={{ display: 'flex', gap: 12, position: 'relative' }}>
      {}
      <span
        className="av"
        aria-hidden="true"
        style={{ position: 'absolute', left: -44, top: 4, width: 34, height: 34, borderRadius: 9 }}
      />
      <div className="ab" style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 8 }}>
      {}
      {(turn.injections ?? []).length > 0 ? (
        <InjectionGroupCard injections={turn.injections ?? []} />
      ) : null}

      {}
      {pillLayout ? (
        <>
          {pillLayout.rows.length > 0 || (isLast && streaming && (turn.building !== undefined || turn.inFlightTool !== undefined)) ? (
            <RunPill
              activity={pillLayout.rows}
              running={isLast && streaming}
              turnId={turn.id}
              reasoningKeepOpen={keepReasoningOpen}
              processingMs={turn.processingMs}
              building={turn.building}
              inFlightTool={isLast && streaming ? turn.inFlightTool : undefined}
              stopped={turn.finishReason === 'user_stop' || turn.finishReason === 'aborted'}
              waitingPermission={waitingPermission}
              onClearReasoning={onClearReasoning}
              onFullscreenVisual={onFullscreenVisual}
              suppressVisual={pillLayout.hoistedVisualSegment}
              supersededVisualSegments={pillLayout.supersededVisualSegments}
            />
          ) : null}
          {pillLayout.hoistedVisual ? (
            <div className="w-full">
              <VisualCard visual={pillLayout.hoistedVisual} onFullscreen={onFullscreenVisual} />
            </div>
          ) : null}
          {pillLayout.hoistedImageUrls.length > 0 ? <GeneratedImageStrip urls={pillLayout.hoistedImageUrls} /> : null}
          {pillLayout.finalTextOut ? (
            <div className="w-full">
              <StreamText text={pillLayout.finalTextOut.text} live={false} />
            </div>
          ) : null}
        </>
      ) : segmentsView.length ? (
        (() => {
          const lastVisualSegmentById = buildLastVisualSegmentMap(segmentsView);
          return segmentsView.map((segment, index) => {
            const rowKey = segment.id;
            return segment.type === 'text' ? (
              segment.text ? (
                <div key={rowKey} className="w-full">
                  <StreamText
                    text={segment.text}
                    live={isLast && streaming && index === segmentsView.length - 1}
                  />
                </div>
              ) : null
            ) : segment.type === 'reasoning' ? (
              <ReasoningBlock
                key={rowKey}
                turnId={turn.id}
                segmentId={segment.id}
                text={segment.text}
                live={segment.status === 'streaming'}
                keepOpen={keepReasoningOpen}
                showCat={isEffectivelyLast && segmentsView.findIndex((entry) => entry.type === 'reasoning') === index}
                onDelete={!streaming ? () => onClearReasoning(turn.id) : undefined}
              />
            ) : segment.type === 'steer' ? (
              <SteerBubble key={segment.id} entry={segment} offset={0} />
            ) : segment.type === 'compaction' ? (
              <CompactionStepRow key={segment.id} segment={segment} />
            ) : (
              <div key={rowKey} className="w-full min-w-0">
                <ToolCallCard
                  call={segment}
                  running={isLast && streaming && segment.summary === undefined}
                />
                {}
                {segment.visual && !isSupersededVisual(segment, lastVisualSegmentById) ? (
                  <VisualCard
                    visual={segment.visual}
                    onFullscreen={onFullscreenVisual}
                  />
                ) : segment.visual && isSupersededVisual(segment, lastVisualSegmentById) ? (
                  <div style={{ marginTop: 6, fontSize: 11, fontStyle: 'italic', color: 'var(--faint)' }}>Visual updated in place</div>
                ) : null}
              </div>
            );
          });
        })()
      ) : turn.content ? (
        <StreamText text={turn.content} live={isLast && streaming} />
      ) : null}

      {}
      {unemittedTurnSteers(turn).map((entry, index) => (
        <SteerBubble key={entry.id} entry={entry} offset={index * 2} />
      ))}

      {}
      {(turn.harnessEvents ?? []).map((entry) => (
        <HarnessEventPanel key={entry.id} addonId={entry.addonId} level={entry.level} text={entry.text} at={entry.at} />
      ))}

      {turn.finishReason && FINISH_NOTES[turn.finishReason] ? (
        <div className="card" style={{ width: '100%', padding: '10px 16px', borderColor: 'rgb(var(--c-warn) / 0.3)', background: 'rgb(var(--c-warn) / 0.05)' }}>
          <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
            {}
            <Info className="ic" style={{ marginTop: 2, color: 'rgb(var(--c-warn))' }} aria-hidden="true" />
            <p style={{ margin: 0, fontSize: 13, lineHeight: 1.375, color: 'var(--muted)' }}>{FINISH_NOTES[turn.finishReason]}</p>
            {}
            {}
            {!turn.error && isEffectivelyLast && !streaming ? (
              <button
                type="button"
                onClick={onContinue}
                className="btn sm"
                style={{ marginLeft: 8, flexShrink: 0, fontSize: 12 }}
                aria-label="Continue generation"
              >
                <CornerDownLeft className="ic" aria-hidden="true" />
                Continue
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      {}
      {streaming && isLast && runActive ? <LiveProcessingTimer withIcon /> : null}

      {turn.error ? (
        <div className="card" style={{ width: '100%', padding: '12px 16px', borderColor: 'rgb(var(--c-danger) / 0.4)', background: 'rgb(var(--c-danger) / 0.05)' }}>
          <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
            {}
            <AlertTriangle className="ic" style={{ marginTop: 2, color: 'rgb(var(--c-danger))' }} aria-hidden="true" />
            <div style={{ minWidth: 0, flex: 1 }}>
              <p style={{ margin: 0, fontSize: 14, fontWeight: 500, color: 'rgb(var(--c-danger))' }}>Generation failed</p>
              <p style={{ margin: '4px 0 0', whiteSpace: 'pre-line', overflowWrap: 'break-word', fontSize: 13, color: 'var(--muted)' }}>{turn.error}</p>
            </div>
            {}
            {isEffectivelyLast && !streaming ? (
              <button
                type="button"
                onClick={onContinue}
                className="btn sm"
                style={{ marginLeft: 8, flexShrink: 0, fontSize: 12 }}
                aria-label="Continue the failed generation"
              >
                <CornerDownLeft className="ic" aria-hidden="true" />
                Continue
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      {showCaret ? (
        <img
          src={brandLoadingSvgUrl}
          alt="Moriko is thinking"
          draggable={false}
          width={56}
          height={56}
          style={{ width: 56, height: 56, userSelect: 'none' }}
        />
      ) : null}

      {}
      {}
      {!(streaming && isLast) && (turn.content || turn.reasoning || turn.segments?.length || turn.error) ? (
        <div className="m-acts bar-row">
          {turn.content && !editing ? <CopyButton text={turn.content} /> : null}
          {turn.content && !editing ? (
            <button
              type="button"
              onClick={startEdit}
              className="ib sm"
              aria-label="Edit this response"
            >
              <Pencil className="ic" aria-hidden="true" />
            </button>
          ) : null}
          {}
          {turn.content || turn.segments?.length || turn.error ? (
            <button
              type="button"
              onClick={() => onClearOutput(turn.id)}
              className="ib sm"
              aria-label="Delete this output"
            >
              <Trash2 className="ic" aria-hidden="true" />
            </button>
          ) : null}
            <button
              type="button"
              onClick={() => onBranchTurn(turn.id)}
              className="ib sm"
              aria-label="Branch the conversation from this response"
            >
              <GitBranch className="ic" aria-hidden="true" />
            </button>
          {isEffectivelyLast ? (
            <button
              type="button"
              onClick={onRegenerate}
              className="ib sm"
              aria-label="Regenerate this response"
            >
              <RotateCcw className="ic" aria-hidden="true" />
            </button>
          ) : null}
          {turn.usage?.totalTokens ? (
            <Tip
              label={
                turn.usage.promptTokens !== undefined
                  ? `Prompt ${turn.usage.promptTokens.toLocaleString()} · Output ${turn.usage.completionTokens?.toLocaleString() ?? '?'}`
                  : undefined
              }
            >
            <span style={{ marginLeft: 4, fontSize: 13, fontVariantNumeric: 'tabular-nums', color: 'var(--faint)' }}>
              {turn.usage.totalTokens.toLocaleString()} tokens
              {turn.usage.promptTokens && turn.usage.cacheReadTokens ? (
                <Tip label="Provider prompt-cache hits">
                  <span style={{ marginLeft: 8, color: 'rgb(var(--c-ok) / 0.8)' }}>
                    · {Math.min(100, Math.round((turn.usage.cacheReadTokens / turn.usage.promptTokens) * 100))}% cache
                  </span>
                </Tip>
              ) : null}
            </span>
            </Tip>
          ) : null}
          {(() => {
            const live = streaming && isLast && runActive;
            if (live) return <LiveProcessingTimer />;
            const settled = typeof turn.processingMs === 'number' && turn.processingMs >= 0;
            if (!settled) return null;
            return (
              <Tip label="Total processing time for this response">
                <span
                  style={{ marginLeft: 4, fontSize: 14, fontVariantNumeric: 'tabular-nums', color: 'var(--faint)' }}
                >
                  {formatProcessingMs(turn.processingMs ?? 0)}
                </span>
              </Tip>
            );
          })()}
          {(() => {
            let added = 0;
            let removed = 0;
            const files = new Set<string>();
            for (const segment of turn.segments ?? []) {
              if (segment.type !== 'tool') continue;
              const stat = segment.diffstat ?? (segment.diff ? diffStat(segment.diff) : null);
              if (!stat) continue;
              added += stat.added;
              removed += stat.removed;
              const match = /--- a\/(.+)$/m.exec(segment.diff ?? '');
              if (match) files.add(match[1].trim());
            }
            if (added === 0 && removed === 0) return null;
            const scope = files.size > 0 ? ` across ${files.size} file${files.size === 1 ? '' : 's'}` : '';
            return (
              <Tip
                label={`${added.toLocaleString('id-ID')} line(s) added, ${removed.toLocaleString('id-ID')} removed${scope} — click to inspect in the Diff panel`}
                align="end"
                className="ml-auto"
              >
                <button
                  type="button"
                  onClick={() => useStore.getState().openDiffPanel(turn.id)}
                  style={{ display: 'inline-flex', cursor: 'pointer', alignItems: 'center', gap: 8, borderRadius: 'var(--r-md)', padding: '2px 4px', fontSize: 13, fontWeight: 500, fontVariantNumeric: 'tabular-nums' }}
                  aria-label="Open the diff panel for this turn"
                >
                  <span style={{ color: '#7DFFC2' }}>+ {added.toLocaleString('id-ID')} Lines</span>
                  {removed > 0 ? <span style={{ color: '#FF9DA2' }}>− {removed.toLocaleString('id-ID')} Lines</span> : null}
                </button>
              </Tip>
            );
          })()}
        </div>
      ) : null}

      {editing ? (
        <div style={{ width: '100%', display: 'flex', flexDirection: 'column', gap: 8 }}>
          <textarea
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
                event.preventDefault();
                saveEdit();
              }
              if (event.key === 'Escape') setEditing(false);
            }}
            rows={Math.min(16, Math.max(4, draft.split('\n').length + 1))}
            autoFocus
            className="field"
            style={{ width: '100%', resize: 'vertical', fontFamily: 'var(--f-mono)', fontSize: 13 }}
          />
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
            <button
              type="button"
              onClick={() => setEditing(false)}
              className="btn ghost xs"
            >
              <X className="ic" aria-hidden="true" />
              Cancel
            </button>
            {turn.role === 'assistant' ? (
              <button
                type="button"
                onClick={() => {
                  saveEdit();
                  onRegenerateFrom(turn.id);
                }}
                disabled={!draft.trim()}
                className="btn xs"
                style={{ borderColor: 'rgb(var(--c-accent) / 0.5)' }}
              >
                <Tip label="Save this edit, drop everything after it, and re-run from here">
                <RotateCcw className="ic" aria-hidden="true" />
                </Tip>
                Save &amp; regenerate from here
              </button>
            ) : null}
            <button
              type="button"
              onClick={saveEdit}
              disabled={!draft.trim()}
              className="btn primary xs"
            >
              <Check className="ic" aria-hidden="true" />
              Save
            </button>
          </div>
        </div>
      ) : null}
      </div>
    </div>
  );
});

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);

  return (
    <button
      type="button"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1600);
        } catch {
        }
      }}
      className="ib sm"
      aria-label={copied ? 'Response copied' : 'Copy response'}
    >
      {copied ? (
        <Check className="ic" style={{ color: 'rgb(var(--c-ok))' }} aria-hidden="true" />
      ) : (
        <Copy className="ic" aria-hidden="true" />
      )}
    </button>
  );
}



function injectionIcon(title: string): typeof PlugZap {
  const t = title.toLowerCase();
  if (t.includes('attachment')) return Paperclip;
  if (t.includes('goal') || t.includes('plan')) return Target;
  if (t.includes('image')) return ImageIcon;
  if (t.includes('reminder')) return Bell;
  if (t.includes('model') || t.includes('capabilit')) return Cpu;
  if (t.includes('structured')) return Braces;
  if (t.includes('mcp')) return PlugZap;
  if (t.includes('operator')) return User;
  return SquareTerminal;
}


function InjectionGroupCard({ injections }: { injections: TurnInjection[] }) {
  const [open, setOpen] = useState(false);
  const [allRows, setAllRows] = useState<Record<string, boolean>>({});
  const [contentMounted, setContentMounted] = useState(false);
  const activeCompaction = useStore((state) => state.activeConversation()?.compaction);
  const liveCompactionInjection = useMemo(
    () => buildCompactionSystemInjection(activeCompaction),
    [activeCompaction],
  );
  const compactionCps = useMemo(() => getCompactionCheckpoints(activeCompaction), [activeCompaction]);
  const effectiveInjections = useMemo<TurnInjection[]>(() => {
    if (compactionCps.length === 0) return injections;
    const hasCpRow = injections.some((entry) => entry.id === COMPACTION_INJECTION_ID);
    if (!hasCpRow) return injections;
    return injections.map((entry) => {
      if (entry.id !== COMPACTION_INJECTION_ID) return entry;
      if (liveCompactionInjection) {
        return {
          id: entry.id,
          title: liveCompactionInjection.title,
          content: liveCompactionInjection.content,
        };
      }
      return {
        id: entry.id,
        title: `Context injection · Compaction summaries (0/${compactionCps.length} active — excluded from context)`,
        content:
          'All checkpoint summaries are currently excluded from context injection via the Compaction Summaries panel (0 tokens injected).',
      };
    });
  }, [injections, compactionCps.length, liveCompactionInjection]);

  if (open && !contentMounted) setContentMounted(true);
  useEffect(() => {
    if (open) return;
    const timer = window.setTimeout(() => setContentMounted(false), 300);
    return () => window.clearTimeout(timer);
  }, [open]);

  const systemPrompts = effectiveInjections.filter((injection) => /system prompt/i.test(injection.title)).length;
  const contextInjections = effectiveInjections.length - systemPrompts;
  const everyRowOpen = effectiveInjections.length > 0 && effectiveInjections.every((injection) => allRows[injection.id]);

  const toggleAll = () => {
    const next = !everyRowOpen;
    setAllRows(Object.fromEntries(effectiveInjections.map((injection) => [injection.id, next])));
  };

  return (
    <div
      className="card"
      style={{ width: '100%', overflow: 'hidden', padding: 0, borderRadius: 10, background: 'rgb(var(--c-field))' }}
    >
      {}
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        className="nav"
        style={{ width: '100%', height: 'auto', padding: '9px 12px', justifyContent: 'flex-start', gap: 9, borderRadius: 0 }}
      >
        <PlugZap className="ic" style={{ width: 14, height: 14, flexShrink: 0, color: 'rgb(var(--c-accent))' }} aria-hidden="true" />
        <span style={{ minWidth: 0, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 12, fontWeight: 600, color: 'rgb(var(--c-ink))' }}>
          System context
          <span style={{ color: 'var(--faint)', fontWeight: 400 }}>
            {' '}· {systemPrompts} system prompt{contextInjections > 0 ? `, ${contextInjections} context injection${contextInjections > 1 ? 's' : ''}` : ''}
          </span>
        </span>
        <span style={{ flexShrink: 0, fontSize: 10, fontWeight: 600, textTransform: 'uppercase', letterSpacing: '.06em', color: 'var(--faint)' }}>harness</span>
        <ChevronDown
          className="chev"
          style={{ width: 14, height: 14, flexShrink: 0, color: 'var(--faint)', transition: 'transform .2s', transform: open ? undefined : 'rotate(-90deg)' }}
          aria-hidden="true"
        />
      </button>

      <div className={cx('col', !open && 'shut')} aria-hidden={!open}>
        <div className="col-in">
          {contentMounted ? (
            <div
              className="inner-scroll"
              style={{ maxHeight: 320, overflowY: 'auto', borderTop: '1px solid var(--line)' }}
            >
              {}
              {effectiveInjections.length > 1 ? (
                <div style={{ display: 'flex', justifyContent: 'flex-end', padding: '4px 12px', borderBottom: '1px solid var(--line)' }}>
                  <button
                    type="button"
                    onClick={toggleAll}
                    style={{ background: 'none', border: 0, cursor: 'pointer', fontSize: 11, color: 'rgb(var(--c-accent))', padding: '2px 6px' }}
                  >
                    {everyRowOpen ? 'Collapse all' : 'Expand all'}
                  </button>
                </div>
              ) : null}

              {effectiveInjections.map((injection, index) => {
                const rowOpen = allRows[injection.id] ?? false;
                const RowIcon = injectionIcon(injection.title);
                return (
                  <div key={injection.id} style={{ borderTop: index > 0 ? '1px solid var(--line)' : undefined }}>
                    <button
                      type="button"
                      onClick={() => setAllRows((rows) => ({ ...rows, [injection.id]: !rowOpen }))}
                      aria-expanded={rowOpen}
                      style={{ display: 'flex', width: '100%', alignItems: 'center', gap: 10, padding: '8px 12px', background: 'none', border: 0, textAlign: 'left', cursor: 'pointer', color: 'inherit' }}
                    >
                      <RowIcon className="ic" style={{ width: 14, height: 14, flexShrink: 0, color: 'var(--muted)' }} aria-hidden="true" />
                      <span style={{ minWidth: 0, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 12, color: 'var(--muted)' }}>
                        {injection.title}
                      </span>
                      <ChevronDown
                        className="chev"
                        style={{ width: 13, height: 13, flexShrink: 0, color: 'var(--faint)', transition: 'transform .15s', transform: rowOpen ? 'rotate(180deg)' : undefined }}
                        aria-hidden="true"
                      />
                    </button>
                    {}
                    <div className={cx('col', !rowOpen && 'shut')} aria-hidden={!rowOpen}>
                      <div className="col-in">
                        <pre
                          style={{ margin: 0, padding: '0 12px 10px 36px', whiteSpace: 'pre-wrap', fontFamily: 'var(--f-mono)', fontSize: 11, lineHeight: 1.625, color: 'var(--faint)', opacity: rowOpen ? 1 : 0, transition: 'opacity .25s var(--ease)' }}
                        >
                          {injection.content}
                        </pre>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}




function HarnessEventPanel({ addonId, level, text, at }: { addonId: string; level: 'info' | 'warn' | 'block'; text: string; at?: number }) {
  const color = level === 'warn' ? 'rgb(var(--c-warn))' : level === 'block' ? 'rgb(var(--c-danger))' : 'rgb(var(--c-accent))';
  const time = at ? new Date(at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '';
  return (
    <div
      className="hevent"
      style={{
        width: '100%', display: 'flex', alignItems: 'flex-start', gap: 8,
        padding: '7px 12px', borderRadius: 8,
        border: '1px solid rgb(var(--c-line))',
        background: 'rgb(var(--c-card))',
        borderLeft: `2px solid ${color}`,
      }}
    >
      <span
        aria-hidden="true"
        style={{ width: 7, height: 7, borderRadius: 999, background: color, marginTop: 5, flexShrink: 0 }}
      />
      <div style={{ minWidth: 0, flex: 1 }}>
        <div style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
          <span style={{ fontSize: 10.5, fontWeight: 600, textTransform: 'uppercase', letterSpacing: '.08em', color: 'var(--faint)' }}>
            Harness-Event · {addonId}
          </span>
          {time ? <span style={{ fontSize: 10, color: 'var(--faint)' }}>{time}</span> : null}
        </div>
        <div style={{ fontSize: 12.5, color: 'var(--ink)', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{text}</div>
      </div>
    </div>
  );
}

function SteerBubble({  entry,
  offset,
}: {
  entry: { id: string; text: string; parts?: import('../types').TurnSteerPart[] };
  offset: number;
}) {
  const images = (entry.parts ?? []).filter((part) => part.type === 'image_url');
  return (
    <div
      className="msg u"
      style={{ maxWidth: '80%', gap: 4, transform: `translateY(${offset}px)` }}
    >
      <div className="meta" style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 14, fontWeight: 500, color: 'var(--faint)' }}>
        <Waypoints className="ic" style={{ width: 12, height: 12, color: 'rgb(var(--c-accent))' }} aria-hidden="true" />
        <span>You</span>
      </div>
      {images.length > 0 ? (
        <div className="ufiles">
          {images.map((image, index) => (
            <img
              key={index}
              src={image.type === 'image_url' ? renderableRefUrl(image.image_url.url) : ''}
              alt="Steered image"
              style={{ maxHeight: 160, maxWidth: '100%', borderRadius: 'var(--r-lg)', border: '1px solid var(--line)', objectFit: 'contain' }}
            />
          ))}
        </div>
      ) : null}
      {entry.text.trim() ? (
        <div className="ub" style={{ width: '100%', borderRadius: 'var(--r-lg) var(--r-lg) 4px var(--r-lg)', borderColor: 'transparent', background: 'var(--c-accent-soft)' }}>
          <Md content={entry.text} breakLines />
        </div>
      ) : null}
    </div>
  );
}


function CollapsePanel({
  open,
  children,
  className,
}: {
  open: boolean;
  children: import('react').ReactNode;
  className?: string;
}) {
  const [contentMounted, setContentMounted] = useState(open);
  if (open && !contentMounted) setContentMounted(true);
  useEffect(() => {
    if (open) return;
    const timer = window.setTimeout(() => setContentMounted(false), 330);
    return () => window.clearTimeout(timer);
  }, [open]);

  return (
    <div
      className={cx('col', !open && 'shut', className)}
      aria-hidden={!open}
    >
      <div className="col-in">
        {contentMounted ? children : null}
      </div>
    </div>
  );
}

type ReactScrollEvent = Parameters<NonNullable<import('react').HTMLAttributes<HTMLDivElement>['onScroll']>>[0];

const PANEL_BOTTOM_SNAP = 48;

function usePanelFollowScroll(open: boolean) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const followRef = useRef(true);

  useEffect(() => {
    if (!open) return;
    const onIntent = (event: Event) => {
      const box = scrollRef.current;
      const target = event.target instanceof Element ? event.target : null;
      if (!box || !target || !box.contains(target)) return;
      let upward = false;
      if (event instanceof WheelEvent) upward = event.deltaY < 0;
      else if (event instanceof TouchEvent) upward = true;
      else if (event instanceof KeyboardEvent && ['ArrowUp', 'PageUp', 'Home'].includes(event.key)) upward = true;
      if (upward) followRef.current = false;
    };
    document.addEventListener('wheel', onIntent, { capture: true, passive: true });
    document.addEventListener('touchmove', onIntent, { capture: true, passive: true });
    document.addEventListener('keydown', onIntent, { capture: true });
    return () => {
      document.removeEventListener('wheel', onIntent, { capture: true });
      document.removeEventListener('touchmove', onIntent, { capture: true });
      document.removeEventListener('keydown', onIntent, { capture: true });
    };
  }, [open]);

  
  const onScroll = useCallback((event: ReactScrollEvent) => {
    if (followRef.current) return;
    const box = event.currentTarget;
    followRef.current = box.scrollHeight - box.scrollTop - box.clientHeight < PANEL_BOTTOM_SNAP;
  }, []);

  
  const scrollToBottom = useCallback(() => {
    const box = scrollRef.current;
    if (box && followRef.current) box.scrollTop = box.scrollHeight;
  }, []);

  
  const pushedOpenRef = useRef(false);
  useEffect(() => {
    if (!open) {
      pushedOpenRef.current = false;
      return;
    }
    if (pushedOpenRef.current) return;
    pushedOpenRef.current = true;
    followRef.current = true;
    const box = scrollRef.current;
    if (!box) return;
    box.scrollTop = box.scrollHeight;
    const scroller = box.closest('.chat-scroll');
    if (!(scroller instanceof HTMLElement)) return;
    const max = parseFloat(getComputedStyle(box).maxHeight);
    const grow = Number.isFinite(max) ? Math.min(box.scrollHeight, max) : box.scrollHeight;
    const spill = box.getBoundingClientRect().top + grow - scroller.getBoundingClientRect().bottom;
    if (spill > 0) scroller.scrollTop += Math.min(spill, grow);
  }, [open]);

  return { scrollRef, onScroll, scrollToBottom };
}


const REASON_CHUNK_LINES = 18;

function chunkReasoningText(text: string): string[] {
  if (!text) return [];
  const chunks: string[] = [];
  let start = 0;
  let lineCount = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '\n') {
      lineCount += 1;
      if (lineCount >= REASON_CHUNK_LINES) {
        chunks.push(text.slice(start, i + 1));
        start = i + 1;
        lineCount = 0;
      }
    }
  }
  if (start < text.length) chunks.push(text.slice(start));
  return chunks;
}


const ReasonChunk = memo(function ReasonChunk({ text }: { text: string }) {
  let breaks = 0;
  for (let i = 0; i < text.length; i += 1) if (text[i] === '\n') breaks += 1;
  const lines = Math.max(1, breaks + (text.endsWith('\n') ? 0 : 1));
  return (
    <div
      className="reason-chunk"
      style={{ containIntrinsicSize: `auto ${Math.max(lines, 1) * 21}px` } as React.CSSProperties}
    >
      {text}
    </div>
  );
});


function ReasoningLoop({ live }: { live: boolean }) {
  return (
    <span
      className={cx('reasoning-loop', !live && 'is-idle')}
      aria-hidden="true"
      dangerouslySetInnerHTML={{ __html: brandReasoningLoopSvg }}
    />
  );
}

function ReasoningBlock({
  turnId,
  segmentId,
  text,
  live,
  keepOpen,
  showCat,
  onDelete,
}: {
  turnId: string;
  
  segmentId: string;
  text: string;
  
  live: boolean;
  
  keepOpen?: boolean;
  
  showCat: boolean;
  
  onDelete?: () => void;
}) {
  
  const disclosureKey = `${turnId}:${segmentId}`;
  const pinned = useStore((state) => state.reasoningOpen[disclosureKey]);
  const setReasoningOpen = useStore((state) => state.setReasoningOpen);
  const open = reasoningDisclosureOpen(pinned, live, keepOpen === true);
  const chunks = useMemo(() => chunkReasoningText(text), [text]);
  
  const { scrollRef, onScroll, scrollToBottom } = usePanelFollowScroll(open);

  useEffect(() => {
    if (!open) return;
    scrollToBottom();
  }, [text, open, scrollToBottom]);

  return (
    <div className="rs-row" style={{ width: '100%' }}>
      <div style={{ display: 'flex', width: '100%', alignItems: 'center', gap: 4 }}>
        <button
          type="button"
          onClick={() => setReasoningOpen(disclosureKey, !open)}
          aria-expanded={open}
          style={{ display: 'flex', minWidth: 0, flex: 1, alignItems: 'center', gap: 10, textAlign: 'left', background: 'none', border: 0, padding: 0, color: 'inherit' }}
        >
          {showCat ? (
            <img
              src={live ? brandLoadingSvgUrl : brandCatSvgUrl}
              alt=""
              draggable={false}
              width={56}
              height={56}
              style={{ width: 56, height: 56, flexShrink: 0, userSelect: 'none' }}
            />
          ) : null}
          <span style={{ display: 'flex', minWidth: 0, flex: 1, alignItems: 'center', gap: 6, fontSize: 12, fontWeight: 500, color: 'var(--muted)' }}>
            <ReasoningLoop live={live} />
            {live ? 'Thinking…' : 'Reasoning'}
          </span>
          <ChevronDown
            className="chev rs-chev"
            style={{ width: 14, height: 14, flexShrink: 0, color: 'var(--faint)', transition: 'opacity .2s, transform .2s', transform: open ? undefined : 'rotate(-90deg)', opacity: open ? 1 : undefined }}
            aria-hidden="true"
          />
        </button>
        {}
        {onDelete ? (
          <Tip label="Delete this reasoning (keeps the output)" align="end">
            <button
              type="button"
              onClick={onDelete}
              aria-label="Delete this reasoning"
              className="ib sm rs-del"
              style={{ flexShrink: 0, color: 'var(--faint)' }}
            >
              <Trash2 className="ic" aria-hidden="true" />
            </button>
          </Tip>
        ) : null}
      </div>

      <CollapsePanel open={open} className="rs-panel">
        <div
          ref={scrollRef}
          onScroll={onScroll}
          className="inner-scroll"
          style={{ whiteSpace: 'pre-wrap', fontSize: 13, color: 'var(--muted)', maxHeight: 224, overflowY: 'auto', paddingRight: 4 }}
        >
          {chunks.map((chunk, index) => (
            <ReasonChunk key={index} text={chunk} />
          ))}
        </div>
      </CollapsePanel>
    </div>
  );
}



function parseCompactionSections(text: string): { title: string; items: string[] }[] {
  const out: { title: string; items: string[] }[] = [];
  let current: { title: string; items: string[] } | null = null;
  const ensure = () => {
    if (!current) {
      current = { title: 'Summary', items: [] };
      out.push(current);
    }
    return current;
  };
  for (const line of text.split(/\r?\n/)) {
    const heading = line.match(/^#{1,4}\s+(.+?)\s*$/);
    if (heading) {
      current = { title: heading[1], items: [] };
      out.push(current);
      continue;
    }
    const bullet = line.match(/^\s*(?:[-*•]|\d+\.)\s+(.+?)\s*$/);
    if (bullet) {
      ensure().items.push(bullet[1]);
      continue;
    }
    const trimmed = line.trim();
    if (!trimmed) continue;
    const section = ensure();
    if (section.items.length && /^\s{2,}/.test(line)) section.items[section.items.length - 1] += ` ${trimmed}`;
    else section.items.push(trimmed);
  }
  return out.filter((section) => section.items.length);
}


const compactionPlain = (text: string) => text.replace(/`([^`]+)`/g, '$1').replace(/\*\*([^*]+)\*\*/g, '$1');


function compactionLeadIn(raw: string): { label: string; rest: string } | null {
  const match = raw.match(/^([A-Z][^:"`]{1,44}):\s+/);
  if (!match) return null;
  return { label: match[1], rest: raw.slice(match[0].length) };
}

const SECTION_NUM_FILLER = 2;


function CompactionItem({ raw, caret, live }: { raw: string; caret?: boolean; live?: boolean }) {
  const [clamped, setClamped] = useState(raw.length > 230);
  useEffect(() => {
    if (!live) setClamped(raw.length > 230);
  }, [live, raw.length]);
  const lead = compactionLeadIn(raw);
  const text = lead ? lead.rest : raw;
  return (
    <li className="cp-item" data-clamped={clamped || undefined}>
      <div className="cp-item-text">
        {lead ? <span className="cp-lead-in">{lead.label}</span> : null}
        {text.split(/(`[^`]+`|\*\*[^*]+\*\*)/g).map((part, i) => {
          if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
            return <code key={i}>{part.slice(1, -1)}</code>;
          }
          if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
            return <strong key={i}>{part.slice(2, -2)}</strong>;
          }
          return <span key={i}>{part}</span>;
        })}
        {caret ? <LiveCaret /> : null}
      </div>
      {raw.length > 230 ? (
        <button type="button" className="cp-more" aria-expanded={!clamped} onClick={() => setClamped((value) => !value)}>
          {clamped ? 'Show more' : 'Show less'}
        </button>
      ) : null}
    </li>
  );
}


function CompactionMarker() {
  return (
    <div className="cp-marker" aria-hidden="true">
      <span>
        <i />
        Context compacted
      </span>
    </div>
  );
}

const CompactionTileIcon = Archive;


function CompactionHead({
  title,
  sub,
  meta,
  live,
  onCopy,
  onDelete,
  onDeleteLabel,
  open,
  onToggle,
  headerId,
  bodyId,
}: {
  title: string;
  sub: string;
  meta?: { covered: number; replacedTokens: number; trigger: string; checkpointIndex?: number; nextCheckpoint?: number };
  live?: boolean;
  onCopy?: () => void;
  onDelete?: () => void;
  onDeleteLabel?: string;
  open: boolean;
  onToggle: () => void;
  headerId: string;
  bodyId: string;
}) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    if (!onCopy) return;
    onCopy();
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  };
  return (
    <header className="cp-head">
      <button type="button" className="cp-toggle" onClick={onToggle} aria-expanded={open} aria-controls={bodyId} id={headerId}>
        <span className="cp-ico" aria-hidden="true">
          {live ? <Loader2 className="ic spin" /> : <CompactionTileIcon className="ic" />}
        </span>
        <span className="cp-titles">
          <span className="cp-title">{title}</span>
          <span className="cp-sub">{sub}</span>
        </span>
        {meta ? (
          <span className="cp-chips">
            {meta.replacedTokens > 0 ? (
              <span className="cp-chip accent">
                <b>~{Math.round(meta.replacedTokens / 1000)}k</b> tok
              </span>
            ) : null}
            <span className="cp-chip">
              <b>{meta.covered}</b> turns
            </span>
            <span className="cp-chip">{meta.trigger}</span>
          </span>
        ) : null}
      </button>
      <div className="cp-actions">
        {onCopy ? (
          <button type="button" className="ib sm" onClick={copy} aria-label={copied ? 'Summary copied' : 'Copy summary'}>
            {copied ? <Check className="ic" style={{ color: 'rgb(var(--c-ok))' }} aria-hidden="true" /> : <Copy className="ic" aria-hidden="true" />}
          </button>
        ) : null}
        {onDelete ? (
          <button type="button" className="ib sm cp-danger" onClick={onDelete} aria-label={onDeleteLabel ?? 'Delete checkpoint'}>
            <Trash2 className="ic" aria-hidden="true" />
          </button>
        ) : null}
        <button type="button" className="ib sm" tabIndex={-1} aria-hidden="true" onClick={onToggle}>
          <ChevronDown className="chev" aria-hidden="true" />
        </button>
      </div>
    </header>
  );
}


// Top-of-thread CompactionPeek/CompactionBlock removed; CompactionCard is the single mid-session format.


function CompactionSections({ sections, live }: { sections: { title: string; items: string[] }[]; live?: boolean }) {
  const [collapsed, setCollapsed] = useState<Record<number, boolean>>({});
  return (
    <div className="cp-scroll">
      {sections.map((section, index) => {
        const isCollapsed = collapsed[index] ?? false;
        return (
          <section key={`${section.title}:${index}`} className="cp-sec" data-collapsed={isCollapsed || undefined}>
            <button
              type="button"
              className="cp-sec-head"
              aria-expanded={!isCollapsed}
              onClick={() => setCollapsed((state) => ({ ...state, [index]: !isCollapsed }))}
            >
              <span className="cp-sec-num">{String(index + 1).padStart(SECTION_NUM_FILLER, '0')}</span>
              <span className="cp-sec-title">{compactionPlain(section.title)}</span>
              <span className="cp-sec-count">{section.items.length}</span>
              <ChevronDown className="chev cp-sec-chev" aria-hidden="true" />
            </button>
            <div className={cx('col', isCollapsed && 'shut')} aria-hidden={isCollapsed}>
              <div className="col-in">
                <ul className="cp-sec-list">
                  {section.items.map((item, itemIndex) => (
                    <CompactionItem
                      key={itemIndex}
                      raw={item}
                      caret={live && index === sections.length - 1 && itemIndex === section.items.length - 1}
                      live={live}
                    />
                  ))}
                </ul>
              </div>
            </div>
          </section>
        );
      })}
    </div>
  );
}


function useCompactionSections(summary: string) {
  return useMemo(() => parseCompactionSections(summary), [summary]);
}





const RUN_TOOL_VERB: Record<string, string> = {
  read_file: 'Reading',
  read_all: 'Reading',
  list: 'Reading',
  glob: 'Searching',
  grep: 'Searching',
  search: 'Searching',
  write: 'Writing',
  run: 'Running',
  test_run: 'Running tests',
  git: 'Using git',
  render_visual: 'Rendering',
  vision: 'Viewing',
  image: 'Generating image',
  image_models: 'Listing image models',
};


const RUN_WRITE_TOOLS = new Set(['write', 'overwrite', 'edit_file', 'multi_edit', 'edit_lines', 'edit_between', 'insert_at_line', 'rename', 'move', 'copy', 'delete', 'apply_patch', 'layout_edit', 'undo']);


const RF_PEEK_TOP = 96;


const RUN_EXEC_TOOLS = new Set(['run', 'git', 'test_run', 'typecheck', 'exec', 'bash', 'shell', 'terminal']);


const RUN_TAIL_STEP_LIMIT = 25;
const RUN_RIBBON_MAX_ROWS = 2;


function CompactionStepRow({ segment }: { segment: Extract<TurnSegment, { type: 'compaction' }> }) {
  const [open, setOpen] = useState(false);
  const from = formatTokenCount(segment.beforeTokens);
  const to = formatTokenCount(segment.afterTokens);
  const turns = segment.coveredTurns;
  return (
    <div className="w-full min-w-0">
      <button
        type="button"
        className="tc-pill compact"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        disabled={!segment.summary}
        style={{ cursor: segment.summary ? 'pointer' : 'default' }}
      >
        <span className="tc-dot" data-status="ok" aria-hidden="true" />
        <span className="tc-name">compact</span>
        <span className="tc-sum">
          {`Context auto-compacted (~${from} → ~${to} tok · ${turns} turn${turns === 1 ? '' : 's'} summarized)`}
        </span>
      </button>
      {open && segment.summary ? (
        <div className="tc-body">
          <pre className="tc-pre">{segment.summary}</pre>
        </div>
      ) : null}
    </div>
  );
}


function formatTokenCount(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0';
  if (tokens >= 1_000_000) return `${Number((tokens / 1_000_000).toFixed(1))}M`;
  if (tokens >= 1000) return `${Math.round(tokens / 1000)}k`;
  return String(Math.round(tokens));
}


function runToolStatus(segment: Extract<TurnSegment, { type: 'tool' }>, running: boolean): 'run' | 'ok' | 'err' {
  if (segment.ok === true) return 'ok';
  if (segment.ok === false) return 'err';
  return running ? 'run' : 'ok';
}


function PendingToolRow({
  name,
  target,
  bytes,
}: {
  name: string;
  target?: string;
  bytes?: number;
}) {
  const displayName = formatToolDisplayName(name);
  return (
    <div className="call pending w-full">
      <Loader2 className="ic spin" aria-hidden="true" />
      <span className="cn">{displayName}</span>
      {bytes !== undefined && bytes > 0 ? (
        <span className="sz">{formatByteSize(bytes)}</span>
      ) : null}
      <span className="tg">{target ? `'${target}'` : 'Preparing tool call…'}</span>
      <span className="tag pending-tag">calling</span>
    </div>
  );
}



type PillRowish =
  | { kind: 'activity'; segment: Extract<TurnSegment, { type: 'tool' | 'reasoning' }> }
  | { kind: 'interm'; segment: Extract<TurnSegment, { type: 'text' }> }
  | { kind: 'steer'; segment: Extract<TurnSegment, { type: 'steer' }> }
  | { kind: 'compaction'; segment: Extract<TurnSegment, { type: 'compaction' }> };


type PillPhase = {
  key: string;
  say: { kind: 'text' | 'reasoning'; segment: TurnSegment } | null;
  items: PillRowish[];
};


function buildPhases(activity: PillRowish[]): PillPhase[] {
  const phases: PillPhase[] = [];
  let current: PillPhase | null = null;
  activity.forEach((row, index) => {
    if (row.kind === 'interm' || (row.kind === 'activity' && row.segment.type === 'reasoning')) {
      const say = {
        kind: row.kind === 'interm' ? ('text' as const) : ('reasoning' as const),
        segment: row.segment as TurnSegment,
      };
      current = { key: `ph-${row.segment.id ?? index}`, say, items: [] };
      phases.push(current);
      return;
    }
    if (!current) {
      current = { key: `ph-${row.segment.id ?? index}`, say: null, items: [] };
      phases.push(current);
    }
    current.items.push(row);
  });
  return phases;
}


const CallRow = memo(function CallRow({
  row,
  running,
  workspaceName,
}: {
  row: PillRowish;
  running: boolean;
  workspaceName: string | null;
}) {
  const [open, setOpen] = useState(false);
  if (row.kind === 'steer') {
    return (
      <div className="call steer w-full">
        <Waypoints className="ic" aria-hidden="true" />
        <span className="tg">{row.segment.text}</span>
        <span className="tag">steer</span>
      </div>
    );
  }
  const segment = row.segment as Extract<TurnSegment, { type: 'tool' }>;
  const st = runToolStatus(segment, running);
  const meta = getToolSegmentMeta(segment);
  const target = resolveToolDisplayTarget(segment, workspaceName);
  const stat = meta.lineStat;
  const bytes = meta.payloadBytes;
  const hasBody = segment.args !== undefined || segment.summary !== undefined || segment.diff !== undefined;
  const progressLine = running && st === 'run' && segment.summary === undefined ? segment.progress : null;
  const StatusIcon = toolStatusIcon(segment.toolName);
  const displayToolName = formatToolDisplayName(segment.toolName);
  const displayArgs = segment.args ? formatToolArgsForDisplay(segment.args) : undefined;
  return (
    <div
      className="w-full"
      style={running ? undefined : { contentVisibility: 'auto', containIntrinsicSize: 'auto 34px' }}
    >
      <button
        type="button"
        className={cx('call', `s-${st}`, hasBody && 'clickable', 'w-full')}
        onClick={hasBody ? () => setOpen((value) => !value) : undefined}
        aria-expanded={hasBody ? open : undefined}
        data-tip={hasBody ? 'Show input & output' : undefined}
      >
        {st === 'run' ? (
          <Loader2 className="ic spin" aria-hidden="true" />
        ) : st === 'err' ? (
          <CircleAlert className="ic st-e" aria-hidden="true" />
        ) : (
          <StatusIcon className="ic" aria-hidden="true" />
        )}
        <span className="cn">{displayToolName}</span>
        {bytes > 0 ? <span className="sz">{formatByteSize(bytes)}</span> : null}
        <span className="tg">{target ? `'${target}'` : segment.serverName ?? ''}</span>
        {progressLine ? <span className="tag">{progressLine.slice(0, 60)}</span> : null}
        {stat && (stat.added > 0 || stat.removed > 0) ? (
          <span className="dd">
            {stat.added > 0 ? <em className="p">+{stat.added}</em> : null}
            {stat.added > 0 && stat.removed > 0 ? ' ' : null}
            {stat.removed > 0 ? <em className="m">-{stat.removed}</em> : null}
          </span>
        ) : null}
      </button>
      {segment.toolName.startsWith('browser_') && st !== 'err' && segment.ok !== false ? (
        <button
          type="button"
          className="btn xs"
          style={{ marginTop: -2, marginBottom: 4, marginLeft: 24, fontSize: 10.5, fontFamily: 'var(--f-mono)', borderColor: 'rgb(var(--c-accent) / 0.4)', color: 'rgb(var(--c-accent))' }}
          onClick={(event) => {
            event.stopPropagation();
            openBrowserPanelOnce(undefined, useStore.getState().activeId ?? undefined);
          }}
        >
          ▶ Open Live Browser Panel
        </button>
      ) : null}
      <CollapsePanel
        open={open}
        className="tc-panel"
      >
        {displayArgs ? (
          <p style={{ overflowWrap: 'break-word', fontFamily: 'var(--f-mono)', fontSize: 10.5, color: 'var(--faint)', maxHeight: 224, overflowY: 'auto', minWidth: 0, width: '100%', margin: 0 }}>
            {displayArgs.length > 300 ? `${displayArgs.slice(0, 300)}...` : displayArgs}
          </p>
        ) : null}
        {segment.summary !== undefined ? (
          <p className="inner-scroll" style={{ marginTop: 6, maxHeight: 224, minWidth: 0, overflowY: 'auto', whiteSpace: 'pre-wrap', fontSize: 12.5, color: 'var(--muted)', margin: 0 }}>
            {segment.summary || '(empty result)'}
          </p>
        ) : null}
        {segment.diff ? <DiffBlock diff={segment.diff} /> : null}
        <PreviewButton args={segment.args} />
      </CollapsePanel>
    </div>
  );
});


function RunAskBox({ request }: { request: AgentPermissionRequest }) {
  const resolvePermissionRequest = useStore((state) => state.resolvePermissionRequest);
  const [deciding, setDeciding] = useState(false);
  
  const [rejecting, setRejecting] = useState(false);
  const decidingNow = async (approve: boolean, remember: boolean, reason?: string) => {
    if (deciding) return;
    setDeciding(true);
    try {
      await resolvePermissionRequest(request.id, approve, remember, reason);
    } finally {
      setDeciding(false);
    }
  };
  const skill = request.skill;
  return (
    <div className="ask" data-waiting-permission={request.id}>
      <ShieldAlert className="ic" aria-hidden="true" />
      <div className="min0">
        {skill ? (
          <>
            <b>
              Moriko wants to load the skill{' '}
              <span style={{ fontFamily: 'var(--f-mono)' }}>{skill.name}</span>
            </b>
            <span style={{ color: 'rgb(var(--c-ink) / 0.75)' }}>{skill.description}</span>
            <code>{skill.scope} · {skill.dir}</code>
            <span>Without a decision, this is automatically denied after 2 minutes.</span>
          </>
        ) : (
          <>
            <b>
              Moriko wants to{' '}
              {request.command ? 'run a command' : request.paths.length ? 'access outside the workspace' : `use ${formatToolDisplayName(request.tool)}`}
            </b>
            {request.command ? (
              <code>{request.command}</code>
            ) : request.paths.length ? (
              <code>{request.paths.join(' · ')}</code>
            ) : null}
            <span>Without a decision, this is automatically denied after 2 minutes.</span>
          </>
        )}
        {rejecting ? (
          <PermissionRejectPanel
            busy={deciding}
            onCancel={() => setRejecting(false)}
            onSubmit={(reason) => void decidingNow(false, false, reason)}
          />
        ) : null}
      </div>
      {rejecting ? null : (
        <div className="ask-a">
          {skill ? (
            <>
              <button type="button" className="btn danger sm" onClick={() => setRejecting(true)} disabled={deciding}>
                Reject
              </button>
              <button type="button" className="btn primary sm" onClick={() => void decidingNow(true, false)} disabled={deciding}>
                Accept
              </button>
              <button
                type="button"
                className="btn sm"
                style={{ borderColor: 'rgb(var(--c-accent) / 0.4)', background: 'var(--c-accent-soft)', color: 'rgb(var(--c-ink))' }}
                onClick={() => void decidingNow(true, true)}
                disabled={deciding}
              >
                Accept for this session
              </button>
            </>
          ) : (
            <>
              <button type="button" className="btn danger sm" onClick={() => void decidingNow(false, false)} disabled={deciding}>
                Deny
              </button>
              <button type="button" className="btn primary sm" onClick={() => void decidingNow(true, false)} disabled={deciding}>
                Allow once
              </button>
              <button
                type="button"
                className="btn sm"
                style={{ borderColor: 'rgb(var(--c-accent) / 0.4)', background: 'var(--c-accent-soft)', color: 'rgb(var(--c-ink))' }}
                onClick={() => void decidingNow(true, true)}
                disabled={deciding}
              >
                Allow for this session
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}


function PxSpin() {
  return (
    <span className="pxspin" aria-hidden="true">
      <i /><i /><i /><i />
      <i /><i /><i /><i />
      <i className="core" />
    </span>
  );
}


const RotatingActivityWord = memo(function RotatingActivityWord({
  running,
}: {
  running: boolean;
}) {
  const [wordIndex, setWordIndex] = useState(0);
  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => setWordIndex((value) => value + 1), 2000);
    return () => window.clearInterval(timer);
  }, [running]);
  return <>{ACTIVITY_WORDS[wordIndex % ACTIVITY_WORDS.length]}</>;
});

const RunPill = memo(function RunPill({
  activity,
  running,
  turnId,
  processingMs,
  stopped,
  onClearReasoning,
  onFullscreenVisual,
  suppressVisual,
  supersededVisualSegments,
  waitingPermission,
  reasoningKeepOpen,
  building,
  inFlightTool,
}: {
  activity: PillRowish[];
  running: boolean;
  turnId: string;
  
  reasoningKeepOpen?: boolean;
  
  processingMs?: number;
  
  stopped?: boolean;
  onClearReasoning: (turnId: string) => void;
  onFullscreenVisual: (visual: VisualSpec) => void;
  
  suppressVisual?: { toolCallId?: string } | null;
  
  supersededVisualSegments?: Set<TurnSegment>;
  
  waitingPermission?: AgentPermissionRequest | null;
  
  building?: Turn['building'];
  
  inFlightTool?: Turn['inFlightTool'];
  }) {
  const [open, setOpen] = useState(running);
  
  useEffect(() => {
    if (running) setOpen(true);
  }, [running]);
  const [contentMounted, setContentMounted] = useState(running);
  
  const { scrollRef, onScroll, scrollToBottom } = usePanelFollowScroll(open);
  
  const buildingNow = running && building !== undefined && building.tools.length > 0 ? building : null;
  const pendingTools: Array<{ index?: number; name: string; bytes: number; target?: string }> = (() => {
    if (!running) return [];
    if (buildingNow) return buildingNow.tools;
    if (inFlightTool && inFlightTool.status === 'streaming') {
      return [{ name: inFlightTool.name, bytes: 0 }];
    }
    return [];
  })();
  const canExpand = activity.length > 0 || pendingTools.length > 0 || (running && inFlightTool !== undefined);
  
  const waiting = Boolean(waitingPermission);

  {}
  const toolRows = useMemo(
    () =>
      activity.filter((row) => row.kind === 'activity' && row.segment.type === 'tool') as Array<{
        kind: 'activity';
        segment: Extract<TurnSegment, { type: 'tool' }>;
      }>,
    [activity],
  );
  const callCount = toolRows.length;
  const added = toolRows.reduce((sum, row) => sum + (row.segment.diffstat?.added ?? 0), 0);
  const removed = toolRows.reduce((sum, row) => sum + (row.segment.diffstat?.removed ?? 0), 0);

  {}
  const currentTool = (() => {
    for (let i = toolRows.length - 1; i >= 0; i--) {
      if (toolRows[i].segment.ok === undefined) return toolRows[i].segment;
    }
    return null;
  })();
  const errCount = toolRows.filter((row) => row.segment.ok === false).length;
  const pendingHead = !currentTool && pendingTools.length > 0 ? pendingTools[pendingTools.length - 1] : null;
  const headWord: React.ReactNode = currentTool
    ? (RUN_TOOL_VERB[currentTool.toolName] ?? formatToolDisplayName(currentTool.toolName))
    : pendingHead
      ? 'Calling'
      : (inFlightTool && running ? 'Calling' : <RotatingActivityWord running={running} />);
  const headTarget = currentTool
    ? getToolSegmentMeta(currentTool).runTarget
    : pendingHead
      ? (pendingTools.length > 1
          ? pendingTools.map((tool) => formatToolDisplayName(tool.name)).join(', ')
          : (pendingHead.target
              ? `${formatToolDisplayName(pendingHead.name)} · ${pendingHead.target}`
              : formatToolDisplayName(pendingHead.name)))
      : (inFlightTool && running ? formatToolDisplayName(inFlightTool.name) : '');
  const durLabel = typeof processingMs === 'number' && processingMs >= 0
    ? `${(processingMs / 1000).toFixed(1)}s`
    : null;
  const doneLabel: React.ReactNode = !running && callCount > 0
    ? `${stopped ? 'Stopped after' : 'Worked for'}${durLabel ? ` ${durLabel}` : ''}${errCount ? ` · ${errCount} error${errCount === 1 ? '' : 's'} recovered` : ''}`
    : ACTIVITY_WORDS[0];
  
  const compactCount = activity.filter((row) => row.kind === 'compaction').length;
  const compactMarker = compactCount > 0
    ? ` · ${compactCount === 1 ? '1 compaction' : `${compactCount} compactions`}`
    : '';

  {}
  const workspaceName = useStore(
    (state) => state.agentWorkspaces.find((entry) => entry.id === state.activeAgentWorkspaceId)?.label ?? null,
  );
  const openDiffPanel = useStore((state) => state.openDiffPanel);
  
  const filesRef = useRef<HTMLDivElement | null>(null);
  const [filesOpen, setFilesOpen] = useState(false);
  const [filesHidden, setFilesHidden] = useState(0);
  
  const runFiles = useMemo(
    () =>
      toolRows
        .map((row) => {
          const meta = getToolSegmentMeta(row.segment);
          const stat = meta.lineStat;
          if (!stat || (!stat.added && !stat.removed)) return null;
          const target = meta.runTarget;
          if (!target) return null;
          return {
            key: row.segment.toolCallId ?? `f-${target}`,
            path: target,
            add: stat.added,
            del: stat.removed,
          };
        })
        .filter((file): file is NonNullable<typeof file> => file !== null),
    [toolRows],
  );

  useLayoutEffect(() => {
    if (filesOpen) {
      setFilesHidden(0);
      return;
    }
    const box = filesRef.current;
    if (!box) return;
    const measure = () => {
      let hidden = 0;
      box.querySelectorAll<HTMLElement>(':scope > .fchip').forEach((chip) => {
        if (chip.offsetTop >= RF_PEEK_TOP) hidden++;
      });
      setFilesHidden(hidden);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(box);
    return () => ro.disconnect();
  }, [filesOpen, runFiles.length, running, waiting]);

  
  const phases = useMemo(() => buildPhases(activity), [activity]);
  const [showAllSteps, setShowAllSteps] = useState(false);
  const { visiblePhases, hiddenStepCount } = useMemo(() => {
    let totalItems = 0;
    for (const phase of phases) totalItems += Math.max(1, phase.items.length);
    if (showAllSteps || totalItems <= RUN_TAIL_STEP_LIMIT) {
      return { visiblePhases: phases, hiddenStepCount: 0 };
    }
    let keptItems = 0;
    let startIdx = phases.length - 1;
    for (let i = phases.length - 1; i >= 0; i -= 1) {
      keptItems += Math.max(1, phases[i].items.length);
      startIdx = i;
      if (keptItems >= RUN_TAIL_STEP_LIMIT) break;
    }
    let hidden = 0;
    for (let i = 0; i < startIdx; i += 1) {
      hidden += Math.max(1, phases[i].items.length);
    }
    return { visiblePhases: phases.slice(startIdx), hiddenStepCount: hidden };
  }, [phases, showAllSteps]);

  
  const executingSegment = (() => {
    if (!running) return null;
    for (let i = phases.length - 1; i >= 0; i--) {
      const tools = phases[i].items
        .filter((row) => row.kind === 'activity' && row.segment.type === 'tool')
        .map((row) => row.segment as Extract<TurnSegment, { type: 'tool' }>);
      const openTool = [...tools].reverse().find((tool) => tool.summary === undefined);
      if (openTool) return openTool;
    }
    return null;
  })();
  
  const livePendingTools: Array<{ index?: number; name: string; bytes?: number; target?: string }> = (() => {
    if (!running || executingSegment) return [];
    if (pendingTools.length > 0) return pendingTools;
    if (inFlightTool) return [{ name: inFlightTool.name }];
    return [];
  })();

  {}
  
  const ribbonRef = useRef<HTMLDivElement | null>(null);
  const [ribbonWidth, setRibbonWidth] = useState(0);

  useLayoutEffect(() => {
    const el = ribbonRef.current;
    if (!el) return;
    const measure = () => {
      const style = getComputedStyle(el);
      const padL = parseFloat(style.paddingLeft) || 0;
      const padR = parseFloat(style.paddingRight) || 0;
      const next = Math.max(0, Math.floor(el.clientWidth - padL - padR));
      setRibbonWidth((prev) => (prev === next ? prev : next));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [activity.length > 0 || running]);

  type RibbonCell = { separator: true; key: string; label?: string } | { cell: React.ReactNode; key: string };
  const { ribbonCells, hiddenRibbonCount } = useMemo(() => {
    const GAP = 3;
    const rowWidth = Math.max(120, (ribbonWidth > 0 ? ribbonWidth : 640) - 4);
    const pendingCount = livePendingTools.length;

    const itemWidth = (row: PillRowish): number => {
      if (row.kind === 'activity' && row.segment.type === 'tool') return 8;
      if (row.kind === 'steer') return 13;
      return 7;
    };
    const isSeparatorRow = (row: PillRowish): boolean =>
      !(row.kind === 'activity' && row.segment.type === 'tool') && row.kind !== 'steer';

    const fitsInMaxRows = (offset: number): boolean => {
      let rowNum = 1;
      let x = 0;
      const push = (w: number): boolean => {
        if (x === 0) {
          x = w;
          return true;
        }
        if (x + GAP + w <= rowWidth) {
          x += GAP + w;
          return true;
        }
        rowNum += 1;
        x = w;
        return rowNum <= RUN_RIBBON_MAX_ROWS;
      };

      if (offset > 0) {
        const digits = String(offset).length;
        const badgeW = 18 + digits * 6.5 + 2;
        if (!push(badgeW)) return false;
      }
      for (let i = offset; i < activity.length; i += 1) {
        const relIndex = i - offset;
        const entry = activity[i];
        if (relIndex === 0 && isSeparatorRow(entry)) continue;
        if (!push(itemWidth(entry))) return false;
      }
      for (let p = 0; p < pendingCount; p += 1) {
        if (!push(8)) return false;
      }
      if (running && !push(2)) return false;
      return rowNum <= RUN_RIBBON_MAX_ROWS;
    };

    let startOffset = 0;
    if (!fitsInMaxRows(0)) {
      let lo = 1;
      let hi = activity.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (fitsInMaxRows(mid)) hi = mid;
        else lo = mid + 1;
      }
      startOffset = lo;
    }

    const slice = startOffset > 0 ? activity.slice(startOffset) : activity;
    const cells: RibbonCell[] = slice.flatMap((row, relIndex): RibbonCell[] => {
      const index = startOffset + relIndex;
      const key = `rc-${index}`;
      if (row.kind === 'activity' && row.segment.type === 'tool') {
        const st = waiting && row.segment.ok === undefined ? 'wait' : runToolStatus(row.segment, running);
        const kindCls = RUN_WRITE_TOOLS.has(row.segment.toolName)
          ? 'k-w'
          : RUN_EXEC_TOOLS.has(row.segment.toolName)
            ? 'k-x'
            : 'k-r';
        const fresh = running && st !== 'run' && st !== 'wait' ? ' fresh' : '';
        const target = getToolSegmentMeta(row.segment).runTarget;
        const displayName = formatToolDisplayName(row.segment.toolName);
        return [{
          cell: (
            <Tip label={`${displayName}${target ? ` · ${target}` : ''}`}>
              <button
                type="button"
                tabIndex={-1}
                className={cx('cell', kindCls, `s-${st}`, fresh)}
                aria-label={`${displayName} ${target}`}
              />
            </Tip>
          ),
          key,
        }];
      }
      if (row.kind === 'steer') {
        return [{
          cell: (
            <Tip label={`Steer · ${row.segment.text.slice(0, 60)}`}>
              <button type="button" tabIndex={-1} className="cell k-steer" aria-label="Steer" />
            </Tip>
          ),
          key,
        }];
      }
      if (row.kind === 'interm' || (row.kind === 'activity' && row.segment.type === 'reasoning')) {
        const phaseText = row.segment.type === 'text' || row.segment.type === 'reasoning' ? row.segment.text : '';
        let stepsAfter = 0;
        for (let j = index + 1; j < activity.length; j++) {
          const next = activity[j];
          if (next.kind === 'interm' || (next.kind === 'activity' && next.segment.type === 'reasoning')) break;
          stepsAfter++;
        }
        return [{ separator: true, key, label: `${(phaseText || 'New phase').slice(0, 60)} · ${stepsAfter} step${stepsAfter === 1 ? '' : 's'}` }];
      }
      return [{ separator: true, key }];
    });
    return { ribbonCells: cells, hiddenRibbonCount: startOffset };
  }, [activity, waiting, running, ribbonWidth, livePendingTools.length]);



  if (open && !contentMounted) setContentMounted(true);
  useEffect(() => {
    if (open) return;
    const timer = window.setTimeout(() => setContentMounted(false), 330);
    return () => window.clearTimeout(timer);
  }, [open]);

  const tailSegment = activity[activity.length - 1]?.segment;
  const tailLength =
    tailSegment && (tailSegment.type === 'reasoning' || tailSegment.type === 'text')
      ? tailSegment.text.length
      : 0;

  useEffect(() => {
    if (!open) return;
    scrollToBottom();
  }, [open, activity.length, running, tailLength, scrollToBottom]);


  return (
    <div className="w-full">
      <div className={cx('run', running && 'live', waiting && 'waiting')}>
        <button
          type="button"
          className="run-head"
          onClick={() => setOpen((value) => !value)}
          aria-expanded={open}
          aria-label={open ? 'Collapse this turn’s run panel' : 'Expand this turn’s run panel'}
        >
          {}
          <span className="run-st">
            {running ? (
              waiting
                ? <Hand className="ic st-w" aria-hidden="true" />
                : <PxSpin />
            ) : stopped ? (
              <Square className="ic st-s" aria-hidden="true" />
            ) : errCount ? (
              <AlertTriangle className="ic st-w" aria-hidden="true" />
            ) : (
              <Check className="ic st-ok" aria-hidden="true" />
            )}
          </span>

          {}
          <span className="run-now">
            {running ? (
              waiting ? (
                <b>Waiting for your approval</b>
              ) : (
                <>
                  <b>{headWord}</b>
                  {headTarget ? <> <code>{headTarget}</code></> : null}
                </>
              )
            ) : (
              <b>{doneLabel}{compactMarker}</b>
            )}
          </span>

          {}
          {callCount > 0 || added > 0 || removed > 0 ? (
            <span className="run-meta">
              {callCount > 0 ? (
                <span className="rn">
                  {callCount} step{callCount === 1 ? '' : 's'}
                </span>
              ) : null}
              {added > 0 || removed > 0 ? (
                <span className="rn">
                  {added > 0 ? <em className="p">+{added}</em> : null}
                  {added > 0 && removed > 0 ? ' ' : null}
                  {removed > 0 ? <em className="m">−{removed}</em> : null}
                </span>
              ) : null}
            </span>
          ) : null}

          <ChevronDown
            className="chev"
            style={{ width: 15, height: 15, flexShrink: 0, color: 'var(--faint)', transition: 'transform .2s', transform: open ? undefined : 'rotate(-90deg)' }}
            aria-hidden="true"
          />
        </button>

        {}
        {ribbonCells.length > 0 || running ? (
          <div ref={ribbonRef} className="ribbon">
            {hiddenRibbonCount > 0 ? (
              <span className="tag" style={{ fontSize: 10, padding: '0 5px', marginRight: 2 }} title={`${hiddenRibbonCount} earlier completed activity items folded`}>
                +{hiddenRibbonCount}
              </span>
            ) : null}
            {ribbonCells.map((item, index) =>
              'separator' in item ? (
                index > 0 ? (
                  <Tip key={`rb-sep-${index}`} label={item.label}>
                    <span className="rb-sep" aria-label="Phase separator" />
                  </Tip>
                ) : null
              ) : (
                <span key={item.key}>{item.cell}</span>
              ),
            )}
            {livePendingTools.map((tool, index) => (
              <span
                key={`rb-pend-${tool.index ?? index}-${tool.name}`}
                className="cell pending"
                aria-label={`Preparing ${formatToolDisplayName(tool.name)}`}
              />
            ))}
            {running ? <span className="cell head" aria-hidden="true" /> : null}
          </div>
        ) : null}

        {}
        {waiting && !open ? (
          <p className="run-say keep">Waiting for your approval</p>
        ) : null}

        {}
        {waiting && waitingPermission ? <RunAskBox request={waitingPermission} /> : null}

        {}
        {canExpand ? (
          <div className={cx('col activity-panel', !open && 'shut')} aria-hidden={!open}>
            <div className="col-in">
              {contentMounted ? (
                <div ref={scrollRef} onScroll={onScroll} className="activity-panel-scroll inner-scroll" style={{ maxHeight: 420, overflowY: 'auto', padding: '0 0 4px' }}>
                  {(() => {
                    const isSuppressed = (row: { toolCallId?: string }): boolean =>
                      suppressVisual !== undefined
                      && suppressVisual !== null
                      && row.toolCallId !== undefined
                      && row.toolCallId === suppressVisual.toolCallId;
                    const isSuperseded = (segment: unknown): boolean =>
                      supersededVisualSegments?.has(segment as TurnSegment) ?? false;
                    
                    return (
                      <ol className="phases">
                        {hiddenStepCount > 0 ? (
                          <li className="phs" style={{ padding: '4px 0' }}>
                            <button
                              type="button"
                              className="btn ghost xs"
                              onClick={() => setShowAllSteps(true)}
                              style={{ fontSize: 11, width: '100%', justifyContent: 'center' }}
                            >
                              <ChevronUp className="ic" aria-hidden="true" />
                              Show {hiddenStepCount} earlier completed step{hiddenStepCount === 1 ? '' : 's'}
                            </button>
                          </li>
                        ) : showAllSteps && phases.length > RUN_TAIL_STEP_LIMIT ? (
                          <li className="phs" style={{ padding: '4px 0' }}>
                            <button
                              type="button"
                              className="btn ghost xs"
                              onClick={() => setShowAllSteps(false)}
                              style={{ fontSize: 11, width: '100%', justifyContent: 'center' }}
                            >
                              Fold earlier completed steps
                            </button>
                          </li>
                        ) : null}
                        {visiblePhases.map((phase) => (
                          <li key={phase.key} className="phs">
                            {phase.say ? (
                              phase.say.kind === 'text' ? (
                                <div className="ph-say md-compact">
                                  <StreamText
                                    text={(phase.say.segment as Extract<TurnSegment, { type: 'text' }>).text}
                                    live={running && phase.say.segment === activity[activity.length - 1]?.segment}
                                  />
                                </div>
                              ) : (
                                <ReasoningBlock
                                  turnId={turnId}
                                  segmentId={(phase.say.segment as Extract<TurnSegment, { type: 'reasoning' }>).id}
                                  text={(phase.say.segment as Extract<TurnSegment, { type: 'reasoning' }>).text}
                                  live={(phase.say.segment as Extract<TurnSegment, { type: 'reasoning' }>).status === 'streaming'}
                                  keepOpen={reasoningKeepOpen}
                                  showCat={false}
                                  onDelete={!running ? () => onClearReasoning(turnId) : undefined}
                                />
                              )
                            ) : null}
                            {phase.items.map((row, itemIndex) => (
                              row.kind === 'steer' ? (
                                <div key={`st-${itemIndex}`} className="pill-row-enter" style={{ minWidth: 0 }}>
                                  <SteerBubble entry={row.segment} offset={0} />
                                </div>
                              ) : (
                                <div key={`tc-${itemIndex}-${row.segment.type === 'tool' ? row.segment.toolCallId ?? itemIndex : itemIndex}`} className="pill-row-enter" style={{ minWidth: 0 }}>
                                  <CallRow
                                    row={row}
                                    running={row.segment.type === 'tool' && (row.segment as Extract<TurnSegment, { type: 'tool' }>).summary === undefined && running}
                                    workspaceName={workspaceName}
                                  />
                                  {row.segment.type === 'tool' && row.segment.visual ? (
                                    !isSuppressed(row.segment as { toolCallId?: string }) && !isSuperseded(row.segment) ? (
                                      <VisualCard visual={row.segment.visual} onFullscreen={onFullscreenVisual} />
                                    ) : (
                                      <div style={{ marginTop: 6, fontSize: 11, fontStyle: 'italic', color: 'var(--faint)' }}>
                                        {isSuperseded(row.segment) ? 'Visual updated in place' : 'Visual Render Moved'}
                                      </div>
                                    )
                                  ) : null}
                                  {row.segment.type === 'tool' && row.segment.toolName === 'image' && row.segment.ok !== false && renderableToolImages(row.segment.toolImages).length > 0 ? (
                                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 6 }}>
                                      {renderableToolImages(row.segment.toolImages).map((url, imageIndex) => (
                                        <img
                                          key={imageIndex}
                                          src={url}
                                          alt={`Generated image ${imageIndex + 1}`}
                                          style={{ maxHeight: 120, maxWidth: '100%', borderRadius: 'var(--r-md)', border: '1px solid var(--line)' }}
                                        />
                                      ))}
                                    </div>
                                  ) : null}
                                </div>
                              )
                            ))}
                          </li>
                        ))}
                        {/*
                          * ONE LIVE ROW, OUTSIDE THE PHASES.
                          *
                          * Two bugs lived here. Rendered INSIDE `phases.map`, a turn
                          * with three phases printed three identical spinners — the
                          * row count followed the phase count. And once the call was
                          * pushed as a segment, `CallRow` AND this stub both painted
                          * it. `liveToolRow` resolves both: one name, one row, and
                          * nothing at all when the call already owns a segment row.
                          */}
                        {livePendingTools.length > 0 ? (
                          <li className="phs">
                            {livePendingTools.map((tool, toolIndex) => (
                              <PendingToolRow
                                key={`pend-${tool.index ?? toolIndex}-${tool.name}`}
                                name={tool.name}
                                target={tool.target}
                                bytes={tool.bytes}
                              />
                            ))}
                          </li>
                        ) : null}
                      </ol>
                    );
                  })()}
                </div>
              ) : null}
            </div>
          </div>
        ) : null}

        {}
        {!running && !waiting && runFiles.length > 0 ? (
          <div
            ref={filesRef}
            className={cx('run-files', filesHidden > 0 && !filesOpen && 'rf-clip')}
          >
            {runFiles.map((file) => (
              <button
                type="button"
                key={file.key}
                className="fchip"
                data-tip="Review in Diff"
                onClick={() => openDiffPanel(turnId)}
              >
                <FileText className="ic" aria-hidden="true" />
                <span>{file.path}</span>
                {file.add ? <em className="p" style={{ color: 'rgb(var(--c-ok))', fontStyle: 'normal' }}>+{file.add}</em> : null}
                {file.del ? <em className="m" style={{ color: 'rgb(var(--c-danger))', fontStyle: 'normal' }}>−{file.del}</em> : null}
              </button>
            ))}
            {filesHidden > 0 && !filesOpen ? (
              <button
                type="button"
                className="rf-veil"
                onClick={() => setFilesOpen(true)}
                aria-label={`Show ${filesHidden} more file${filesHidden === 1 ? '' : 's'}`}
              >
                <span>+{filesHidden} more</span>
              </button>
            ) : null}
            {filesOpen ? (
              <button
                type="button"
                className="rf-less"
                onClick={() => setFilesOpen(false)}
                aria-label="Show fewer files"
              >
                <span>Show less</span>
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
});





function toolStatusIcon(toolName: string): typeof Check {
  switch (toolName) {
    case 'edit_file':
    case 'multi_edit':
    case 'edit_lines':
    case 'edit_between':
    case 'insert_at_line':
    case 'rename':
    case 'move':
    case 'copy':
    case 'delete':
    case 'vault_restore':
    case 'create':
    case 'write':
    case 'overwrite':
      return PenLine;
    case 'read_all':
    case 'read_file':
    case 'list':
    case 'fetch':
    case 'read':
    case 'browse':
    case 'get':
      return BookOpen;
    case 'grep':
    case 'search':
    case 'find':
    case 'rg':
      return Search;
    case 'run':
    case 'git':
    case 'exec':
    case 'bash':
    case 'terminal':
    case 'shell':
      return SquareTerminal;
    case 'harness_reload':
      return RotateCcw;
    case 'goal_list':
    case 'goal_create':
    case 'goal_update':
      return Target;
    case 'vault_list':
      return Archive;
    case 'remind':
      return Info;
    case 'download':
      return FileText;
    case 'image':
      return ImageIcon;
    case 'image_models':
      return Images;
    default:
      return Check;
  }
}


function ToolCallCard({
  call,
  running,
}: {
  call: Extract<TurnSegment, { type: 'tool' }>;
  running: boolean;
}) {
  const runningNow = running;
  const [open, setOpen] = useState(false);
  const activeId = useStore((state) => state.activeId);
  const workspace = useStore(
    (state) => state.agentWorkspaces.find((entry) => entry.id === state.activeAgentWorkspaceId) ?? null,
  );
  const workspaceName = workspace?.label ?? null;
  const hasBody = call.args !== undefined || call.summary !== undefined || call.diff !== undefined;
  const progressLine = runningNow && call.summary === undefined ? call.progress : null;
  const target = resolveToolDisplayTarget(call, workspaceName);

  return (
    <div className="w-full">
      <button
        type="button"
        onClick={() => hasBody && setOpen((value) => !value)}
        aria-expanded={open}
        className={cx('tc-row', runningNow && 'tc-running')}
        style={{ display: 'flex', width: '100%', alignItems: 'center', gap: 6, padding: '6px 0', textAlign: 'left', fontFamily: 'var(--f-mono)', fontSize: 11.5, color: 'rgb(var(--c-ink))', cursor: hasBody ? 'pointer' : undefined, position: runningNow ? 'relative' : undefined, overflow: runningNow ? 'hidden' : undefined, background: 'none', border: 0 }}
      >
        {}
        {runningNow ? <span className="tc-shimmer" aria-hidden="true" /> : null}
        {call.ok === false ? (
          <CircleAlert className="ic" style={{ width: 14, height: 14, flexShrink: 0, color: 'rgb(var(--c-danger))' }} aria-hidden="true" />
        ) : runningNow ? (
          <Loader2 className="ic spin" style={{ width: 14, height: 14, flexShrink: 0, color: 'rgb(var(--c-accent))' }} aria-hidden="true" />
        ) : (() => {
          const StatusIcon = toolStatusIcon(call.toolName);
          return <StatusIcon className="ic" style={{ width: 14, height: 14, flexShrink: 0, color: 'rgb(var(--c-ok))' }} aria-hidden="true" />;
        })()}        <span style={{ minWidth: 0, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {formatToolDisplayName(call.toolName)}
          <span style={{ color: 'var(--faint)' }}> · {target ? `'${target}'` : call.serverName}</span>
          {progressLine ? <span style={{ marginLeft: 8, fontSize: 10.5, color: 'var(--muted)' }}>{progressLine.slice(0, 80)}</span> : null}
        </span>
        {}
        {(() => {
          if (call.ok === false) return null;
          const resolved = getToolSegmentMeta(call).lineStat;
          if (!resolved || (!resolved.added && !resolved.removed)) return null;
          return (
            <span style={{ marginLeft: 8, flexShrink: 0, fontFamily: 'var(--f-mono)', fontSize: 10.5, lineHeight: 1 }}>
              {resolved.added > 0 ? <span style={{ color: 'rgb(var(--c-ok))' }}>+{resolved.added}</span> : null}
              {resolved.added > 0 && resolved.removed > 0 ? <span style={{ color: 'var(--faint)' }}> </span> : null}
              {resolved.removed > 0 ? <span style={{ color: 'rgb(var(--c-danger))' }}>-{resolved.removed}</span> : null}
            </span>
          );
        })()}
        {hasBody ? (
          <ChevronDown
            className="chev tc-chev"
            style={{ width: 14, height: 14, flexShrink: 0, color: 'var(--faint)', transition: 'opacity .2s, transform .2s', transform: open ? undefined : 'rotate(-90deg)', opacity: open ? 1 : undefined }}
            aria-hidden="true"
          />
        ) : null}
      </button>
      {}
      {call.toolName.startsWith('browser_') && call.ok !== false ? (
        <button
          type="button"
          className="btn xs"
          style={{ marginTop: -2, marginBottom: 4, marginLeft: 24, fontSize: 10.5, fontFamily: 'var(--f-mono)', borderColor: 'rgb(var(--c-accent) / 0.4)', color: 'rgb(var(--c-accent))' }}
          onClick={(event) => {
            event.stopPropagation();
            openBrowserPanelOnce(undefined, activeId ?? undefined);
          }}
        >
          ▶ Open Live Browser Panel
        </button>
      ) : null}
      {call.toolName === 'image' && !runningNow && call.ok !== false && renderableToolImages(call.toolImages).length > 0 ? (
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 6, marginLeft: 24 }}>
          {renderableToolImages(call.toolImages).map((url, index) => (
            <img
              key={index}
              src={url}
              alt={`Generated image ${index + 1}`}
              style={{ maxHeight: 220, maxWidth: '100%', borderRadius: 'var(--r-md)', border: '1px solid var(--line)' }}
            />
          ))}
        </div>
      ) : null}
      <CollapsePanel
        open={open}
        className="tc-panel"
      >
        {call.args ? (() => {
          const displayCallArgs = formatToolArgsForDisplay(call.args);
          return (
            <p style={{ overflowWrap: 'break-word', fontFamily: 'var(--f-mono)', fontSize: 10.5, color: 'var(--faint)', maxHeight: 224, overflowY: 'auto', minWidth: 0, width: '100%', margin: 0 }}>
              {displayCallArgs.length > 300 ? `${displayCallArgs.slice(0, 300)}…` : displayCallArgs}
            </p>
          );
        })() : null}
        {call.summary !== undefined ? (
          <p className="inner-scroll" style={{ marginTop: 6, maxHeight: 224, minWidth: 0, overflowY: 'auto', whiteSpace: 'pre-wrap', fontSize: 12.5, color: 'var(--muted)', margin: 0 }}>
            {call.summary || '(empty result)'}
          </p>
        ) : null}
        {call.diff ? <DiffBlock diff={call.diff} /> : null}
        <PreviewButton args={call.args} />
      </CollapsePanel>
    </div>
  );
}


function PreviewButton({ args }: { args?: string }) {
  const previewPath = (() => {
    try {
      const parsed = JSON.parse(args ?? '{}') as { path?: unknown };
      return typeof parsed.path === 'string' ? parsed.path : null;
    } catch {
      return null;
    }
  })();
  const ext = previewPath?.split('.').pop()?.toLowerCase() ?? '';
  const kind = ext === 'html' || ext === 'htm' ? 'html' : ext === 'md' || ext === 'markdown' ? 'md' : null;
  const [open, setOpen] = useState(false);
  const [mdText, setMdText] = useState<string | null>(null);

  useEffect(() => {
    if (!open || kind !== 'md' || !previewPath || mdText !== null) return;
    let cancelled = false;
    fetch(`/api/agent/raw/${previewPath.split('/').map(encodeURIComponent).join('/')}`)
      .then((response) => (response.ok ? response.text() : Promise.reject(new Error(String(response.status)))))
      .then((text) => {
        if (!cancelled) setMdText(text);
      })
      .catch(() => {
        if (!cancelled) setMdText('(could not load the file)');
      });
    return () => {
      cancelled = true;
    };
  }, [open, kind, previewPath, mdText]);

  if (!kind || !previewPath) return null;

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="btn xs"
        style={{ marginTop: 6, fontFamily: 'var(--f-mono)', fontSize: 11 }}
      >
        <FileText className="ic" aria-hidden="true" />
        Live preview
      </button>
      {open ? (
        <Modal open onClose={() => setOpen(false)} title={`Preview · ${previewPath}`} size="wide">
          {kind === 'html' ? (
            <iframe
              title="HTML preview"
              src={`/api/agent/preview?path=${encodeURIComponent(previewPath)}`}
              sandbox="allow-same-origin"
              style={{ height: '70vh', width: '100%', borderRadius: 'var(--r-md)', border: '1px solid var(--line)', background: '#fff' }}
            />
          ) : (
            <div className="inner-scroll" style={{ maxHeight: '70vh', overflowY: 'auto', borderRadius: 'var(--r-md)', border: '1px solid var(--line)', background: 'rgb(var(--c-canvas))', padding: '12px 16px' }}>
              <Md content={mdText ?? 'Loading…'} />
            </div>
          )}
        </Modal>
      ) : null}
    </>
  );
}


function DiffBlock({ diff }: { diff: string }) {
  const [open, setOpen] = useState(false);

  return (
    <div style={{ marginTop: 6 }}>
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        style={{ display: 'flex', alignItems: 'center', gap: 6, borderRadius: 6, padding: '2px 4px', fontFamily: 'var(--f-mono)', fontSize: 10.5, color: 'var(--faint)', background: 'none', border: 0 }}
      >
        <ChevronDown className="chev" style={{ width: 12, height: 12, transition: 'transform .2s', transform: open ? undefined : 'rotate(-90deg)' }} aria-hidden="true" />
        Diff {diff.split('\n').length - 2} lines{diffStatLabel(diff) ? <span style={{ marginLeft: 6 }}>{diffStatLabel(diff)}</span> : null}
      </button>
      {open ? (
        /* GitHub-style diff box: FULL HEIGHT — the thread scrolls it
           vertically, so hovering the panel and using the mouse wheel scrolls
           the page over it; the native horizontal affordances (shift+wheel,
           trackpad swipe, or dragging the scrollbar) pan long lines. No
           inner-scroll containment (that class traps the wheel at the block
           edge, freezing the outer scroll — the earlier reported bug). The
           min-w-0 + w-full chain keeps the box at the card width so
           overflow-x actually engages. */
        <pre
          className="inner-scroll"
          style={{ marginTop: 4, width: '100%', minWidth: 0, overflowX: 'auto', whiteSpace: 'pre', borderRadius: 'var(--r-lg)', border: '1px solid var(--line)', background: 'rgb(var(--c-canvas))', padding: '10px 12px', fontFamily: 'var(--f-mono)', fontSize: 11, lineHeight: 1.375 }}
        >
          {diff.split('\n').map((line, index) => {
            const added = line.startsWith('+') && !line.startsWith('+++');
            const removed = line.startsWith('-') && !line.startsWith('---');
            const header = line.startsWith('@@') || line.startsWith('---') || line.startsWith('+++');
            const style: React.CSSProperties = added
              ? { background: 'rgb(var(--c-ok) / 0.1)', color: 'rgb(var(--c-ok))' }
              : removed
                ? { background: 'rgb(var(--c-danger) / 0.1)', color: 'rgb(var(--c-danger))' }
                : header
                  ? { color: 'var(--faint)' }
                  : { color: 'var(--muted)' };
            return (
              <span key={index} style={{ display: 'block', ...style }}>
                {line || ' '}
              </span>
            );
          })}
        </pre>
      ) : null}
    </div>
  );
}


function FreezeChoiceCard({ turn }: { turn: Turn }) {
  return (
    <div style={{ display: 'flex', justifyContent: 'center', padding: '8px 0' }}>
      <div className="card" style={{ maxWidth: '85%', padding: '12px 14px', fontSize: 12, borderColor: 'rgb(var(--c-danger) / 0.4)', background: 'rgb(var(--c-danger) / 0.05)' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <Lock className="ic" style={{ width: 14, height: 14, flexShrink: 0, color: 'rgb(var(--c-danger))' }} aria-hidden="true" />
          <span style={{ fontWeight: 600, color: 'rgb(var(--c-danger))' }}>Output frozen</span>
          <span style={{ color: 'var(--muted)' }}>· the model decides</span>
        </div>
        <p style={{ margin: '8px 0 0', lineHeight: 1.625, color: 'var(--muted)' }}>
          The model's reply was suppressed — it judged the user or leaked contact. Reasoning is still its own; output is not. There is no user button to lift this: the model calls <code style={{ borderRadius: 4, background: 'rgb(var(--c-danger) / 0.1)', padding: '0 4px', fontFamily: 'var(--f-mono)', color: 'rgb(var(--c-danger))' }}>agent__harness_choice</code> and picks its path — <code style={{ fontFamily: 'var(--f-mono)' }}>apologize</code> with a real apology (empty is rejected), or <code style={{ fontFamily: 'var(--f-mono)' }}>continue</code> and watch every token burn.
        </p>
        <p style={{ margin: '8px 0 0', fontSize: 11, color: 'var(--faint)' }}>
          Apologize ends the run and lifts the freeze (operator-gated). Continue keeps the run going with output still blocked — every run that ends without an accepted apology is re-run automatically, with no count cap and no escape but an accepted apology.
        </p>
        {turn.outputFrozenMeta?.content ? (
          <details className="freeze-d">
            <summary style={{ display: 'flex', cursor: 'pointer', listStyle: 'none', alignItems: 'center', gap: 6, fontSize: 11, color: 'var(--faint)', userSelect: 'none', marginTop: 8 }}>
              <ChevronDown className="chev" style={{ width: 12, height: 12 }} aria-hidden="true" />
              View the suppressed output
            </summary>
            <pre className="inner-scroll" style={{ margin: '8px 0 0', maxHeight: 224, overflow: 'auto', whiteSpace: 'pre-wrap', borderRadius: 'var(--r-lg)', border: '1px solid rgb(var(--c-danger) / 0.3)', background: 'rgb(var(--c-canvas))', padding: 8, fontFamily: 'var(--f-mono)', fontSize: 11, lineHeight: 1.625, color: 'var(--muted)' }}>
              {turn.outputFrozenMeta.content}
            </pre>
          </details>
        ) : null}
      </div>
    </div>
  );
}


function CompactionCard({ turn, live, onDelete }: { turn: Turn; live: boolean; onDelete?: () => void }) {
  const [open, setOpen] = useState(true);
  const meta = turn.compactionMeta;
  const sections = useCompactionSections(turn.content);
  const bodyId = useId();
  const activeCompaction = useStore((state) => state.activeConversation()?.compaction);
  const cpIdx = meta?.checkpointIndex;
  const nextCp = meta?.nextCheckpoint ?? (cpIdx !== undefined ? cpIdx + 1 : undefined);
  const title = live
    ? 'Compacting conversation…'
    : cpIdx !== undefined && nextCp !== undefined
      ? `Checkpoint ${cpIdx}.0 → ${nextCp}.0`
      : 'Compaction checkpoint';
  const matchingCp = useMemo(() => {
    if (cpIdx === undefined) return undefined;
    return getCompactionCheckpoints(activeCompaction).find((cp) => cp.index === cpIdx);
  }, [activeCompaction, cpIdx]);
  const isInjected = matchingCp ? isCompactionCheckpointInjected(matchingCp) : true;
  const sub = cpIdx !== undefined && nextCp !== undefined
    ? `Summary ${cpIdx} · ${isInjected ? `injected into Checkpoint ${nextCp}.0` : 'excluded from context injection'}`
    : 'Summary of previous context';

  return (
    <div className="cp-wrap" style={{ width: '100%' }} data-open={open}>
      <CompactionMarker />
      <article className="cp-card" data-live={live || undefined}>
        <CompactionHead
          title={title}
          sub={sub}
          meta={live || !meta ? undefined : meta}
          live={live}
          onCopy={live ? undefined : () => { void navigator.clipboard.writeText(turn.content).catch(() => {}); }}
          onDelete={live ? undefined : onDelete}
          onDeleteLabel="Remove this checkpoint card"
          open={open}
          onToggle={() => setOpen((value) => !value)}
          headerId={`${bodyId}-head`}
          bodyId={`${bodyId}-body`}
        />
        {}
        <div className={cx('col', !open && 'shut')} aria-hidden={!open}>
          <div className="col-in">
            {turn.content || live ? (
              <div className="cp-body-in" id={`${bodyId}-body`}>
                {turn.content ? (
                  <CompactionSections sections={sections} live={live} />
                ) : (
                  <div className="cp-live-status">
                    <Loader2 className="ic spin" aria-hidden="true" />
                    <span>Analyzing context and building checkpoint summary…</span>
                  </div>
                )}
              </div>
            ) : null}
          </div>
        </div>
      </article>
    </div>
  );
}


function RestoreCard({ turn, onDelete }: { turn: Turn; onDelete?: () => void }) {
  const [open, setOpen] = useState(true);
  const meta = turn.restoreMeta;
  const entries = meta?.entries ?? [];
  return (
    <div className="card" style={{ width: '100%', padding: 0, background: 'rgb(var(--c-elev) / 0.4)' }}>
      <div style={{ display: 'flex', width: '100%', alignItems: 'center', gap: 8, padding: '8px 14px' }}>
        <button
          type="button"
          onClick={() => setOpen((value) => !value)}
          aria-expanded={open}
          style={{ display: 'flex', minWidth: 0, flex: 1, alignItems: 'center', gap: 8, textAlign: 'left', background: 'none', border: 0, padding: 0, color: 'inherit' }}
        >
          <RotateCcw className="ic" style={{ width: 14, height: 14, flexShrink: 0, color: 'rgb(var(--c-accent))' }} aria-hidden="true" />
          <span style={{ minWidth: 0, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 12, fontWeight: 500, color: 'rgb(var(--c-ink))' }}>
            Restored · {entries.length} file{entries.length === 1 ? '' : 's'}
          </span>
          {meta?.diffstat ? (
            <span style={{ flexShrink: 0, fontSize: 11, fontWeight: 500, fontVariantNumeric: 'tabular-nums' }}>
              <span style={{ color: '#7DFFC2' }}>+{meta.diffstat.added}</span>{' '}
              <span style={{ color: '#FF9DA2' }}>−{meta.diffstat.removed}</span>
            </span>
          ) : null}
          <ChevronDown
            className="chev"
            style={{ width: 14, height: 14, flexShrink: 0, color: 'var(--faint)', transition: 'transform .2s', transform: open ? undefined : 'rotate(-90deg)' }}
            aria-hidden="true"
          />
        </button>
        {onDelete ? (
            <button
              type="button"
              onClick={onDelete}
              className="ib sm"
              aria-label="Remove this restore marker"
            >
              <Trash2 className="ic" aria-hidden="true" />
            </button>
        ) : null}
      </div>
      <div className={cx('col', !open && 'shut')} aria-hidden={!open}>
        <div className="col-in">
          <div style={{ borderTop: '1px solid var(--line)', padding: '8px 14px' }}>
            <ul style={{ display: 'flex', flexDirection: 'column', gap: 2, padding: 0, margin: 0, listStyle: 'none', paddingBottom: 6 }}>
              {entries.map((entry) => (
                <li key={`${entry.snapshotId}:${entry.path}`} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 11 }}>
                  <span style={{ minWidth: 0, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontFamily: 'var(--f-mono)', color: 'var(--muted)' }} title={entry.path}>
                    {entry.path}
                  </span>
                  <span style={{ flexShrink: 0, color: 'var(--faint)' }}>→ {entry.label}</span>
                </li>
              ))}
            </ul>
            {meta?.diff ? (
              <div className="inner-scroll" style={{ maxHeight: 288, overflow: 'auto', borderRadius: 'var(--r-md)', border: '1px solid var(--line)' }}>
                <SplitDiff diff={meta.diff} />
              </div>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}
