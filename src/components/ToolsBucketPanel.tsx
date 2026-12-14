import { useEffect, useMemo, useState } from 'react';
import { Loader2 } from './icons';

import { fetchToolsBucket, setToolBucketEnabledApi, setToolsBucketBulkApi } from '../lib/api';
import { useStore } from '../store/useStore';
import type { ToolsBucketEntry } from '../types';
import { RightDockCloseButton, RightDockSlot, cx } from './ui';
import { toolBucketDescription } from './toolBucketDescriptions';

/**
 * Tools Bucket — redesigned panel:
 * search + Sorted A–Z + Disable All / Enable Defaults, alphabetical card grid
 * (2 per row when narrow, 3 when wide — container-query driven, never 1) with
 * short descriptions from toolBucketDescriptions.ts. No icons by design.
 */
export function ToolsBucketPanel({ width }: { width?: number }) {
  const rightPanelMode = useStore((state) => state.rightPanelMode);
  const setRightPanelMode = useStore((state) => state.setRightPanelMode);
  const activeId = useStore((state) => state.activeId);
  const cachedCatalog = useStore((state) => state.toolsBucketCatalog);
  const setToolsBucketCatalog = useStore((state) => state.setToolsBucketCatalog);
  const disabledFromStore = useStore((state) =>
    state.activeId ? state.disabledToolsBySession[state.activeId] : undefined,
  );
  const setSessionDisabledTools = useStore((state) => state.setSessionDisabledTools);
  const showNotice = useStore((state) => state.showNotice);

  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busyWireNames, setBusyWireNames] = useState<Set<string>>(() => new Set());
  const [query, setQuery] = useState('');
  const [bulkBusy, setBulkBusy] = useState(false);

  useEffect(() => {
    if (!activeId) {
      setLoadError(null);
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    setLoadError(null);
    fetchToolsBucket(activeId, controller.signal)
      .then((payload) => {
        if (controller.signal.aborted) return;
        setToolsBucketCatalog(payload.tools);
        setSessionDisabledTools(activeId, payload.disabledTools);
      })
      .catch((cause) => {
        if (controller.signal.aborted) return;
        const detail = cause instanceof Error ? cause.message : String(cause);
        setLoadError(detail);
        showNotice('toolsBucket.loadFailed', undefined, { detail });
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => {
      controller.abort();
    };
  }, [activeId, setToolsBucketCatalog, setSessionDisabledTools, showNotice]);

  const disabledSet = useMemo(
    () => (disabledFromStore ? new Set(disabledFromStore) : null),
    [disabledFromStore],
  );

  const isEnabled = (entry: ToolsBucketEntry): boolean =>
    disabledSet ? !disabledSet.has(entry.wireName) : entry.enabled;

  const total = cachedCatalog.length;
  const enabledCount = useMemo(
    () =>
      cachedCatalog.filter((entry) => (disabledSet ? !disabledSet.has(entry.wireName) : entry.enabled)).length,
    [cachedCatalog, disabledSet],
  );

  // Alphabetical Order (A–Z): the single, canonical ordering of the bucket.
  const sorted = useMemo(
    () =>
      [...cachedCatalog].sort(
        (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) || a.wireName.localeCompare(b.wireName),
      ),
    [cachedCatalog],
  );

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return sorted;
    const matchWire = q.includes('__');
    return sorted.filter((entry) =>
      entry.name.toLowerCase().includes(q) ||
      (matchWire && entry.wireName.toLowerCase().includes(q)),
    );
  }, [sorted, query]);

  const visibleEnabledCount = useMemo(
    () => visible.filter((entry) => (disabledSet ? !disabledSet.has(entry.wireName) : entry.enabled)).length,
    [visible, disabledSet],
  );

  const toggleTool = async (entry: ToolsBucketEntry, nextEnabled: boolean) => {
    if (!activeId || busyWireNames.has(entry.wireName) || bulkBusy) return;

    const prevDisabled = disabledFromStore
      ? [...disabledFromStore]
      : cachedCatalog.filter((item) => !item.enabled).map((item) => item.wireName);

    const optimisticDisabled = nextEnabled
      ? prevDisabled.filter((wire) => wire !== entry.wireName)
      : [...new Set([...prevDisabled, entry.wireName])].sort();

    setBusyWireNames((prev) => {
      const next = new Set(prev);
      next.add(entry.wireName);
      return next;
    });
    setSessionDisabledTools(activeId, optimisticDisabled);

    try {
      const res = await setToolBucketEnabledApi(activeId, entry.wireName, nextEnabled);
      setSessionDisabledTools(activeId, res.disabledTools);
    } catch (cause) {
      setSessionDisabledTools(activeId, prevDisabled);
      showNotice(
        'toolsBucket.toggleFailed',
        undefined,
        cause instanceof Error ? { detail: cause.message } : undefined,
      );
    } finally {
      setBusyWireNames((prev) => {
        const next = new Set(prev);
        next.delete(entry.wireName);
        return next;
      });
    }
  };

  const applyBulk = async (ops: Array<{ entry: ToolsBucketEntry; next: boolean }>) => {
    if (!activeId || bulkBusy || ops.length === 0) return;
    const prevDisabled = disabledFromStore
      ? [...disabledFromStore]
      : cachedCatalog.filter((item) => !item.enabled).map((item) => item.wireName);
    setBulkBusy(true);
    const disabledAfter = new Set(prevDisabled);
    for (const { entry, next } of ops) {
      if (next) disabledAfter.delete(entry.wireName);
      else disabledAfter.add(entry.wireName);
    }
    const optimistic = [...disabledAfter].sort();
    setSessionDisabledTools(activeId, optimistic);
    try {
      const res = await setToolsBucketBulkApi(
        activeId,
        ops.map(({ entry, next }) => ({ wireName: entry.wireName, enabled: next })),
      );
      setSessionDisabledTools(activeId, res.disabledTools);
    } catch (cause) {
      setSessionDisabledTools(activeId, prevDisabled);
      showNotice(
        'toolsBucket.toggleFailed',
        undefined,
        cause instanceof Error ? { detail: cause.message } : undefined,
      );
    } finally {
      setBulkBusy(false);
    }
  };

  const disableAll = () =>
    applyBulk(sorted.filter((entry) => isEnabled(entry)).map((entry) => ({ entry, next: false })));

  // Restore every tool to its server-defined default enabled state (mixed values).
  const enableDefaults = () =>
    applyBulk(
      sorted
        .filter((entry) => isEnabled(entry) !== entry.enabled)
        .map((entry) => ({ entry, next: entry.enabled })),
    );

  return (
    <aside
      className="dock-in"
      aria-label="Tools Bucket"
      style={{
        width: width ?? '100%',
        height: '100%',
        minHeight: 0,
        minWidth: 0,
        overflow: 'hidden',
        display: 'flex',
        flexDirection: 'column',
        flexShrink: 0,
      }}
    >
      <header
        className="dock-head"
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 6,
          borderBottom: '1px solid var(--line)',
          padding: '0 8px 0 6px',
          flexShrink: 0,
        }}
      >
        <RightDockSlot mode={rightPanelMode} onChange={setRightPanelMode} />
        <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
          {loading ? <Loader2 className="ic spin" style={{ width: 13, height: 13, color: 'var(--faint)' }} aria-hidden="true" /> : null}
          <RightDockCloseButton />
        </div>
      </header>

      {/* Title row — Tools Bucket + active counter pill */}
      <div className="tb2-title">
        <h2 style={{ margin: 0, fontSize: 16, fontWeight: 700, color: 'rgb(var(--c-ink))' }}>Tools Bucket</h2>
        {!activeId ? null : loadError && total === 0 ? null : (
          <span className="tb2-count-pill">
            {enabledCount} / {total} active
          </span>
        )}
      </div>

      <div className="tb2-toolbar">
        <div className="tb2-search">
          <input
            type="text"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search tools…"
            aria-label="Search tools"
            className="tb2-search-input"
          />
        </div>
        <div className="tb2-actions">
          <span className="tb2-sorted-pill" title="The bucket is always ordered alphabetically">
            Sorted A–Z
          </span>
          <button
            type="button"
            className="tb2-action"
            disabled={bulkBusy || total === 0 || enabledCount === 0}
            onClick={() => void disableAll()}
          >
            Disable All
          </button>
          <button
            type="button"
            className="tb2-action"
            disabled={bulkBusy || total === 0}
            onClick={() => void enableDefaults()}
          >
            Enable Defaults
          </button>
        </div>
      </div>

      <div className="tb-scroll thin-scroll" style={{ flex: 1, minHeight: 0 }}>
        {!activeId ? (
          <p className="tb-empty">Open or start a chat first.</p>
        ) : loadError && total === 0 ? (
          <p className="tb-empty tb-err" role="alert">{loadError}</p>
        ) : (
          <>
            <div className="tb2-section">
              <span className="tb2-section-title">Alphabetical Order (A–Z)</span>
              <span className="tb2-section-sub">
                {visible.length} tool{visible.length === 1 ? '' : 's'} · {visibleEnabledCount} enabled
              </span>
            </div>
            {visible.length === 0 ? (
              <p className="tb-empty">No tools match “{query.trim()}”.</p>
            ) : (
              <div className="tb2-grid">
                {visible.map((entry) => {
                  const enabled = isEnabled(entry);
                  const busy = bulkBusy || busyWireNames.has(entry.wireName);
                  return (
                    <div key={entry.wireName} className={cx('tb2-card', enabled ? 'on' : 'off', busy && 'busy')}>
                      <div className="tb2-card-head">
                        <span className="tb2-name" title={entry.wireName}>{entry.name}</span>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={enabled}
                          aria-label={`${entry.name} ${enabled ? 'enabled' : 'disabled'}`}
                          className={cx('tb-toggle', enabled && 'on')}
                          disabled={busy}
                          onClick={() => void toggleTool(entry, !enabled)}
                        >
                          <span className="tb-toggle-thumb" aria-hidden="true" />
                        </button>
                      </div>
                      <p className="tb2-desc">{toolBucketDescription(entry)}</p>
                    </div>
                  );
                })}
              </div>
            )}
          </>
        )}
      </div>
    </aside>
  );
}
