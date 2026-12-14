import { useEffect, useMemo, useState } from 'react';
import {
  Bell,
  Braces,
  ChevronDown,
  Cpu,
  Filter,
  ImageIcon,
  Paperclip,
  PlugZap,
  SquareTerminal,
  Target,
  User,
} from '../icons';
import type { TurnInjection } from '../../types';
import {
  buildCompactionSystemInjection,
  COMPACTION_INJECTION_ID,
} from '../../../shared/compactionChain';
import { getCompactionCheckpoints } from '../../lib/compaction';
import { useStore } from '../../store/useStore';
import { cx } from '../ui';

function injectionIcon(title: string): typeof PlugZap {
  const t = title.toLowerCase();
  if (t.includes('attachment')) return Paperclip;
  if (t.includes('goal') || t.includes('plan')) return Target;
  if (t.includes('image')) return ImageIcon;
  if (t.includes('reminder')) return Bell;
  if (t.includes('model') || t.includes('capabilit')) return Cpu;
  if (t.includes('structured')) return Braces;
  if (t.includes('mcp')) return PlugZap;
  if (t.includes('classifier')) return Filter;
  if (t.includes('operator')) return User;
  return SquareTerminal;
}

export function InjectionGroupCard({ injections }: { injections: TurnInjection[] }) {
  const [open, setOpen] = useState(false);
  const [allRows, setAllRows] = useState<Record<string, boolean>>({});
  const [contentMounted, setContentMounted] = useState(false);
  const activeCompaction = useStore((state) => state.activeConversation()?.compaction);
  const liveCompactionInjection = useMemo(
    () => buildCompactionSystemInjection(activeCompaction),
    [activeCompaction],
  );
  const compactionCps = useMemo(
    () => getCompactionCheckpoints(activeCompaction),
    [activeCompaction],
  );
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

  const systemPrompts = effectiveInjections.filter((injection) =>
    /system prompt/i.test(injection.title),
  ).length;
  const contextInjections = effectiveInjections.length - systemPrompts;
  const everyRowOpen =
    effectiveInjections.length > 0 && effectiveInjections.every((injection) => allRows[injection.id]);

  const toggleAll = () => {
    const next = !everyRowOpen;
    setAllRows(Object.fromEntries(effectiveInjections.map((injection) => [injection.id, next])));
  };

  return (
    <div
      className="card"
      style={{
        width: '100%',
        overflow: 'hidden',
        padding: 0,
        borderRadius: 10,
        background: 'rgb(var(--c-field))',
      }}
    >
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        className="nav"
        style={{
          width: '100%',
          height: 'auto',
          padding: '9px 12px',
          justifyContent: 'flex-start',
          gap: 9,
          borderRadius: 0,
        }}
      >
        <PlugZap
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
            fontWeight: 600,
            color: 'rgb(var(--c-ink))',
          }}
        >
          System context
          <span style={{ color: 'var(--faint)', fontWeight: 400 }}>
            {' '}
            · {systemPrompts} system prompt
            {contextInjections > 0
              ? `, ${contextInjections} context injection${contextInjections > 1 ? 's' : ''}`
              : ''}
          </span>
        </span>
        <span
          style={{
            flexShrink: 0,
            fontSize: 10,
            fontWeight: 600,
            textTransform: 'uppercase',
            letterSpacing: '.06em',
            color: 'var(--faint)',
          }}
        >
          harness
        </span>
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

      <div className={cx('col', !open && 'shut')} aria-hidden={!open}>
        <div className="col-in">
          {contentMounted ? (
            <div
              className="inner-scroll"
              style={{ maxHeight: 320, overflowY: 'auto', borderTop: '1px solid var(--line)' }}
            >
              {effectiveInjections.length > 1 ? (
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'flex-end',
                    padding: '4px 12px',
                    borderBottom: '1px solid var(--line)',
                  }}
                >
                  <button
                    type="button"
                    onClick={toggleAll}
                    style={{
                      background: 'none',
                      border: 0,
                      cursor: 'pointer',
                      fontSize: 11,
                      color: 'rgb(var(--c-accent))',
                      padding: '2px 6px',
                    }}
                  >
                    {everyRowOpen ? 'Collapse all' : 'Expand all'}
                  </button>
                </div>
              ) : null}

              {effectiveInjections.map((injection, index) => {
                const rowOpen = allRows[injection.id] ?? false;
                const RowIcon = injectionIcon(injection.title);
                return (
                  <div
                    key={injection.id}
                    style={{ borderTop: index > 0 ? '1px solid var(--line)' : undefined }}
                  >
                    <button
                      type="button"
                      onClick={() => setAllRows((rows) => ({ ...rows, [injection.id]: !rowOpen }))}
                      aria-expanded={rowOpen}
                      style={{
                        display: 'flex',
                        width: '100%',
                        alignItems: 'center',
                        gap: 10,
                        padding: '8px 12px',
                        background: 'none',
                        border: 0,
                        textAlign: 'left',
                        cursor: 'pointer',
                        color: 'inherit',
                      }}
                    >
                      <RowIcon
                        className="ic"
                        style={{ width: 14, height: 14, flexShrink: 0, color: 'var(--muted)' }}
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
                          color: 'var(--muted)',
                        }}
                      >
                        {injection.title}
                      </span>
                      <ChevronDown
                        className="chev"
                        style={{
                          width: 13,
                          height: 13,
                          flexShrink: 0,
                          color: 'var(--faint)',
                          transition: 'transform .15s',
                          transform: rowOpen ? 'rotate(180deg)' : undefined,
                        }}
                        aria-hidden="true"
                      />
                    </button>
                    <div className={cx('col', !rowOpen && 'shut')} aria-hidden={!rowOpen}>
                      <div className="col-in">
                        <pre
                          style={{
                            margin: 0,
                            padding: '0 12px 10px 36px',
                            whiteSpace: 'pre-wrap',
                            fontFamily: 'var(--f-mono)',
                            fontSize: 11,
                            lineHeight: 1.625,
                            color: 'var(--faint)',
                            opacity: rowOpen ? 1 : 0,
                            transition: 'opacity .25s var(--ease)',
                          }}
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
