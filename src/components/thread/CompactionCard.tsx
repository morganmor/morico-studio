import { useEffect, useId, useMemo, useState } from 'react';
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
        <button
          type="button"
          className="cp-more"
          aria-expanded={!clamped}
          onClick={() => setClamped((value) => !value)}
        >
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
  const copy = async () => {
    if (!onCopy) return;
    onCopy();
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  };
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
}

function CompactionSections({
  sections,
  live,
}: {
  sections: { title: string; items: string[] }[];
  live?: boolean;
}) {
  const [collapsed, setCollapsed] = useState<Record<number, boolean>>({});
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
                      caret={
                        live &&
                        index === sections.length - 1 &&
                        itemIndex === section.items.length - 1
                      }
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

export function CompactionCard({
  turn,
  live,
  onDelete,
}: {
  turn: Turn;
  live: boolean;
  onDelete?: () => void;
}) {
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
          onCopy={
            live
              ? undefined
              : () => {
                  void navigator.clipboard.writeText(turn.content).catch(() => {});
                }
          }
          onDelete={live ? undefined : onDelete}
          onDeleteLabel="Remove this checkpoint card"
          open={open}
          onToggle={() => setOpen((value) => !value)}
          headerId={`${bodyId}-head`}
          bodyId={`${bodyId}-body`}
        />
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
