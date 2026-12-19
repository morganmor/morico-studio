import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Loader2, ShieldAlert } from './icons';
import {
  createUniformAutoDecisionBucket,
  defaultAutoDecisionBucket,
  resolveAutoDecisionBucketEntries,
  summarizeAutoDecisionBucket,
  type AutoDecisionBucketMap,
  type AutoDecisionMode,
  type AutoDecisionPanelId,
} from '../../shared/autoDecisionBucket';
import {
  fetchAutoDecisionBucketApi,
  fetchPendingOperatorGates,
  fetchPendingReviews,
  setAutoDecisionBucketApi,
} from '../lib/api';
import { useStore } from '../store/useStore';

const MODE_OPTIONS: ReadonlyArray<{ value: AutoDecisionMode; label: string }> = [
  { value: 'off', label: 'Off' },
  { value: 'accept', label: 'Accept (1m)' },
  { value: 'reject', label: 'Decline (1m)' },
];

function BucketModeSeg({
  value,
  label,
  disabled,
  onChange,
}: {
  value: AutoDecisionMode;
  label: string;
  disabled?: boolean;
  onChange: (next: AutoDecisionMode) => void;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const indRef = useRef<HTMLSpanElement>(null);

  const layout = useCallback(() => {
    const root = rootRef.current;
    const indicator = indRef.current;
    if (!root || !indicator) return;
    const active = root.querySelector<HTMLElement>('[aria-checked="true"]');
    if (!active || !active.offsetWidth) return;
    indicator.style.setProperty('--x', `${active.offsetLeft}px`);
    indicator.style.setProperty('--w', `${active.offsetWidth}px`);
  }, []);

  useLayoutEffect(layout, [value, layout]);
  useEffect(() => {
    const root = rootRef.current;
    if (!root || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(layout);
    observer.observe(root);
    return () => observer.disconnect();
  }, [layout]);

  return (
    <div
      ref={rootRef}
      className="seg sm"
      role="radiogroup"
      aria-label={`${label} auto-decision mode`}
      style={{
        width: 264,
        flexShrink: 0,
        opacity: disabled ? 0.6 : 1,
        pointerEvents: disabled ? 'none' : undefined,
      }}
    >
      <span ref={indRef} className="ind" aria-hidden="true" />
      {MODE_OPTIONS.map((option) => {
        const checked = value === option.value;
        const activeColor =
          checked && option.value === 'accept'
            ? 'rgb(var(--c-ok))'
            : checked && option.value === 'reject'
              ? 'rgb(var(--c-warn))'
              : undefined;
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={checked}
            tabIndex={checked ? 0 : -1}
            onClick={() => onChange(option.value)}
            style={{
              fontSize: 11.5,
              whiteSpace: 'nowrap',
              ...(activeColor ? { color: activeColor, fontWeight: 600 } : {}),
            }}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

export function AutoDecisionBucketCard() {
  const setPendingOperatorGates = useStore((state) => state.setPendingOperatorGates);
  const setPendingReviews = useStore((state) => state.setPendingReviews);
  const setGateAutoDecision = useStore((state) => state.setGateAutoDecision);
  const showNotice = useStore((state) => state.showNotice);
  const [bucket, setBucket] = useState<AutoDecisionBucketMap>(() => defaultAutoDecisionBucket());
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void fetchAutoDecisionBucketApi()
      .then((res) => {
        if (cancelled) return;
        setBucket(res.bucket);
        setGateAutoDecision(res.mode);
      })
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [setGateAutoDecision]);

  const entries = resolveAutoDecisionBucketEntries(bucket);
  const summary = summarizeAutoDecisionBucket(bucket);

  const syncPendingPrompts = async () => {
    await Promise.allSettled([
      fetchPendingOperatorGates().then((freshGates) => {
        setPendingOperatorGates(freshGates);
      }),
      fetchPendingReviews().then((freshReviews) => {
        setPendingReviews(freshReviews);
      }),
    ]);
  };

  const commitBucket = async (
    optimistic: AutoDecisionBucketMap,
    payload: { panelId: AutoDecisionPanelId; mode: AutoDecisionMode } | { bucket: AutoDecisionBucketMap },
  ) => {
    if (busy) return;
    const prev = bucket;
    setBucket(optimistic);
    setBusy(true);
    try {
      const res = await setAutoDecisionBucketApi(payload);
      setBucket(res.bucket);
      setGateAutoDecision(res.mode);
      await syncPendingPrompts();
    } catch (error) {
      setBucket(prev);
      showNotice('settings.gateAutoDecisionFailed', undefined, {
        detail: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setBusy(false);
    }
  };

  const setPanelMode = (panelId: AutoDecisionPanelId, nextMode: AutoDecisionMode) => {
    if (bucket[panelId] === nextMode) return;
    void commitBucket({ ...bucket, [panelId]: nextMode }, { panelId, mode: nextMode });
  };

  const setAllMode = (mode: AutoDecisionMode) => {
    const next = createUniformAutoDecisionBucket(mode);
    void commitBucket(next, { bucket: next });
  };

  return (
    <div className="set-sec">
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <div className="lab" style={{ margin: 0 }}>Operator gates · Auto-decision (1m)</div>
          <span
            style={{
              fontSize: 10.5,
              fontWeight: 600,
              padding: '1px 7px',
              borderRadius: 999,
              border: '1px solid rgb(var(--c-line))',
              background: 'rgb(var(--c-elev) / 0.65)',
              color: 'var(--muted)',
              fontVariantNumeric: 'tabular-nums',
            }}
          >
            {summary.activeCount} / {summary.total} active
          </span>
          {summary.acceptCount > 0 ? (
            <span
              style={{
                fontSize: 10.5,
                fontWeight: 600,
                padding: '1px 7px',
                borderRadius: 999,
                border: '1px solid rgb(var(--c-ok) / 0.35)',
                background: 'rgb(var(--c-ok) / 0.1)',
                color: 'rgb(var(--c-ok))',
                fontVariantNumeric: 'tabular-nums',
              }}
            >
              {summary.acceptCount} accept
            </span>
          ) : null}
          {summary.rejectCount > 0 ? (
            <span
              style={{
                fontSize: 10.5,
                fontWeight: 600,
                padding: '1px 7px',
                borderRadius: 999,
                border: '1px solid rgb(var(--c-warn) / 0.4)',
                background: 'rgb(var(--c-warn) / 0.1)',
                color: 'rgb(var(--c-warn))',
                fontVariantNumeric: 'tabular-nums',
              }}
            >
              {summary.rejectCount} decline
            </span>
          ) : null}
          {loading ? (
            <Loader2 className="ic spin" style={{ width: 12, height: 12, color: 'var(--faint)' }} aria-hidden="true" />
          ) : null}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          <button
            type="button"
            className="btn ghost xs"
            disabled={busy || summary.activeCount === 0}
            onClick={() => setAllMode('off')}
          >
            All Off
          </button>
          <button
            type="button"
            className="btn ghost xs"
            disabled={busy || summary.acceptCount === summary.total}
            onClick={() => setAllMode('accept')}
          >
            All Accept
          </button>
          <button
            type="button"
            className="btn ghost xs"
            disabled={busy || summary.rejectCount === summary.total}
            onClick={() => setAllMode('reject')}
          >
            All Decline
          </button>
        </div>
      </div>

      <p style={{ margin: '6px 0 10px', fontSize: 11.5, lineHeight: 1.45, color: 'var(--muted)' }}>
        Choose <strong>Off</strong>, <strong>Accept (1m)</strong>, or <strong>Decline (1m)</strong> independently for each gate bucket.
        Off waits indefinitely for your click; Accept or Decline fires automatically after 60s of no response.
      </p>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {entries.map((entry) => {
          const isAccept = entry.mode === 'accept';
          const isReject = entry.mode === 'reject';
          const borderColor = isAccept
            ? 'rgb(var(--c-ok) / 0.36)'
            : isReject
              ? 'rgb(var(--c-warn) / 0.42)'
              : 'rgb(var(--c-line))';
          const bgColor = isAccept || isReject ? 'rgb(var(--c-elev) / 0.55)' : 'rgb(var(--c-elev) / 0.25)';

          return (
            <div
              key={entry.id}
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                flexWrap: 'wrap',
                gap: 12,
                padding: '10px 12px',
                borderRadius: 'var(--r-md)',
                border: `1px solid ${borderColor}`,
                background: bgColor,
                opacity: busy ? 0.72 : 1,
                transition: 'border-color .18s, background .18s',
              }}
            >
              <div style={{ minWidth: 220, flex: '1 1 260px', display: 'flex', flexDirection: 'column', gap: 4 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                  <b style={{ fontSize: 12.5, fontWeight: 600, color: 'rgb(var(--c-ink))' }}>{entry.label}</b>
                  <span
                    style={{
                      fontSize: 10,
                      fontWeight: 600,
                      textTransform: 'uppercase',
                      letterSpacing: '0.04em',
                      padding: '1px 6px',
                      borderRadius: 999,
                      border: '1px solid rgb(var(--c-line))',
                      color: 'var(--faint)',
                    }}
                  >
                    {entry.category}
                  </span>
                </div>
                <span style={{ fontSize: 11.5, lineHeight: 1.4, color: 'var(--muted)' }}>{entry.description}</span>
                {entry.id === 'force_shell_review' ? (
                  <div
                    style={{
                      display: 'inline-flex',
                      alignItems: 'flex-start',
                      gap: 5,
                      marginTop: 2,
                      padding: '4px 8px',
                      borderRadius: 6,
                      border: `1px solid ${isAccept ? 'rgb(var(--c-danger) / 0.35)' : 'rgb(var(--c-line) / 0.8)'}`,
                      background: isAccept ? 'rgb(var(--c-danger) / 0.08)' : 'rgb(var(--c-canvas) / 0.55)',
                      fontSize: 11,
                      lineHeight: 1.35,
                      color: isAccept ? 'rgb(var(--c-danger))' : 'var(--faint)',
                    }}
                  >
                    <ShieldAlert
                      className="ic"
                      style={{ width: 12.5, height: 12.5, marginTop: 1, flexShrink: 0 }}
                      aria-hidden="true"
                    />
                    <span>
                      Safety guard: safe commands auto-accept, but commands matching <code style={{ fontFamily: 'var(--f-mono)', fontSize: 10.5 }}>dangerousCommands.ts</code> are always Auto-Declined on timeout even when set to Accept (1m).
                    </span>
                  </div>
                ) : null}
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 2 }}>
                  {entry.tools.map((tool) => (
                    <code
                      key={tool}
                      style={{
                        fontFamily: 'var(--f-mono)',
                        fontSize: 10.5,
                        padding: '1px 5px',
                        borderRadius: 4,
                        background: 'rgb(var(--c-canvas) / 0.8)',
                        border: '1px solid rgb(var(--c-line) / 0.7)',
                        color: 'var(--muted)',
                      }}
                    >
                      {tool}
                    </code>
                  ))}
                </div>
              </div>
              <BucketModeSeg
                label={entry.label}
                value={entry.mode}
                disabled={busy}
                onChange={(nextMode) => setPanelMode(entry.id, nextMode)}
              />
            </div>
          );
        })}
      </div>
    </div>
  );
}
