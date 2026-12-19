import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { Archive, Check, ChevronDown, Copy, Loader2, RotateCcw, Trash2 } from '../icons';
import type { Turn, TurnSegment } from '../../types';
import {
  getCompactionCheckpoints,
  isCompactionCheckpointInjected,
} from '../../lib/compaction';
import { useStore } from '../../store/useStore';
import { SplitDiff } from '../SplitDiff';
import { cx } from '../ui';
import { LiveCaret } from './StreamPrimitives';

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
    if (section.items.length && /^\s{2,}/.test(line)) {
      section.items[section.items.length - 1] += ` ${trimmed}`;
    } else {
      section.items.push(trimmed);
    }
  }
  return out.filter((section) => section.items.length);
}

const compactionPlain = (text: string) =>
  text.replace(/`([^`]+)`/g, '$1').replace(/\*\*([^*]+)\*\*/g, '$1');

function compactionLeadIn(raw: string): { label: string; rest: string } | null {
  const match = raw.match(/^([A-Z][^:"`]{1,44}):\s+/);
  if (!match) return null;
  return { label: match[1], rest: raw.slice(match[0].length) };
}

const SECTION_NUM_FILLER = 2;
const CLAMP_CHAR_THRESHOLD = 230;
const INLINE_TOKEN_RE = /(`[^`]+`|\*\*[^*]+\*\*)/g;
const COMPACTION_VIRTUAL_THRESHOLD = 40;
const VIRTUAL_OVERSCAN = 8;
const SCROLL_PADDING_TOP = 4;
const FALLBACK_VIEWPORT_HEIGHT = 520;
const EST_HEADER_HEIGHT = 39;
const EST_LINE_HEIGHT = 23;
const EST_CHARS_PER_LINE = 74;
const EST_MORE_BTN_HEIGHT = 23;

type CompactionSection = { title: string; items: string[] };

type FlatRow =
  | {
      kind: 'header';
      key: string;
      sectionIndex: number;
      title: string;
      count: number;
      collapsed: boolean;
    }
  | {
      kind: 'item';
      key: string;
      itemKey: string;
      sectionIndex: number;
      itemIndex: number;
      raw: string;
      isLastInSection: boolean;
      caret: boolean;
    };

type MeasuredRowEntry = {
  height: number;
  len: number;
  expanded: boolean;
};

function estimateRowHeight(row: FlatRow, isExpanded: boolean): number {
  if (row.kind === 'header') return EST_HEADER_HEIGHT;
  const gap = row.isLastInSection ? 14 : 11;
  const len = row.raw.length;
  const isLong = len > CLAMP_CHAR_THRESHOLD;
  if (isLong && !isExpanded && !row.caret) {
    return 3 * EST_LINE_HEIGHT + EST_MORE_BTN_HEIGHT + gap;
  }
  const lines = Math.max(1, Math.ceil(len / EST_CHARS_PER_LINE));
  const clampedLines = isLong ? Math.min(24, lines) : Math.min(5, lines);
  return clampedLines * EST_LINE_HEIGHT + (isLong ? EST_MORE_BTN_HEIGHT : 0) + gap;
}

function findIndexAtOffset(offsets: Float64Array, count: number, offset: number): number {
  if (count <= 0 || offset <= 0) return 0;
  if (offset >= offsets[count]) return count - 1;
  let lo = 0;
  let hi = count - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (offsets[mid] <= offset) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return lo;
}

function computeVisibleRange(
  scrollTop: number,
  viewportHeight: number,
  offsets: Float64Array,
  count: number,
): { start: number; end: number } {
  if (count <= 0) return { start: 0, end: 0 };
  const vh = Math.max(1, viewportHeight);
  const totalHeight = offsets[count];
  const maxScroll = Math.max(0, totalHeight - vh);
  const relTop = Math.min(Math.max(0, scrollTop - SCROLL_PADDING_TOP), maxScroll);
  const visibleStart = findIndexAtOffset(offsets, count, relTop);
  const visibleEnd = findIndexAtOffset(offsets, count, relTop + vh);
  return {
    start: Math.max(0, visibleStart - VIRTUAL_OVERSCAN),
    end: Math.min(count, visibleEnd + 1 + VIRTUAL_OVERSCAN),
  };
}

const CompactionItem = memo(function CompactionItem({
  raw,
  itemKey,
  expanded,
  onToggleExpand,
  caret,
  asDiv,
}: {
  raw: string;
  itemKey: string;
  expanded: boolean;
  onToggleExpand: (key: string) => void;
  caret?: boolean;
  asDiv?: boolean;
}) {
  const isLong = raw.length > CLAMP_CHAR_THRESHOLD;
  const clamped = isLong && !expanded && !caret;

  const { lead, parts } = useMemo(() => {
    const resolvedLead = compactionLeadIn(raw);
    const text = resolvedLead ? resolvedLead.rest : raw;
    return {
      lead: resolvedLead,
      parts: text.split(INLINE_TOKEN_RE),
    };
  }, [raw]);

  const handleToggle = useCallback(() => {
    onToggleExpand(itemKey);
  }, [onToggleExpand, itemKey]);

  const content = (
    <>
      <div className="cp-item-text">
        {lead ? <span className="cp-lead-in">{lead.label}</span> : null}
        {parts.map((part, i) => {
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
      {isLong ? (
        <button
          type="button"
          className="cp-more"
          aria-expanded={!clamped}
          onClick={handleToggle}
        >
          {clamped ? 'Show more' : 'Show less'}
        </button>
      ) : null}
    </>
  );

  if (asDiv) {
    return (
      <div role="listitem" className="cp-item" data-clamped={clamped || undefined}>
        {content}
      </div>
    );
  }

  return (
    <li className="cp-item" data-clamped={clamped || undefined}>
      {content}
    </li>
  );
});

const CompactionSectionHead = memo(function CompactionSectionHead({
  sectionIndex,
  title,
  count,
  collapsed,
  onToggleSection,
}: {
  sectionIndex: number;
  title: string;
  count: number;
  collapsed: boolean;
  onToggleSection: (index: number) => void;
}) {
  const plainTitle = useMemo(() => compactionPlain(title), [title]);
  const handleClick = useCallback(() => {
    onToggleSection(sectionIndex);
  }, [onToggleSection, sectionIndex]);

  return (
    <button
      type="button"
      className="cp-sec-head"
      aria-expanded={!collapsed}
      onClick={handleClick}
    >
      <span className="cp-sec-num">
        {String(sectionIndex + 1).padStart(SECTION_NUM_FILLER, '0')}
      </span>
      <span className="cp-sec-title">{plainTitle}</span>
      <span className="cp-sec-count">{count}</span>
      <ChevronDown className="chev cp-sec-chev" aria-hidden="true" />
    </button>
  );
});

const VirtualRowSlot = memo(function VirtualRowSlot({
  rowKey,
  registerNode,
  paddingBottom,
  children,
}: {
  rowKey: string;
  registerNode: (key: string, node: HTMLDivElement | null) => void;
  paddingBottom?: number;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    registerNode(rowKey, ref.current);
    return () => {
      registerNode(rowKey, null);
    };
  }, [rowKey, registerNode]);

  return (
    <div
      ref={ref}
      data-vkey={rowKey}
      style={paddingBottom ? { paddingBottom } : undefined}
    >
      {children}
    </div>
  );
});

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

const CompactionHead = memo(function CompactionHead({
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
  meta?: {
    covered: number;
    replacedTokens: number;
    trigger: string;
    checkpointIndex?: number;
    nextCheckpoint?: number;
  };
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
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const copy = useCallback(() => {
    if (!onCopy) return;
    onCopy();
    setCopied(true);
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => {
      copyTimerRef.current = null;
      setCopied(false);
    }, 1600);
  }, [onCopy]);

  return (
    <header className="cp-head">
      <button
        type="button"
        className="cp-toggle"
        onClick={onToggle}
        aria-expanded={open}
        aria-controls={bodyId}
        id={headerId}
      >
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
          <button
            type="button"
            className="ib sm"
            onClick={copy}
            aria-label={copied ? 'Summary copied' : 'Copy summary'}
          >
            {copied ? (
              <Check className="ic" style={{ color: 'rgb(var(--c-ok))' }} aria-hidden="true" />
            ) : (
              <Copy className="ic" aria-hidden="true" />
            )}
          </button>
        ) : null}
        {onDelete ? (
          <button
            type="button"
            className="ib sm cp-danger"
            onClick={onDelete}
            aria-label={onDeleteLabel ?? 'Delete checkpoint'}
          >
            <Trash2 className="ic" aria-hidden="true" />
          </button>
        ) : null}
        <button type="button" className="ib sm" tabIndex={-1} aria-hidden="true" onClick={onToggle}>
          <ChevronDown className="chev" aria-hidden="true" />
        </button>
      </div>
    </header>
  );
});

const VirtualizedCompactionList = memo(function VirtualizedCompactionList({
  sections,
  collapsed,
  onToggleSection,
  expandedItems,
  onToggleExpandItem,
  live,
}: {
  sections: CompactionSection[];
  collapsed: Record<number, boolean>;
  onToggleSection: (index: number) => void;
  expandedItems: ReadonlySet<string>;
  onToggleExpandItem: (key: string) => void;
  live?: boolean;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const measuredHeightsRef = useRef<Map<string, MeasuredRowEntry>>(new Map());
  const mountedNodesRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const rowObserverRef = useRef<ResizeObserver | null>(null);
  const scrollRafRef = useRef(0);
  const lastWidthRef = useRef(0);
  const [measureVersion, setMeasureVersion] = useState(0);

  const flatRows = useMemo<FlatRow[]>(() => {
    const rows: FlatRow[] = [];
    const lastSectionIndex = sections.length - 1;
    for (let s = 0; s < sections.length; s += 1) {
      const section = sections[s];
      const isCollapsed = collapsed[s] ?? false;
      rows.push({
        kind: 'header',
        key: `h:${s}`,
        sectionIndex: s,
        title: section.title,
        count: section.items.length,
        collapsed: isCollapsed,
      });
      if (isCollapsed) continue;
      const lastItemIndex = section.items.length - 1;
      for (let i = 0; i < section.items.length; i += 1) {
        const itemKey = `${s}:${i}`;
        rows.push({
          kind: 'item',
          key: `i:${itemKey}`,
          itemKey,
          sectionIndex: s,
          itemIndex: i,
          raw: section.items[i],
          isLastInSection: i === lastItemIndex,
          caret: Boolean(live && s === lastSectionIndex && i === lastItemIndex),
        });
      }
    }
    return rows;
  }, [sections, collapsed, live]);

  const { offsets, rowIndexByKey } = useMemo(() => {
    const count = flatRows.length;
    const nextOffsets = new Float64Array(count + 1);
    const indexMap = new Map<string, number>();
    const cache = measuredHeightsRef.current;
    let cursor = 0;
    for (let i = 0; i < count; i += 1) {
      const row = flatRows[i];
      indexMap.set(row.key, i);
      nextOffsets[i] = cursor;
      const len = row.kind === 'header' ? -1 : row.raw.length;
      const isExpanded =
        row.kind === 'header' ? !row.collapsed : expandedItems.has(row.itemKey);
      const cached = cache.get(row.key);
      const height =
        cached && cached.len === len && cached.expanded === isExpanded
          ? cached.height
          : estimateRowHeight(row, isExpanded);
      cursor += height;
    }
    nextOffsets[count] = cursor;
    return { offsets: nextOffsets, rowIndexByKey: indexMap };
  }, [flatRows, expandedItems, measureVersion]);

  const flatRowsRef = useRef(flatRows);
  flatRowsRef.current = flatRows;
  const offsetsRef = useRef(offsets);
  offsetsRef.current = offsets;
  const rowIndexByKeyRef = useRef(rowIndexByKey);
  rowIndexByKeyRef.current = rowIndexByKey;
  const expandedItemsRef = useRef(expandedItems);
  expandedItemsRef.current = expandedItems;

  const [range, setRange] = useState<{ start: number; end: number }>(() =>
    computeVisibleRange(0, FALLBACK_VIEWPORT_HEIGHT, offsets, flatRows.length),
  );

  const syncRange = useCallback(() => {
    const el = containerRef.current;
    const currentOffsets = offsetsRef.current;
    const count = flatRowsRef.current.length;
    const scrollTop = el ? el.scrollTop : 0;
    const vh = el && el.clientHeight > 0 ? el.clientHeight : FALLBACK_VIEWPORT_HEIGHT;
    const next = computeVisibleRange(scrollTop, vh, currentOffsets, count);
    setRange((prev) => (prev.start === next.start && prev.end === next.end ? prev : next));
  }, []);

  useLayoutEffect(() => {
    syncRange();
  }, [offsets, syncRange]);

  useLayoutEffect(() => {
    const container = containerRef.current;
    if (typeof ResizeObserver === 'undefined') return;

    const rowObserver = new ResizeObserver((entries) => {
      const currentOffsets = offsetsRef.current;
      const currentRows = flatRowsRef.current;
      const indexMap = rowIndexByKeyRef.current;
      const currentExpanded = expandedItemsRef.current;
      const cache = measuredHeightsRef.current;
      const scroller = containerRef.current;
      let changed = false;
      let scrollAdjust = 0;

      for (const entry of entries) {
        const target = entry.target as HTMLElement;
        const key = target.dataset.vkey;
        if (!key) continue;
        const nextHeight =
          entry.borderBoxSize?.[0]?.blockSize ?? target.getBoundingClientRect().height;
        if (!Number.isFinite(nextHeight) || nextHeight <= 0) continue;
        const idx = indexMap.get(key);
        if (idx === undefined) continue;
        const row = currentRows[idx];
        if (!row) continue;
        const len = row.kind === 'header' ? -1 : row.raw.length;
        const isExpanded =
          row.kind === 'header' ? !row.collapsed : currentExpanded.has(row.itemKey);
        const cached = cache.get(key);
        if (
          cached &&
          cached.len === len &&
          cached.expanded === isExpanded &&
          Math.abs(cached.height - nextHeight) < 0.5
        ) {
          continue;
        }
        const prevHeight = currentOffsets[idx + 1] - currentOffsets[idx];
        cache.set(key, { height: nextHeight, len, expanded: isExpanded });
        changed = true;
        if (
          scroller &&
          scroller.scrollTop > 0 &&
          currentOffsets[idx] < scroller.scrollTop - SCROLL_PADDING_TOP
        ) {
          scrollAdjust += nextHeight - prevHeight;
        }
      }

      if (changed) {
        if (scroller && Math.abs(scrollAdjust) >= 0.5) {
          scroller.scrollTop = Math.max(0, scroller.scrollTop + scrollAdjust);
        }
        setMeasureVersion((v) => v + 1);
      }
    });

    rowObserverRef.current = rowObserver;
    for (const node of mountedNodesRef.current.values()) {
      rowObserver.observe(node);
    }

    let containerObserver: ResizeObserver | null = null;
    if (container) {
      lastWidthRef.current = container.clientWidth;
      containerObserver = new ResizeObserver(() => {
        const width = container.clientWidth;
        if (width > 0 && lastWidthRef.current > 0 && Math.abs(width - lastWidthRef.current) > 1) {
          lastWidthRef.current = width;
          measuredHeightsRef.current.clear();
          setMeasureVersion((v) => v + 1);
        } else if (width > 0 && lastWidthRef.current === 0) {
          lastWidthRef.current = width;
        }
        syncRange();
      });
      containerObserver.observe(container);
    }

    return () => {
      rowObserver.disconnect();
      rowObserverRef.current = null;
      containerObserver?.disconnect();
    };
  }, [syncRange]);

  useEffect(() => {
    return () => {
      if (scrollRafRef.current) {
        window.cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = 0;
      }
    };
  }, []);

  const registerRowNode = useCallback((key: string, node: HTMLDivElement | null) => {
    const prev = mountedNodesRef.current.get(key);
    if (prev && prev !== node) {
      rowObserverRef.current?.unobserve(prev);
      mountedNodesRef.current.delete(key);
    }
    if (node) {
      mountedNodesRef.current.set(key, node);
      rowObserverRef.current?.observe(node);
    }
  }, []);

  const handleScroll = useCallback(() => {
    if (scrollRafRef.current) return;
    scrollRafRef.current = window.requestAnimationFrame(() => {
      scrollRafRef.current = 0;
      syncRange();
    });
  }, [syncRange]);

  const rowCount = flatRows.length;
  const totalHeight = offsets[rowCount] ?? 0;
  const activeRange =
    range.start < rowCount && range.end <= rowCount
      ? range
      : computeVisibleRange(
          containerRef.current?.scrollTop ?? 0,
          containerRef.current?.clientHeight || FALLBACK_VIEWPORT_HEIGHT,
          offsets,
          rowCount,
        );
  const safeStart = Math.max(0, Math.min(activeRange.start, rowCount));
  const safeEnd = Math.max(safeStart, Math.min(activeRange.end, rowCount));
  const offsetY = offsets[safeStart] ?? 0;

  const visibleRows: ReactNode[] = [];
  for (let i = safeStart; i < safeEnd; i += 1) {
    const row = flatRows[i];
    if (row.kind === 'header') {
      visibleRows.push(
        <VirtualRowSlot key={row.key} rowKey={row.key} registerNode={registerRowNode}>
          <div
            className="cp-sec"
            data-collapsed={row.collapsed || undefined}
            style={{ borderTop: row.sectionIndex === 0 ? '0' : '1px solid var(--line)' }}
          >
            <CompactionSectionHead
              sectionIndex={row.sectionIndex}
              title={row.title}
              count={row.count}
              collapsed={row.collapsed}
              onToggleSection={onToggleSection}
            />
          </div>
        </VirtualRowSlot>,
      );
    } else {
      visibleRows.push(
        <VirtualRowSlot
          key={row.key}
          rowKey={row.key}
          registerNode={registerRowNode}
          paddingBottom={row.isLastInSection ? 14 : 11}
        >
          <CompactionItem
            raw={row.raw}
            itemKey={row.itemKey}
            expanded={expandedItems.has(row.itemKey)}
            onToggleExpand={onToggleExpandItem}
            caret={row.caret}
            asDiv
          />
        </VirtualRowSlot>,
      );
    }
  }

  return (
    <div ref={containerRef} className="cp-scroll" onScroll={handleScroll}>
      <div style={{ position: 'relative', width: '100%', height: totalHeight }}>
        <div
          role="list"
          style={{
            position: 'absolute',
            top: 0,
            left: 0,
            right: 0,
            transform: `translate3d(0, ${offsetY}px, 0)`,
          }}
        >
          {visibleRows}
        </div>
      </div>
    </div>
  );
});

const CompactionSections = memo(function CompactionSections({
  sections,
  collapsed,
  onToggleSection,
  expandedItems,
  onToggleExpandItem,
  live,
}: {
  sections: CompactionSection[];
  collapsed: Record<number, boolean>;
  onToggleSection: (index: number) => void;
  expandedItems: ReadonlySet<string>;
  onToggleExpandItem: (key: string) => void;
  live?: boolean;
}) {
  const totalItems = useMemo(
    () => sections.reduce((sum, section) => sum + section.items.length, 0),
    [sections],
  );

  if (totalItems > COMPACTION_VIRTUAL_THRESHOLD) {
    return (
      <VirtualizedCompactionList
        sections={sections}
        collapsed={collapsed}
        onToggleSection={onToggleSection}
        expandedItems={expandedItems}
        onToggleExpandItem={onToggleExpandItem}
        live={live}
      />
    );
  }

  return (
    <div className="cp-scroll">
      {sections.map((section, index) => {
        const isCollapsed = collapsed[index] ?? false;
        return (
          <section
            key={`${section.title}:${index}`}
            className="cp-sec"
            data-collapsed={isCollapsed || undefined}
          >
            <CompactionSectionHead
              sectionIndex={index}
              title={section.title}
              count={section.items.length}
              collapsed={isCollapsed}
              onToggleSection={onToggleSection}
            />
            <div className={cx('col', isCollapsed && 'shut')} aria-hidden={isCollapsed}>
              <div className="col-in">
                <ul className="cp-sec-list">
                  {section.items.map((item, itemIndex) => {
                    const itemKey = `${index}:${itemIndex}`;
                    return (
                      <CompactionItem
                        key={itemIndex}
                        raw={item}
                        itemKey={itemKey}
                        expanded={expandedItems.has(itemKey)}
                        onToggleExpand={onToggleExpandItem}
                        caret={
                          live &&
                          index === sections.length - 1 &&
                          itemIndex === section.items.length - 1
                        }
                      />
                    );
                  })}
                </ul>
              </div>
            </div>
          </section>
        );
      })}
    </div>
  );
});

function useCompactionSections(summary: string) {
  return useMemo(() => parseCompactionSections(summary), [summary]);
}

export function formatTokenCount(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0';
  if (tokens >= 1_000_000) return `${Number((tokens / 1_000_000).toFixed(1))}M`;
  if (tokens >= 1000) return `${Math.round(tokens / 1000)}k`;
  return String(Math.round(tokens));
}

export function CompactionStepRow({
  segment,
}: {
  segment: Extract<TurnSegment, { type: 'compaction' }>;
}) {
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

export const CompactionCard = memo(function CompactionCard({
  turn,
  live,
  onDelete,
}: {
  turn: Turn;
  live: boolean;
  onDelete?: () => void;
}) {
  const [open, setOpen] = useState(true);
  const [bodyMounted, setBodyMounted] = useState(true);
  const [collapsed, setCollapsed] = useState<Record<number, boolean>>({});
  const [expandedItems, setExpandedItems] = useState<Set<string>>(() => new Set());
  const meta = turn.compactionMeta;
  const sections = useCompactionSections(turn.content);
  const bodyId = useId();
  const cpIdx = meta?.checkpointIndex;
  const nextCp = meta?.nextCheckpoint ?? (cpIdx !== undefined ? cpIdx + 1 : undefined);
  const isInjected = useStore((state) => {
    if (cpIdx === undefined) return true;
    const compaction = state.activeConversation()?.compaction;
    const matchingCp = getCompactionCheckpoints(compaction).find((cp) => cp.index === cpIdx);
    return matchingCp ? isCompactionCheckpointInjected(matchingCp) : true;
  });

  useEffect(() => {
    if (open) {
      setBodyMounted(true);
      return;
    }
    const timer = window.setTimeout(() => setBodyMounted(false), 340);
    return () => window.clearTimeout(timer);
  }, [open]);

  const toggleOpen = useCallback(() => {
    if (!open) setBodyMounted(true);
    setOpen((prev) => !prev);
  }, [open]);

  const toggleSection = useCallback((index: number) => {
    setCollapsed((state) => ({ ...state, [index]: !(state[index] ?? false) }));
  }, []);

  const toggleExpandItem = useCallback((itemKey: string) => {
    setExpandedItems((prev) => {
      const next = new Set(prev);
      if (next.has(itemKey)) next.delete(itemKey);
      else next.add(itemKey);
      return next;
    });
  }, []);

  const handleCopy = useCallback(() => {
    void navigator.clipboard.writeText(turn.content).catch(() => {});
  }, [turn.content]);

  const title = live
    ? 'Compacting conversation…'
    : cpIdx !== undefined && nextCp !== undefined
      ? `Checkpoint ${cpIdx}.0 → ${nextCp}.0`
      : 'Compaction checkpoint';
  const sub =
    cpIdx !== undefined && nextCp !== undefined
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
          onCopy={live ? undefined : handleCopy}
          onDelete={live ? undefined : onDelete}
          onDeleteLabel="Remove this checkpoint card"
          open={open}
          onToggle={toggleOpen}
          headerId={`${bodyId}-head`}
          bodyId={`${bodyId}-body`}
        />
        <div className={cx('col', !open && 'shut')} aria-hidden={!open}>
          <div className="col-in">
            {bodyMounted && (turn.content || live) ? (
              <div className="cp-body-in" id={`${bodyId}-body`}>
                {turn.content ? (
                  <CompactionSections
                    sections={sections}
                    collapsed={collapsed}
                    onToggleSection={toggleSection}
                    expandedItems={expandedItems}
                    onToggleExpandItem={toggleExpandItem}
                    live={live}
                  />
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
});

export function RestoreCard({ turn, onDelete }: { turn: Turn; onDelete?: () => void }) {
  const [open, setOpen] = useState(true);
  const meta = turn.restoreMeta;
  const entries = meta?.entries ?? [];
  return (
    <div className="card" style={{ width: '100%', padding: 0, background: 'rgb(var(--c-field))' }}>
      <div style={{ display: 'flex', width: '100%', alignItems: 'center', gap: 8, padding: '8px 14px' }}>
        <button
          type="button"
          onClick={() => setOpen((value) => !value)}
          aria-expanded={open}
          style={{
            display: 'flex',
            minWidth: 0,
            flex: 1,
            alignItems: 'center',
            gap: 8,
            textAlign: 'left',
            background: 'none',
            border: 0,
            padding: 0,
            color: 'inherit',
          }}
        >
          <RotateCcw
            className="ic"
            style={{ width: 14, height: 14, flexShrink: 0, color: 'rgb(var(--c-accent))' }}
            aria-hidden="true"
          />
          <span
            style={{
              minWidth: 0,
              flex: 1,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
              fontSize: 12,
              fontWeight: 500,
              color: 'rgb(var(--c-ink))',
            }}
          >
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
            style={{
              width: 14,
              height: 14,
              flexShrink: 0,
              color: 'var(--faint)',
              transition: 'transform .2s',
              transform: open ? undefined : 'rotate(-90deg)',
            }}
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
            <ul
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: 2,
                padding: 0,
                margin: 0,
                listStyle: 'none',
                paddingBottom: 6,
              }}
            >
              {entries.map((entry) => (
                <li
                  key={`${entry.snapshotId}:${entry.path}`}
                  style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 11 }}
                >
                  <span
                    style={{
                      minWidth: 0,
                      flex: 1,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                      fontFamily: 'var(--f-mono)',
                      color: 'var(--muted)',
                    }}
                    title={entry.path}
                  >
                    {entry.path}
                  </span>
                  <span style={{ flexShrink: 0, color: 'var(--faint)' }}>→ {entry.label}</span>
                </li>
              ))}
            </ul>
            {meta?.diff ? (
              <div
                className="inner-scroll"
                style={{
                  maxHeight: 288,
                  overflow: 'auto',
                  borderRadius: 'var(--r-md)',
                  border: '1px solid var(--line)',
                }}
              >
                <SplitDiff diff={meta.diff} />
              </div>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}
