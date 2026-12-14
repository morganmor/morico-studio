import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import type { HTMLAttributes } from 'react';
import type { Turn } from '../../types';

export function prefersReducedMotion(): boolean {
  if (
    typeof document !== 'undefined' &&
    (document.documentElement.classList.contains('reduce') ||
      document.body?.classList.contains('reduce'))
  ) {
    return true;
  }
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

export function turnRendersRunPill(turn: Turn | undefined): boolean {
  if (!turn || turn.kind !== undefined || turn.role !== 'assistant') return false;
  if (turn.reasoning?.trim()) return true;
  if (turn.harnessEvents && turn.harnessEvents.length > 0) return true;
  return (turn.segments ?? []).some(
    (segment) =>
      segment.type === 'tool' || segment.type === 'reasoning' || segment.type === 'harness_event',
  );
}

export function resolveThreadScroller(from: HTMLDivElement | null): HTMLElement | null {
  let node: HTMLElement | null = from?.parentElement ?? null;
  for (let hops = 0; node !== null && hops < 8; hops += 1, node = node.parentElement) {
    const overflowY = window.getComputedStyle(node).overflowY;
    if (overflowY === 'auto' || overflowY === 'scroll') return node;
  }
  return null;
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
  const glideSubpixelRef = useRef(0);
  const glideLastTsRef = useRef(0);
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
    glideSubpixelRef.current = 0;
    glideLastTsRef.current = 0;
    navPauseRef.current = false;
  }, []);

  const SNAP = 1.25;
  const DECAY_RATE = 0.022;

  const ensureGlide = useCallback(() => {
    if (glideRafRef.current) return;
    glideSettleRef.current = 0;
    glideLastTsRef.current = 0;
    const step = (now: number) => {
      if (!pinnedRef.current) {
        glideRafRef.current = 0;
        glideSubpixelRef.current = 0;
        return;
      }
      const element = resolveScroller();
      if (!element) {
        glideRafRef.current = 0;
        glideSubpixelRef.current = 0;
        return;
      }
      const target = Math.max(0, element.scrollHeight - element.clientHeight);
      if (prefersReducedMotion()) {
        element.scrollTop = target;
        glideRafRef.current = 0;
        glideSubpixelRef.current = 0;
        return;
      }
      const dt =
        glideLastTsRef.current > 0 ? Math.min(48, Math.max(4, now - glideLastTsRef.current)) : 16.67;
      glideLastTsRef.current = now;
      const alpha = 1 - Math.exp(-dt * DECAY_RATE);
      const delta = target - element.scrollTop;
      if (Math.abs(delta) <= SNAP) {
        element.scrollTop = target;
        glideSubpixelRef.current = 0;
        glideSettleRef.current += 1;
        if (glideSettleRef.current >= 3) {
          glideRafRef.current = 0;
          return;
        }
      } else {
        glideSettleRef.current = 0;
        const desired = delta * alpha + glideSubpixelRef.current;
        const before = element.scrollTop;
        element.scrollTop = before + desired;
        const applied = element.scrollTop - before;
        glideSubpixelRef.current = desired - applied;
        if (Math.abs(applied) < 0.01 && Math.abs(desired) >= 1.5) {
          glideRafRef.current = 0;
          glideSubpixelRef.current = 0;
          return;
        }
      }
      glideRafRef.current = requestAnimationFrame(step);
    };
    glideRafRef.current = requestAnimationFrame(step);
  }, [resolveScroller]);

  useEffect(
    () => () => {
      if (glideRafRef.current) cancelAnimationFrame(glideRafRef.current);
      if (navRafRef.current) cancelAnimationFrame(navRafRef.current);
    },
    [],
  );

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
    const target = Math.max(0, element.scrollHeight - element.clientHeight);
    if (prefersReducedMotion()) {
      element.scrollTop = target;
      return;
    }
    const delta = target - element.scrollTop;
    if (Math.abs(delta) <= SNAP) {
      element.scrollTop = target;
      return;
    }
    ensureGlide();
  }, [dependency, ensureGlide, resolveScroller]);

  const navigateTo = useCallback(
    (top: number | (() => number)) => {
      const element = resolveScroller();
      if (!element) return;
      stopLoops();
      pinnedRef.current = false;
      if (prefersReducedMotion()) {
        const raw = typeof top === 'function' ? top() : top;
        element.scrollTop = Math.min(
          Math.max(raw, 0),
          Math.max(0, element.scrollHeight - element.clientHeight),
        );
        return;
      }
      navPauseRef.current = true;
      let settle = 0;
      let subpixel = 0;
      let lastTs = 0;
      const step = (now: number) => {
        const raw = typeof top === 'function' ? top() : top;
        const target = Math.min(
          Math.max(raw, 0),
          Math.max(0, element.scrollHeight - element.clientHeight),
        );
        const dt = lastTs > 0 ? Math.min(48, Math.max(4, now - lastTs)) : 16.67;
        lastTs = now;
        const alpha = 1 - Math.exp(-dt * 0.024);
        const delta = target - element.scrollTop;
        if (Math.abs(delta) <= SNAP) {
          element.scrollTop = target;
          subpixel = 0;
          settle += 1;
          if (settle >= 2) {
            navRafRef.current = 0;
            navPauseRef.current = false;
            return;
          }
        } else {
          settle = 0;
          const desired = delta * alpha + subpixel;
          const before = element.scrollTop;
          element.scrollTop = before + desired;
          const applied = element.scrollTop - before;
          subpixel = desired - applied;
          if (Math.abs(applied) < 0.01 && Math.abs(desired) >= 1.5) {
            navRafRef.current = 0;
            navPauseRef.current = false;
            return;
          }
        }
        navRafRef.current = requestAnimationFrame(step);
      };
      navRafRef.current = requestAnimationFrame(step);
    },
    [resolveScroller, stopLoops],
  );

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

  const teleportTo = useCallback(
    (top: number) => {
      const element = resolveScroller();
      if (!element) return;
      stopLoops();
      const target = Math.min(
        Math.max(top, 0),
        Math.max(0, element.scrollHeight - element.clientHeight),
      );
      element.scrollTop = target;
      pinnedRef.current = false;
    },
    [resolveScroller, stopLoops],
  );

  return {
    endRef,
    navigateTo,
    jumpToTurnStart,
    jumpToTurnEnd,
    reanchorToEdge,
    teleportTo,
    pinnedRef,
  };
}

export function threadStreamSignature(turns: Turn[]): string {
  return turns
    .map((turn) =>
      [
        turn.content.length,
        turn.reasoning?.length ?? 0,
        turn.segments
          ?.map((segment) => {
            if (segment.type === 'tool') {
              return `t${segment.toolName}${segment.summary === undefined ? '!' : String((segment.summary ?? '').length)}${segment.progress ? '~' : ''}${segment.toolImages?.length ?? 0}`;
            }
            if (segment.type === 'compaction') {
              return `c${segment.beforeTokens}>${segment.afterTokens}`;
            }
            if (segment.type === 'harness_event') {
              return `h${segment.id}`;
            }
            return String(segment.text.length);
          })
          .join('+') ?? '',
      ].join(':'),
    )
    .join('|');
}

type ReactScrollEvent = Parameters<NonNullable<HTMLAttributes<HTMLDivElement>['onScroll']>>[0];

const PANEL_BOTTOM_SNAP = 48;

export function usePanelFollowScroll(open: boolean) {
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
      else if (
        event instanceof KeyboardEvent &&
        ['ArrowUp', 'PageUp', 'Home'].includes(event.key)
      ) {
        upward = true;
      }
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
    if (spill > 0) {
      scroller.scrollBy({
        top: Math.min(spill, grow),
        behavior: prefersReducedMotion() ? 'auto' : 'smooth',
      });
    }
  }, [open]);

  return { scrollRef, onScroll, scrollToBottom };
}
