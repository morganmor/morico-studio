import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent, MouseEvent, ReactNode } from 'react';
import { Check, Clock3, Copy, Loader2, Waypoints } from '../icons';
import type { TurnSegment, TurnSteerPart } from '../../types';
import { attachmentRefUrl, renderableRefUrl } from '../../lib/api';
import { useStore } from '../../store/useStore';
import { Markdown } from '../Markdown';
import { Modal, Tip, cx } from '../ui';

export function Md(props: { content: string; breakLines?: boolean; className?: string }) {
  return <Markdown {...props} />;
}

export function LiveCaret() {
  return <span className="caret" aria-hidden="true" />;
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

export const StreamText = memo(function StreamText({
  text,
  live,
  className,
}: {
  text: string;
  live: boolean;
  className?: string;
}) {
  if (!live) return <Md content={text} className={className} />;
  const { prefix, tail } = splitStablePrefix(text);
  if (!prefix) {
    return (
      <div className={cx('md-live', className)}>
        <Md content={text} className={className} />
        <LiveCaret />
      </div>
    );
  }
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

export function CopyButton({ text }: { text: string }) {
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

export function CollapsePanel({
  open,
  children,
  className,
}: {
  open: boolean;
  children: ReactNode;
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
    <div className={cx('col', !open && 'shut', className)} aria-hidden={!open}>
      <div className="col-in">{contentMounted ? children : null}</div>
    </div>
  );
}

const USER_BUBBLE_COLLAPSED_MAX_PX = 300;
const USER_BUBBLE_PADDING_Y_PX = 16;
const USER_BUBBLE_VISIBLE_BODY_PX = USER_BUBBLE_COLLAPSED_MAX_PX - USER_BUBBLE_PADDING_Y_PX;
const USER_BUBBLE_OVERFLOW_THRESHOLD_PX = USER_BUBBLE_VISIBLE_BODY_PX + 28;

export function CollapsibleUserBubble({
  children,
  className,
  style,
  disabled = false,
  measureKey,
}: {
  children: ReactNode;
  className?: string;
  style?: CSSProperties;
  disabled?: boolean;
  measureKey?: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);
  const bubbleRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (disabled) {
      setOverflows(false);
      return;
    }
    const bodyEl = bodyRef.current;
    if (!bodyEl) return;

    const measure = () => {
      const next = bodyEl.scrollHeight > USER_BUBBLE_OVERFLOW_THRESHOLD_PX;
      setOverflows((prev) => (prev === next ? prev : next));
    };

    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(bodyEl);
    return () => observer.disconnect();
  }, [disabled, measureKey]);

  const collapsible = !disabled && overflows;
  const clipped = collapsible && !expanded;

  const toggleExpanded = () => {
    if (!collapsible) return;
    setExpanded((prev) => {
      const next = !prev;
      if (!next) {
        const bubble = bubbleRef.current;
        const scroller = bubble?.closest('.chat-scroll');
        if (bubble && scroller) {
          const bubbleRect = bubble.getBoundingClientRect();
          const scrollerRect = scroller.getBoundingClientRect();
          if (bubbleRect.top < scrollerRect.top) {
            requestAnimationFrame(() => {
              bubble.scrollIntoView({ block: 'nearest' });
            });
          }
        }
      }
      return next;
    });
  };

  const handleClick = (event: MouseEvent<HTMLDivElement>) => {
    if (!collapsible) return;
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) return;
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest('a, button, input, textarea, summary, [data-no-bubble-toggle]')) return;
    toggleExpanded();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!collapsible || event.target !== event.currentTarget) return;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      toggleExpanded();
    }
  };

  return (
    <div
      ref={bubbleRef}
      className={cx('ub', className, collapsible && 'is-collapsible', clipped && 'is-clipped')}
      style={style}
      onClick={collapsible ? handleClick : undefined}
      onKeyDown={collapsible ? handleKeyDown : undefined}
      tabIndex={collapsible ? 0 : undefined}
      aria-expanded={collapsible ? expanded : undefined}
    >
      <div ref={bodyRef} className="ub-body">
        {children}
      </div>
      {clipped ? <div className="ub-veil" aria-hidden="true" /> : null}
    </div>
  );
}

export function PendingSteerBubble({
  text,
  parts,
}: {
  text: string;
  parts?: TurnSteerPart[];
}) {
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
              style={{
                maxHeight: 160,
                maxWidth: '100%',
                borderRadius: 'var(--r-lg)',
                border: '1px solid var(--line)',
                objectFit: 'contain',
              }}
            />
          ))}
        </div>
      ) : null}
      {text.trim() ? (
        <CollapsibleUserBubble
          measureKey={text}
          style={{
            width: '100%',
            borderRadius: 'var(--r-lg) var(--r-lg) 4px var(--r-lg)',
            borderColor: 'rgb(var(--c-accent) / 0.35)',
            background: 'color-mix(in srgb, var(--c-accent-soft) 60%, rgb(var(--c-field)))',
            ['--ub-veil-bg' as string]: 'color-mix(in srgb, var(--c-accent-soft) 60%, rgb(var(--c-field)))',
            opacity: 0.96,
          }}
        >
          <Md content={text} breakLines />
        </CollapsibleUserBubble>
      ) : null}
    </div>
  );
}

export function SteerBubble({
  entry,
  offset,
}: {
  entry: { id: string; text: string; parts?: TurnSteerPart[] };
  offset: number;
}) {
  const images = (entry.parts ?? []).filter((part) => part.type === 'image_url');
  return (
    <div
      className="msg u steer-msg"
      style={offset ? { transform: `translateY(${offset}px)` } : undefined}
    >
      <div className="steer-msg-head">
        <Waypoints
          className="ic"
          style={{ width: 12, height: 12, color: 'rgb(var(--c-accent))' }}
          aria-hidden="true"
        />
        <span>You</span>
      </div>
      {images.length > 0 ? (
        <div className="ufiles" style={{ maxWidth: '82%', marginBottom: 0 }}>
          {images.map((image, index) => (
            <img
              key={index}
              src={image.type === 'image_url' ? renderableRefUrl(image.image_url.url) : ''}
              alt="Steered image"
              style={{
                maxHeight: 160,
                maxWidth: '100%',
                borderRadius: 'var(--r-lg)',
                border: '1px solid var(--line)',
                objectFit: 'contain',
              }}
            />
          ))}
        </div>
      ) : null}
      {entry.text.trim() ? (
        <CollapsibleUserBubble className="steer-msg-bubble" measureKey={entry.text}>
          <Md content={entry.text} breakLines />
        </CollapsibleUserBubble>
      ) : null}
    </div>
  );
}

export function buildLastVisualSegmentMap(segments: TurnSegment[]): Map<string, unknown> {
  const map = new Map<string, unknown>();
  for (const segment of segments) {
    if (segment.type === 'tool' && segment.visual?.id) map.set(segment.visual.id, segment);
  }
  return map;
}

export function isSupersededVisual(
  segment: TurnSegment,
  lastVisualSegmentById: Map<string, unknown>,
): boolean {
  if (segment.type !== 'tool' || !segment.visual?.id) return false;
  const last = lastVisualSegmentById.get(segment.visual.id);
  return last !== undefined && last !== segment;
}

export function renderableToolImages(
  images:
    | Array<{ mime: string; dataUrl?: string; dataRef?: { hash: string; mime: string } }>
    | undefined,
): string[] {
  if (!images) return [];
  const urls: string[] = [];
  for (const image of images) {
    const src =
      image.dataUrl ??
      (image.dataRef ? attachmentRefUrl(image.dataRef.hash, image.dataRef.mime) : null);
    if (src) urls.push(renderableRefUrl(src));
  }
  return urls;
}

export function localImageUrls(segment: TurnSegment): string[] {
  if (segment.type !== 'tool' || segment.toolName !== 'image') return [];
  return renderableToolImages(
    (segment as { toolImages?: Parameters<typeof renderableToolImages>[0] }).toolImages,
  );
}

export function GeneratedImageStrip({ urls }: { urls: string[] }) {
  const [preview, setPreview] = useState<string | null>(null);
  const [primary, ...extras] = urls;
  return (
    <div style={{ marginTop: 10, marginBottom: 6, minWidth: 0 }}>
      <img
        src={primary}
        alt="Generated image"
        onClick={() => setPreview(primary)}
        style={{
          display: 'block',
          maxWidth: 440,
          maxHeight: 440,
          borderRadius: 'var(--r-lg)',
          border: '1px solid var(--line)',
          cursor: 'zoom-in',
          background: 'rgb(var(--c-canvas))',
        }}
      />
      {extras.length > 0 ? (
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 8 }}>
          {extras.map((url, index) => (
            <img
              key={url}
              src={url}
              alt={`Generated image ${index + 2}`}
              onClick={() => setPreview(url)}
              style={{
                height: 96,
                maxWidth: '100%',
                borderRadius: 'var(--r-md)',
                border: '1px solid var(--line)',
                cursor: 'zoom-in',
              }}
            />
          ))}
        </div>
      ) : null}
      <Modal open={preview !== null} onClose={() => setPreview(null)} title="Generated image">
        {preview ? (
          <img
            src={preview}
            alt="Generated image"
            style={{
              maxWidth: '100%',
              maxHeight: '70vh',
              borderRadius: 'var(--r-md)',
              display: 'block',
              margin: '0 auto',
            }}
          />
        ) : null}
      </Modal>
    </div>
  );
}

export function formatProcessingMs(ms: number): string {
  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${pad(hours)}.${pad(minutes)}.${pad(seconds)}`;
}

export const LiveProcessingTimer = memo(function LiveProcessingTimer({
  withIcon = false,
}: {
  withIcon?: boolean;
}) {
  const activeId = useStore((state) => state.activeId);
  const runStartedAt = useStore((state) =>
    state.activeId ? state.genStartedAt[state.activeId] : undefined,
  );
  const tps = useStore((state) =>
    withIcon && state.activeId ? state.liveContext[state.activeId]?.tokensPerSec : undefined,
  );
  const streamPhase = useStore((state) =>
    withIcon && state.activeId ? state.liveContext[state.activeId]?.streamPhase : undefined,
  );
  const outTokens = useStore((state) =>
    withIcon && state.activeId ? state.liveContext[state.activeId]?.streamOutputTokens : undefined,
  );
  const reasonTokens = useStore((state) =>
    withIcon && state.activeId
      ? state.liveContext[state.activeId]?.streamReasoningTokens
      : undefined,
  );
  const ttftMs = useStore((state) =>
    withIcon && state.activeId ? state.liveContext[state.activeId]?.ttftMs : undefined,
  );
  const lastTelemetryRef = useRef<{
    runKey: string;
    tps?: number;
    outTokens: number;
    reasonTokens: number;
    ttftMs?: number;
  }>({ runKey: '', outTokens: 0, reasonTokens: 0 });
  const runKey = `${activeId ?? ''}::${runStartedAt ?? 0}`;
  if (lastTelemetryRef.current.runKey !== runKey) {
    lastTelemetryRef.current = { runKey, outTokens: 0, reasonTokens: 0 };
  }
  if (typeof tps === 'number' && tps > 0) {
    lastTelemetryRef.current.tps = tps;
  }
  if (typeof outTokens === 'number' && outTokens > lastTelemetryRef.current.outTokens) {
    lastTelemetryRef.current.outTokens = outTokens;
  }
  if (typeof reasonTokens === 'number' && reasonTokens > lastTelemetryRef.current.reasonTokens) {
    lastTelemetryRef.current.reasonTokens = reasonTokens;
  }
  if (typeof ttftMs === 'number' && ttftMs >= 0) {
    lastTelemetryRef.current.ttftMs = ttftMs;
  }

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

  if (!withIcon) {
    return (
      <Tip label="Processing time (live)">
        <span
          style={{
            marginLeft: 4,
            fontSize: 12.5,
            fontVariantNumeric: 'tabular-nums',
            color: 'var(--faint)',
          }}
        >
          {formatProcessingMs(liveElapsedMs)}
        </span>
      </Tip>
    );
  }

  const activeTps = typeof tps === 'number' && tps > 0;
  const displayTps = activeTps ? tps : (lastTelemetryRef.current.tps ?? 0);
  const hasDisplayTps = displayTps > 0;
  const displayOutTokens = Math.max(outTokens ?? 0, lastTelemetryRef.current.outTokens);
  const displayReasonTokens = Math.max(reasonTokens ?? 0, lastTelemetryRef.current.reasonTokens);
  const liveTokens = displayOutTokens + displayReasonTokens;
  const displayTtftMs =
    typeof ttftMs === 'number' && ttftMs >= 0 ? ttftMs : lastTelemetryRef.current.ttftMs;
  const speedLabel = hasDisplayTps
    ? `${displayTps.toFixed(1)} tok/s`
    : streamPhase === 'tool'
      ? 'running tool…'
      : streamPhase === 'thinking'
        ? 'reasoning…'
        : '0.0 tok/s';

  return (
    <div className="live-telemetry-bar" role="status" aria-live="off">
      <Tip label="Elapsed processing duration">
        <span className="lt-item">
          <Clock3 className="ic" style={{ width: 13, height: 13 }} aria-hidden="true" />
          {formatProcessingMs(liveElapsedMs)}
        </span>
      </Tip>
      <span className="lt-sep" aria-hidden="true" />
      <Tip label="Real-time token generation speed (text, reasoning & tool calls)">
        <span className="tps-pill">
          <span className="tps-bars" aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
          {speedLabel}
        </span>
      </Tip>
      {liveTokens > 0 ? (
        <>
          <span className="lt-sep" aria-hidden="true" />
          <Tip
            label={
              displayReasonTokens > 0
                ? `Output & tools ${displayOutTokens.toLocaleString()} · Reasoning ${displayReasonTokens.toLocaleString()}`
                : 'Tokens generated in this turn (text, reasoning & tool calls)'
            }
          >
            <span className="lt-item">{liveTokens.toLocaleString()} tok</span>
          </Tip>
        </>
      ) : null}
      {typeof displayTtftMs === 'number' && displayTtftMs >= 0 ? (
        <>
          <span className="lt-sep" aria-hidden="true" />
          <Tip label="Time to First Token (first token latency)">
            <span className="lt-item" style={{ color: 'var(--faint)' }}>
              TTFT {displayTtftMs >= 1000 ? `${(displayTtftMs / 1000).toFixed(2)}s` : `${Math.round(displayTtftMs)}ms`}
            </span>
          </Tip>
        </>
      ) : null}
    </div>
  );
});
