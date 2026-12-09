import { useEffect, useMemo, useState } from 'react';
import { Loader2 } from './icons';

import { fetchToolsBucket, setToolBucketEnabledApi } from '../lib/api';
import { useStore } from '../store/useStore';
import type { ToolsBucketEntry } from '../types';
import { RightDockCloseButton, RightDockSlot, cx } from './ui';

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

  const toggleTool = async (entry: ToolsBucketEntry, nextEnabled: boolean) => {
    if (!activeId || busyWireNames.has(entry.wireName)) return;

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

      <div className="tb-scroll thin-scroll">
        {!activeId ? (
          <p className="tb-empty">Open or start a chat first.</p>
        ) : loadError && cachedCatalog.length === 0 ? (
          <p className="tb-empty tb-err" role="alert">{loadError}</p>
        ) : (
          <ul className="tb-list">
            {cachedCatalog.map((entry) => {
              const enabled = disabledSet ? !disabledSet.has(entry.wireName) : entry.enabled;
              const busy = busyWireNames.has(entry.wireName);
              return (
                <li key={entry.wireName} className={cx('tb-row', !enabled && 'off')}>
                  <div className="tb-info">
                    <div className="tb-name">{entry.name}</div>
                    <div className="tb-desc">{entry.description}</div>
                  </div>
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
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </aside>
  );
}
