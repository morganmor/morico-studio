import { useEffect, useState } from 'react';
import { Loader2 } from './icons';
import {
  AUTO_DECISION_BUCKET_CATALOG,
  defaultAutoDecisionBucket,
  resolveAutoDecisionBucketEntries,
  type AutoDecisionBucketMap,
  type AutoDecisionPanelId,
} from '../../shared/autoDecisionBucket';
import {
  fetchAutoDecisionBucketApi,
  fetchPendingOperatorGates,
  setAutoDecisionBucketApi,
} from '../lib/api';
import { useStore } from '../store/useStore';
import type { GateAutoDecisionMode } from '../types';
import { Toggle } from './ui';

interface AutoDecisionBucketCardProps {
  mode: GateAutoDecisionMode;
}

export function AutoDecisionBucketCard({ mode }: AutoDecisionBucketCardProps) {
  const setPendingOperatorGates = useStore((state) => state.setPendingOperatorGates);
  const showNotice = useStore((state) => state.showNotice);
  const [bucket, setBucket] = useState<AutoDecisionBucketMap>(() => defaultAutoDecisionBucket());
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void fetchAutoDecisionBucketApi()
      .then((res) => {
        if (!cancelled) setBucket(res.bucket);
      })
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const entries = resolveAutoDecisionBucketEntries(bucket);
  const enabledCount = entries.filter((entry) => entry.enabled).length;
  const totalCount = entries.length;

  const syncPendingGates = async () => {
    try {
      const freshGates = await fetchPendingOperatorGates();
      setPendingOperatorGates(freshGates);
    } catch {
    }
  };

  const commitBucket = async (
    optimistic: AutoDecisionBucketMap,
    payload: { panelId: AutoDecisionPanelId; enabled: boolean } | { bucket: AutoDecisionBucketMap },
  ) => {
    if (busy) return;
    const prev = bucket;
    setBucket(optimistic);
    setBusy(true);
    try {
      const res = await setAutoDecisionBucketApi(payload);
      setBucket(res.bucket);
      await syncPendingGates();
    } catch (error) {
      setBucket(prev);
      showNotice('settings.gateAutoDecisionFailed', undefined, {
        detail: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setBusy(false);
    }
  };

  const togglePanel = (panelId: AutoDecisionPanelId, nextEnabled: boolean) => {
    void commitBucket({ ...bucket, [panelId]: nextEnabled }, { panelId, enabled: nextEnabled });
  };

  const setAll = (enabled: boolean) => {
    const next = {} as AutoDecisionBucketMap;
    for (const entry of AUTO_DECISION_BUCKET_CATALOG) next[entry.id] = enabled;
    void commitBucket(next, { bucket: next });
  };

  const resetDefaults = () => {
    const next = defaultAutoDecisionBucket();
    void commitBucket(next, { bucket: next });
  };

  return (
    <div className="set-sec">
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <div className="lab" style={{ margin: 0 }}>Auto-decision bucket</div>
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
            {enabledCount} / {totalCount} active
          </span>
          {loading ? <Loader2 className="ic spin" style={{ width: 12, height: 12, color: 'var(--faint)' }} aria-hidden="true" /> : null}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          <button
            type="button"
            className="btn ghost xs"
            disabled={busy || enabledCount === totalCount}
            onClick={() => setAll(true)}
          >
            Enable All
          </button>
          <button
            type="button"
            className="btn ghost xs"
            disabled={busy || enabledCount === 0}
            onClick={() => setAll(false)}
          >
            Disable All
          </button>
          <button
            type="button"
            className="btn ghost xs"
            disabled={busy}
            onClick={resetDefaults}
          >
            Defaults
          </button>
        </div>
      </div>

      <p style={{ margin: 0, fontSize: 11.5, lineHeight: 1.45, color: 'var(--muted)' }}>
        Choose which Accept/Decline panels participate in Auto-Decision. Disabled panels always stay manual and wait for your click.
        {mode === 'off'
          ? ' (Global Auto-Decision is currently Off — these toggles apply as soon as Accept or Decline is enabled.)'
          : ''}
      </p>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {entries.map((entry) => (
          <div
            key={entry.id}
            style={{
              display: 'flex',
              alignItems: 'flex-start',
              justifyContent: 'space-between',
              gap: 12,
              padding: '10px 12px',
              borderRadius: 'var(--r-md)',
              border: `1px solid ${entry.enabled ? 'rgb(var(--c-accent) / 0.35)' : 'rgb(var(--c-line))'}`,
              background: entry.enabled ? 'rgb(var(--c-elev) / 0.55)' : 'rgb(var(--c-elev) / 0.25)',
              opacity: busy ? 0.72 : 1,
            }}
          >
            <div style={{ minWidth: 0, flex: 1, display: 'flex', flexDirection: 'column', gap: 4 }}>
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
            <div style={{ flexShrink: 0, paddingTop: 2 }}>
              <Toggle
                hideLabel
                label={entry.label}
                checked={entry.enabled}
                onChange={(checked) => togglePanel(entry.id, checked)}
              />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
