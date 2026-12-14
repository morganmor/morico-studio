import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';

export interface VirtualScrollTarget {
  index: number;
  token: number;
}

interface VirtualWindowListProps<T> {
  items: readonly T[];
  itemHeight: number;
  gap?: number;
  maxHeight: number;
  overscan?: number;
  /** Below this count, items render directly without virtual spacer overhead. */
  windowThreshold?: number;
  className?: string;
  style?: CSSProperties;
  ariaLabel?: string;
  getKey: (item: T, index: number) => string | number;
  renderItem: (item: T, index: number) => ReactNode;
  scrollToIndex?: VirtualScrollTarget | null;
}

function computeRange(
  scrollTop: number,
  viewportHeight: number,
  total: number,
  stride: number,
  overscan: number,
): { start: number; end: number } {
  if (total <= 0 || stride <= 0) return { start: 0, end: 0 };
  const vh = Math.max(1, viewportHeight);
  const maxScrollTop = Math.max(0, total * stride - vh);
  const safeScrollTop = Math.min(Math.max(0, scrollTop), maxScrollTop);
  const visibleStart = Math.floor(safeScrollTop / stride);
  const visibleCount = Math.max(1, Math.ceil(vh / stride));
  const start = Math.max(0, visibleStart - overscan);
  const end = Math.min(total, visibleStart + visibleCount + overscan);
  return { start, end };
}

/**
 * Lightweight fixed-stride virtualized list (true windowing).
 * Only mounts the visible slice + overscan inside a total-height spacer and
 * only triggers React re-renders when the visible [start, end] window shifts.
 */
export function VirtualWindowList<T>({
  items,
  itemHeight,
  gap = 0,
  maxHeight,
  overscan = 5,
  windowThreshold = 12,
  className,
  style,
  ariaLabel,
  getKey,
  renderItem,
  scrollToIndex,
}: VirtualWindowListProps<T>) {
  const containerRef = useRef<HTMLDivElement>(null);
  const stride = Math.max(1, itemHeight + gap);
  const total = items.length;
  const shouldWindow = total > windowThreshold;

  const fallbackViewport = Number.isFinite(maxHeight) && maxHeight > 0 ? maxHeight : 320;
  const [range, setRange] = useState<{ start: number; end: number }>(() =>
    computeRange(0, fallbackViewport, total, stride, overscan),
  );

  const syncRange = useCallback(() => {
    const el = containerRef.current;
    const scrollTop = el ? el.scrollTop : 0;
    const vh = el && el.clientHeight > 0 ? el.clientHeight : fallbackViewport;
    const next = computeRange(scrollTop, vh, total, stride, overscan);
    setRange((prev) => (prev.start === next.start && prev.end === next.end ? prev : next));
  }, [total, stride, overscan, fallbackViewport]);

  useLayoutEffect(() => {
    if (!shouldWindow) return;
    syncRange();
  }, [shouldWindow, syncRange]);

  useEffect(() => {
    if (!shouldWindow) return;
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      syncRange();
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [shouldWindow, syncRange]);

  useEffect(() => {
    if (!scrollToIndex) return;
    const el = containerRef.current;
    if (!el) return;
    const targetIdx = Math.max(0, Math.min(total - 1, scrollToIndex.index));
    if (shouldWindow) {
      const targetTop = targetIdx * stride;
      const targetBottom = targetTop + itemHeight;
      const vh = el.clientHeight > 0 ? el.clientHeight : fallbackViewport;
      if (targetTop < el.scrollTop) {
        el.scrollTop = targetTop;
      } else if (targetBottom > el.scrollTop + vh) {
        el.scrollTop = Math.max(0, targetBottom - vh);
      }
      syncRange();
    } else {
      const child = el.children[targetIdx] as HTMLElement | undefined;
      child?.scrollIntoView({ block: 'nearest' });
    }
  }, [scrollToIndex, total, stride, itemHeight, fallbackViewport, shouldWindow, syncRange]);

  if (!shouldWindow) {
    const scrollable = maxHeight > 0 && Number.isFinite(maxHeight);
    return (
      <div
        ref={containerRef}
        className={scrollable ? className : undefined}
        aria-label={ariaLabel}
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap,
          maxHeight: scrollable ? maxHeight : undefined,
          overflowY: scrollable ? 'auto' : undefined,
          overscrollBehavior: scrollable ? 'contain' : undefined,
          ...style,
        }}
      >
        {items.map((item, index) => (
          <div key={getKey(item, index)} style={{ flexShrink: 0 }}>
            {renderItem(item, index)}
          </div>
        ))}
      </div>
    );
  }

  const clampedStart = Math.max(0, Math.min(range.start, total));
  const clampedEnd = Math.max(clampedStart, Math.min(range.end, total));
  const totalHeight = total > 0 ? total * stride - gap : 0;
  const offsetY = clampedStart * stride;

  const visibleNodes: ReactNode[] = [];
  for (let i = clampedStart; i < clampedEnd; i += 1) {
    const item = items[i];
    visibleNodes.push(
      <div
        key={getKey(item, i)}
        style={{
          height: itemHeight,
          marginBottom: i < clampedEnd - 1 ? gap : 0,
          boxSizing: 'border-box',
          flexShrink: 0,
        }}
      >
        {renderItem(item, i)}
      </div>,
    );
  }

  return (
    <div
      ref={containerRef}
      className={className}
      aria-label={ariaLabel}
      onScroll={syncRange}
      style={{
        position: 'relative',
        maxHeight,
        overflowY: 'auto',
        overscrollBehavior: 'contain',
        ...style,
      }}
    >
      <div style={{ position: 'relative', width: '100%', height: totalHeight }}>
        <div
          style={{
            position: 'absolute',
            top: 0,
            left: 0,
            right: 0,
            transform: `translate3d(0, ${offsetY}px, 0)`,
            willChange: 'transform',
          }}
        >
          {visibleNodes}
        </div>
      </div>
    </div>
  );
}
