import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from 'react';

import {
  parseUnifiedDiff,
  toSplitRows,
  type DiffRow,
  type ParsedDiffFile,
  type SplitRow,
} from '../lib/diffParse';
import { cx } from './ui';

export type DiffMode = 'split' | 'inline';

const FILE_HEADER_HEIGHT = 30;
const HUNK_HEADER_HEIGHT = 24;
const NOTE_ROW_HEIGHT = 22;
const CODE_LINE_HEIGHT = 20;
const OVERSCAN_ROWS = 18;
const DEFAULT_VIEWPORT_HEIGHT = 420;
const CHAR_WIDTH_PX = 7.1;

type FlatSplitItem =
  | { kind: 'file'; path: string; added: number; removed: number }
  | { kind: 'hunk'; header: string }
  | { kind: 'note'; text: string }
  | { kind: 'row'; row: SplitRow };

type FlatInlineItem =
  | { kind: 'file'; path: string; added: number; removed: number }
  | { kind: 'hunk'; header: string }
  | { kind: 'note'; text: string }
  | { kind: 'row'; row: DiffRow };

function lowerBound(offsets: Float64Array, value: number): number {
  let lo = 0;
  let hi = offsets.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (offsets[mid] < value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function computeWindowRange(
  offsets: Float64Array,
  count: number,
  scrollTop: number,
  viewportHeight: number,
): { start: number; end: number } {
  if (count <= 0) return { start: 0, end: 0 };
  const totalHeight = offsets[count];
  const vh = Math.max(1, viewportHeight);
  const maxScroll = Math.max(0, totalHeight - vh);
  const clampedTop = Math.min(Math.max(0, scrollTop), maxScroll);
  const rawStart = Math.max(0, lowerBound(offsets, clampedTop) - 1);
  const rawEnd = Math.min(count, lowerBound(offsets, clampedTop + vh) + 1);
  return {
    start: Math.max(0, rawStart - OVERSCAN_ROWS),
    end: Math.min(count, rawEnd + OVERSCAN_ROWS),
  };
}

function estimateWrappedRowHeight(
  textLen: number,
  charsPerLine: number,
  baseHeight: number,
): number {
  if (textLen <= charsPerLine) return baseHeight;
  const visualLines = Math.max(1, Math.ceil(textLen / Math.max(8, charsPerLine)));
  return visualLines * baseHeight;
}

export function SplitDiff({
  diff,
  files: preParsed,
  onlyPath,
  mode: modeProp,
  fillHeight = false,
}: {
  diff?: string;
  files?: ParsedDiffFile[];
  onlyPath?: string;
  mode?: DiffMode;
  fillHeight?: boolean;
}) {
  const [internalMode, setInternalMode] = useState<DiffMode>(modeProp ?? 'split');
  const [wrap, setWrap] = useState(false);
  const mode = modeProp ?? internalMode;

  const files = useMemo(() => {
    const parsed = preParsed ?? parseUnifiedDiff(diff ?? '');
    return onlyPath ? parsed.filter((file) => file.path === onlyPath) : parsed;
  }, [diff, preParsed, onlyPath]);

  const totalCodeLines = useMemo(() => {
    let count = 0;
    for (const file of files) {
      for (const hunk of file.hunks) {
        count += hunk.rows.length;
      }
    }
    return count;
  }, [files]);

  if (files.length === 0) {
    return (
      <p style={{ padding: '8px 12px', fontSize: 11.5, color: 'var(--faint)' }}>
        No line detail to show (the change may be binary, or the diff was not captured for this
        tool).
      </p>
    );
  }

  return (
    <div className={cx('sd-root', fillHeight && 'fill')}>
      <div className="sd-head">
        <span className="sd-meta">
          {totalCodeLines.toLocaleString()} {totalCodeLines === 1 ? 'line' : 'lines'}
        </span>
        {modeProp === undefined ? (
          <div className="sd-seg">
            <button
              type="button"
              onClick={() => setInternalMode('split')}
              className={cx(mode === 'split' && 'on')}
            >
              Split
            </button>
            <button
              type="button"
              onClick={() => setInternalMode('inline')}
              className={cx(mode === 'inline' && 'on')}
            >
              Inline
            </button>
          </div>
        ) : null}
        <button
          type="button"
          onClick={() => setWrap((value) => !value)}
          className="sd-wrap"
        >
          {wrap ? 'Wrap' : 'Scroll'}
        </button>
      </div>
      {mode === 'inline' ? (
        <WindowedInlineDiff files={files} wrap={wrap} fillHeight={fillHeight} />
      ) : (
        <WindowedSplitDiff files={files} wrap={wrap} fillHeight={fillHeight} />
      )}
    </div>
  );
}

function WindowedSplitDiff({
  files,
  wrap,
  fillHeight,
}: {
  files: ParsedDiffFile[];
  wrap: boolean;
  fillHeight: boolean;
}) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const [vpSize, setVpSize] = useState<{ width: number; height: number }>({
    width: 480,
    height: DEFAULT_VIEWPORT_HEIGHT,
  });

  const { items, maxBeforeChars, maxAfterChars } = useMemo(() => {
    const flat: FlatSplitItem[] = [];
    let maxBefore = 0;
    let maxAfter = 0;
    for (const file of files) {
      flat.push({ kind: 'file', path: file.path, added: file.added, removed: file.removed });
      for (const hunk of file.hunks) {
        flat.push({ kind: 'hunk', header: hunk.header });
        const splitRows = toSplitRows(hunk.rows);
        for (const row of splitRows) {
          if (row.kind === 'note') {
            flat.push({ kind: 'note', text: row.text ?? '' });
          } else {
            if (row.before && row.before.text.length > maxBefore) maxBefore = row.before.text.length;
            if (row.after && row.after.text.length > maxAfter) maxAfter = row.after.text.length;
            flat.push({ kind: 'row', row });
          }
        }
      }
    }
    return { items: flat, maxBeforeChars: maxBefore, maxAfterChars: maxAfter };
  }, [files]);

  const { offsets, heights, totalHeight } = useMemo(() => {
    const count = items.length;
    const off = new Float64Array(count + 1);
    const hts = new Uint16Array(count);
    const colWidth = Math.max(80, (vpSize.width - 96) / 2 - 16);
    const charsPerLine = Math.max(8, Math.floor(colWidth / CHAR_WIDTH_PX));

    let y = 0;
    for (let i = 0; i < count; i += 1) {
      off[i] = y;
      const item = items[i];
      let h = CODE_LINE_HEIGHT;
      if (item.kind === 'file') {
        h = FILE_HEADER_HEIGHT;
      } else if (item.kind === 'hunk') {
        h = HUNK_HEADER_HEIGHT;
      } else if (item.kind === 'note') {
        h = wrap ? estimateWrappedRowHeight(item.text.length, charsPerLine * 2, NOTE_ROW_HEIGHT) : NOTE_ROW_HEIGHT;
      } else if (wrap) {
        const beforeLen = item.row.before ? item.row.before.text.length + 1 : 0;
        const afterLen = item.row.after ? item.row.after.text.length + 1 : 0;
        h = estimateWrappedRowHeight(Math.max(beforeLen, afterLen), charsPerLine, CODE_LINE_HEIGHT);
      }
      hts[i] = h;
      y += h;
    }
    off[count] = y;
    return { offsets: off, heights: hts, totalHeight: y };
  }, [items, wrap, vpSize.width]);

  const [range, setRange] = useState<{ start: number; end: number }>(() =>
    computeWindowRange(offsets, items.length, 0, vpSize.height),
  );

  const syncRange = useCallback(() => {
    const el = viewportRef.current;
    const scrollTop = el ? el.scrollTop : 0;
    const vh = el && el.clientHeight > 0 ? el.clientHeight : vpSize.height;
    const next = computeWindowRange(offsets, items.length, scrollTop, vh);
    setRange((prev) => (prev.start === next.start && prev.end === next.end ? prev : next));
  }, [offsets, items.length, vpSize.height]);

  useLayoutEffect(() => {
    if (viewportRef.current) viewportRef.current.scrollTop = 0;
  }, [files]);

  useLayoutEffect(() => {
    syncRange();
  }, [syncRange]);

  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const measure = () => {
      const w = el.clientWidth;
      const h = el.clientHeight;
      if (w > 0 && h > 0) {
        setVpSize((prev) => (prev.width === w && prev.height === h ? prev : { width: w, height: h }));
      }
      syncRange();
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [syncRange]);

  const clampedStart = Math.max(0, Math.min(range.start, items.length));
  const clampedEnd = Math.max(clampedStart, Math.min(range.end, items.length));
  const offsetY = offsets[clampedStart] ?? 0;

  const { gridStyle, spacerWidth } = useMemo(() => {
    if (wrap) return { gridStyle: undefined as CSSProperties | undefined, spacerWidth: '100%' };
    const leftCh = maxBeforeChars > 0 ? Math.max(24, maxBeforeChars + 3) : 0;
    const rightCh = maxAfterChars > 0 ? Math.max(24, maxAfterChars + 3) : 0;
    const leftCol = leftCh > 0 ? `minmax(${leftCh}ch, 1fr)` : '2.25rem';
    const rightCol = rightCh > 0 ? `minmax(${rightCh}ch, 1fr)` : '2.25rem';
    const extraRem = (leftCh === 0 ? 2.25 : 0) + (rightCh === 0 ? 2.25 : 0) + 6.5;
    return {
      gridStyle: {
        gridTemplateColumns: `2.75rem ${leftCol} 2.75rem ${rightCol}`,
        width: '100%',
      } as CSSProperties,
      spacerWidth: `max(100%, calc(${leftCh + rightCh}ch + ${extraRem}rem))`,
    };
  }, [wrap, maxBeforeChars, maxAfterChars]);

  const visibleSlice = [];
  for (let i = clampedStart; i < clampedEnd; i += 1) {
    const item = items[i];
    const rowH = heights[i];
    if (item.kind === 'file') {
      visibleSlice.push(
        <div key={i} className="sd-fhead" style={{ gridColumn: '1 / -1', height: rowH }}>
          <span
            style={{
              minWidth: 0,
              flex: 1,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
              fontFamily: 'var(--f-mono)',
              fontSize: 11.5,
              color: 'rgb(var(--c-ink))',
            }}
          >
            {item.path}
          </span>
          <span
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              fontSize: 11,
              fontWeight: 500,
              fontVariantNumeric: 'tabular-nums',
              flexShrink: 0,
            }}
          >
            <span style={{ color: 'rgb(var(--c-ok))' }}>+{item.added}</span>
            <span style={{ color: 'rgb(var(--c-danger))' }}>−{item.removed}</span>
          </span>
        </div>,
      );
      continue;
    }
    if (item.kind === 'hunk') {
      visibleSlice.push(
        <div key={i} className="sd-hunk" style={{ gridColumn: '1 / -1', height: rowH }}>
          {item.header}
        </div>,
      );
      continue;
    }
    if (item.kind === 'note') {
      visibleSlice.push(
        <div
          key={i}
          className="sd-note"
          style={wrap ? { minHeight: rowH } : { height: rowH }}
        >
          {item.text}
        </div>,
      );
      continue;
    }

    const row = item.row;
    const isCtx = row.kind === 'ctx';
    const beforeBg = isCtx
      ? undefined
      : row.kind === 'del'
        ? { background: 'rgb(var(--c-danger) / 0.1)' }
        : { background: 'rgb(var(--c-danger) / 0.05)' };
    const afterBg = isCtx
      ? undefined
      : row.kind === 'add'
        ? { background: 'rgb(var(--c-ok) / 0.1)' }
        : { background: 'rgb(var(--c-ok) / 0.05)' };

    visibleSlice.push(
      <div
        key={i}
        className="sd-row"
        style={wrap ? { minHeight: rowH } : { height: rowH }}
      >
        <div className="sd-no" style={beforeBg}>
          {row.before?.no ?? ''}
        </div>
        <div
          className={cx('sd-cell', wrap && 'wrap')}
          style={{ ...beforeBg, color: isCtx ? 'var(--muted)' : 'rgb(var(--c-danger))' }}
        >
          {row.before ? `${isCtx ? ' ' : '−'}${row.before.text}` : ''}
        </div>
        <div className="sd-no" style={afterBg}>
          {row.after?.no ?? ''}
        </div>
        <div
          className={cx('sd-cell', wrap && 'wrap')}
          style={{ ...afterBg, color: isCtx ? 'var(--muted)' : 'rgb(var(--c-ok))' }}
        >
          {row.after ? `${isCtx ? ' ' : '+'}${row.after.text}` : ''}
        </div>
      </div>,
    );
  }

  return (
    <div
      ref={viewportRef}
      className="sd-viewport inner-scroll sd-scroll"
      onScroll={syncRange}
      style={fillHeight ? undefined : { maxHeight: DEFAULT_VIEWPORT_HEIGHT }}
    >
      <div style={{ position: 'relative', height: totalHeight, width: spacerWidth, minWidth: '100%' }}>
        <div
          className={cx('sd-grid', wrap ? 'wrap' : 'nowrap')}
          style={{
            ...gridStyle,
            position: 'absolute',
            top: 0,
            left: 0,
            right: 0,
            transform: `translate3d(0, ${offsetY}px, 0)`,
            willChange: 'transform',
          }}
        >
          {visibleSlice}
        </div>
      </div>
    </div>
  );
}

function WindowedInlineDiff({
  files,
  wrap,
  fillHeight,
}: {
  files: ParsedDiffFile[];
  wrap: boolean;
  fillHeight: boolean;
}) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const [vpSize, setVpSize] = useState<{ width: number; height: number }>({
    width: 480,
    height: DEFAULT_VIEWPORT_HEIGHT,
  });

  const { items, maxLineChars } = useMemo(() => {
    const flat: FlatInlineItem[] = [];
    let maxChars = 0;
    for (const file of files) {
      flat.push({ kind: 'file', path: file.path, added: file.added, removed: file.removed });
      for (const hunk of file.hunks) {
        flat.push({ kind: 'hunk', header: hunk.header });
        for (const row of hunk.rows) {
          if (row.kind === 'note') {
            flat.push({ kind: 'note', text: row.text });
          } else {
            if (row.text.length > maxChars) maxChars = row.text.length;
            flat.push({ kind: 'row', row });
          }
        }
      }
    }
    return { items: flat, maxLineChars: maxChars };
  }, [files]);

  const { offsets, heights, totalHeight } = useMemo(() => {
    const count = items.length;
    const off = new Float64Array(count + 1);
    const hts = new Uint16Array(count);
    const colWidth = Math.max(120, vpSize.width - 68);
    const charsPerLine = Math.max(12, Math.floor(colWidth / CHAR_WIDTH_PX));

    let y = 0;
    for (let i = 0; i < count; i += 1) {
      off[i] = y;
      const item = items[i];
      let h = CODE_LINE_HEIGHT;
      if (item.kind === 'file') {
        h = FILE_HEADER_HEIGHT;
      } else if (item.kind === 'hunk') {
        h = HUNK_HEADER_HEIGHT;
      } else if (item.kind === 'note') {
        h = wrap ? estimateWrappedRowHeight(item.text.length, charsPerLine, NOTE_ROW_HEIGHT) : NOTE_ROW_HEIGHT;
      } else if (wrap) {
        h = estimateWrappedRowHeight(item.row.text.length + 2, charsPerLine, CODE_LINE_HEIGHT);
      }
      hts[i] = h;
      y += h;
    }
    off[count] = y;
    return { offsets: off, heights: hts, totalHeight: y };
  }, [items, wrap, vpSize.width]);

  const [range, setRange] = useState<{ start: number; end: number }>(() =>
    computeWindowRange(offsets, items.length, 0, vpSize.height),
  );

  const syncRange = useCallback(() => {
    const el = viewportRef.current;
    const scrollTop = el ? el.scrollTop : 0;
    const vh = el && el.clientHeight > 0 ? el.clientHeight : vpSize.height;
    const next = computeWindowRange(offsets, items.length, scrollTop, vh);
    setRange((prev) => (prev.start === next.start && prev.end === next.end ? prev : next));
  }, [offsets, items.length, vpSize.height]);

  useLayoutEffect(() => {
    if (viewportRef.current) viewportRef.current.scrollTop = 0;
  }, [files]);

  useLayoutEffect(() => {
    syncRange();
  }, [syncRange]);

  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const measure = () => {
      const w = el.clientWidth;
      const h = el.clientHeight;
      if (w > 0 && h > 0) {
        setVpSize((prev) => (prev.width === w && prev.height === h ? prev : { width: w, height: h }));
      }
      syncRange();
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [syncRange]);

  const clampedStart = Math.max(0, Math.min(range.start, items.length));
  const clampedEnd = Math.max(clampedStart, Math.min(range.end, items.length));
  const offsetY = offsets[clampedStart] ?? 0;
  const contentMinWidth = wrap ? '100%' : `max(100%, ${Math.max(32, maxLineChars + 10)}ch)`;

  const visibleSlice = [];
  for (let i = clampedStart; i < clampedEnd; i += 1) {
    const item = items[i];
    const rowH = heights[i];
    if (item.kind === 'file') {
      visibleSlice.push(
        <div key={i} className="sd-fhead" style={{ height: rowH }}>
          <span
            style={{
              minWidth: 0,
              flex: 1,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
              fontFamily: 'var(--f-mono)',
              fontSize: 11.5,
              color: 'rgb(var(--c-ink))',
            }}
          >
            {item.path}
          </span>
          <span
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              fontSize: 11,
              fontWeight: 500,
              fontVariantNumeric: 'tabular-nums',
              flexShrink: 0,
            }}
          >
            <span style={{ color: 'rgb(var(--c-ok))' }}>+{item.added}</span>
            <span style={{ color: 'rgb(var(--c-danger))' }}>−{item.removed}</span>
          </span>
        </div>,
      );
      continue;
    }
    if (item.kind === 'hunk') {
      visibleSlice.push(
        <div key={i} className="sd-hunk" style={{ height: rowH }}>
          {item.header}
        </div>,
      );
      continue;
    }
    if (item.kind === 'note') {
      visibleSlice.push(
        <div key={i} className="sd-note" style={wrap ? { minHeight: rowH } : { height: rowH }}>
          {item.text}
        </div>,
      );
      continue;
    }
    const row = item.row;
    const cls = row.kind === 'add' ? 'add' : row.kind === 'del' ? 'del' : 'ctx';
    const prefix = row.kind === 'add' ? '+ ' : row.kind === 'del' ? '− ' : '  ';
    const lineNo = row.kind === 'del' ? row.beforeNo : (row.afterNo ?? row.beforeNo);

    visibleSlice.push(
      <div
        key={i}
        className={`sd-inline-row ${cls}`}
        style={wrap ? { minHeight: rowH } : { height: rowH }}
      >
        <span className="sd-inline-no">{lineNo ?? ''}</span>
        <span className={cx('sd-inline-text', wrap && 'wrap')}>
          {prefix}
          {row.text}
        </span>
      </div>,
    );
  }

  return (
    <div
      ref={viewportRef}
      className="sd-viewport inner-scroll sd-scroll"
      onScroll={syncRange}
      style={fillHeight ? undefined : { maxHeight: DEFAULT_VIEWPORT_HEIGHT }}
    >
      <div style={{ position: 'relative', height: totalHeight, width: contentMinWidth, minWidth: '100%' }}>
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
          {visibleSlice}
        </div>
      </div>
    </div>
  );
}
