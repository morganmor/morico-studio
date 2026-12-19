import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  Loader2,
  Pencil,
  Plus,
  Search,
  ShieldAlert,
  ShieldCheck,
  SquareTerminal,
  Trash2,
  X,
} from './icons';
import {
  defaultSessionShellListConfig,
  isBroadShellListRule,
  SHELL_LIST_MAX_COMMAND_CHARS,
  validateShellListRule,
  type SessionShellListConfig,
  type ShellListEntry,
} from '../../shared/shellList';
import {
  addSessionShellListEntryApi,
  fetchSessionShellListApi,
  removeSessionShellListEntryApi,
  updateSessionShellListApi,
  updateSessionShellListEntryApi,
} from '../lib/api';
import { useStore } from '../store/useStore';
import { RightDockCloseButton, RightDockSlot, Tip, Toggle, cx } from './ui';

/**
 * Shell Config — session-scoped Shell List allowlist panel in the right sidebar.
 * Each chat session stores its own toggle & command list independently so rules
 * never leak across sessions, and works alongside `dangerousCommands.ts`.
 */
export function ShellConfigPanel({ width }: { width?: number }) {
  const rightPanelMode = useStore((state) => state.rightPanelMode);
  const setRightPanelMode = useStore((state) => state.setRightPanelMode);
  const activeId = useStore((state) => state.activeId);
  const cachedConfig = useStore((state) =>
    state.activeId ? state.shellListBySession[state.activeId] : undefined,
  );
  const setSessionShellList = useStore((state) => state.setSessionShellList);
  const showNotice = useStore((state) => state.showNotice);

  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState('');
  const [draftError, setDraftError] = useState<string | null>(null);

  const [query, setQuery] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingDraft, setEditingDraft] = useState('');
  const [editError, setEditError] = useState<string | null>(null);
  const [confirmClearAll, setConfirmClearAll] = useState(false);

  const addInputRef = useRef<HTMLInputElement | null>(null);
  const clearTimerRef = useRef<number | null>(null);

  const config: SessionShellListConfig = cachedConfig ?? defaultSessionShellListConfig();

  useEffect(() => {
    setAdding(false);
    setDraft('');
    setDraftError(null);
    setQuery('');
    setEditingId(null);
    setEditingDraft('');
    setEditError(null);
    setConfirmClearAll(false);
    setLoadError(null);

    if (!activeId) {
      setLoading(false);
      return;
    }

    const controller = new AbortController();
    setLoading(true);
    fetchSessionShellListApi(activeId, controller.signal)
      .then((res) => {
        if (controller.signal.aborted) return;
        setSessionShellList(activeId, res.config);
      })
      .catch((cause) => {
        if (controller.signal.aborted) return;
        const detail = cause instanceof Error ? cause.message : String(cause);
        setLoadError(detail);
        showNotice('shellList.loadFailed', undefined, { detail });
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });

    return () => {
      controller.abort();
    };
  }, [activeId, setSessionShellList, showNotice]);

  useEffect(() => {
    if (adding) {
      window.requestAnimationFrame(() => addInputRef.current?.focus());
    }
  }, [adding]);

  useEffect(
    () => () => {
      if (clearTimerRef.current !== null) window.clearTimeout(clearTimerRef.current);
    },
    [],
  );

  const activeCount = useMemo(
    () => config.entries.filter((entry) => entry.enabled).length,
    [config.entries],
  );
  const totalCount = config.entries.length;

  const visibleEntries = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return config.entries;
    return config.entries.filter((entry) => entry.command.toLowerCase().includes(q));
  }, [config.entries, query]);

  const notifySaveError = (cause: unknown) => {
    showNotice('shellList.saveFailed', undefined, {
      detail: cause instanceof Error ? cause.message : String(cause),
    });
  };

  const handleToggleMaster = async (nextEnabled: boolean) => {
    if (!activeId || busy) return;
    const prev = config;
    setSessionShellList(activeId, { ...config, enabled: nextEnabled });
    setBusy(true);
    try {
      const res = await updateSessionShellListApi(activeId, { enabled: nextEnabled });
      setSessionShellList(activeId, res.config);
    } catch (cause) {
      setSessionShellList(activeId, prev);
      notifySaveError(cause);
    } finally {
      setBusy(false);
    }
  };

  const handleAddSubmit = async (event?: React.FormEvent) => {
    event?.preventDefault();
    if (!activeId || busy) return;
    const check = validateShellListRule(draft);
    if (!check.ok) {
      setDraftError(check.error);
      return;
    }
    setDraftError(null);
    setBusy(true);
    try {
      const res = await addSessionShellListEntryApi(activeId, check.normalized);
      setSessionShellList(activeId, res.config);
      setDraft('');
      window.requestAnimationFrame(() => addInputRef.current?.focus());
    } catch (cause) {
      setDraftError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const handleToggleEntry = async (entry: ShellListEntry, nextEnabled: boolean) => {
    if (!activeId || busy) return;
    const prev = config;
    setSessionShellList(activeId, {
      ...config,
      entries: config.entries.map((item) =>
        item.id === entry.id ? { ...item, enabled: nextEnabled } : item,
      ),
    });
    setBusy(true);
    try {
      const res = await updateSessionShellListEntryApi(activeId, entry.id, { enabled: nextEnabled });
      setSessionShellList(activeId, res.config);
    } catch (cause) {
      setSessionShellList(activeId, prev);
      notifySaveError(cause);
    } finally {
      setBusy(false);
    }
  };

  const startEdit = (entry: ShellListEntry) => {
    setEditError(null);
    setEditingId(entry.id);
    setEditingDraft(entry.command);
  };

  const cancelEdit = () => {
    setEditingId(null);
    setEditingDraft('');
    setEditError(null);
  };

  const commitEdit = async (entryId: string) => {
    if (!activeId || busy) return;
    const check = validateShellListRule(editingDraft);
    if (!check.ok) {
      setEditError(check.error);
      return;
    }
    setEditError(null);
    setBusy(true);
    try {
      const res = await updateSessionShellListEntryApi(activeId, entryId, {
        command: check.normalized,
      });
      setSessionShellList(activeId, res.config);
      setEditingId(null);
      setEditingDraft('');
    } catch (cause) {
      setEditError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const handleRemoveEntry = async (entryId: string) => {
    if (!activeId || busy) return;
    const prev = config;
    setSessionShellList(activeId, {
      ...config,
      entries: config.entries.filter((item) => item.id !== entryId),
    });
    if (editingId === entryId) cancelEdit();
    setBusy(true);
    try {
      const res = await removeSessionShellListEntryApi(activeId, entryId);
      setSessionShellList(activeId, res.config);
    } catch (cause) {
      setSessionShellList(activeId, prev);
      notifySaveError(cause);
    } finally {
      setBusy(false);
    }
  };

  const handleClearAll = async () => {
    if (!activeId || busy || totalCount === 0) return;
    if (!confirmClearAll) {
      setConfirmClearAll(true);
      if (clearTimerRef.current !== null) window.clearTimeout(clearTimerRef.current);
      clearTimerRef.current = window.setTimeout(() => setConfirmClearAll(false), 3500);
      return;
    }
    setConfirmClearAll(false);
    const prev = config;
    setSessionShellList(activeId, { ...config, entries: [] });
    cancelEdit();
    setBusy(true);
    try {
      const res = await updateSessionShellListApi(activeId, { clearEntries: true });
      setSessionShellList(activeId, res.config);
    } catch (cause) {
      setSessionShellList(activeId, prev);
      notifySaveError(cause);
    } finally {
      setBusy(false);
    }
  };

  const isEmptyLock = config.enabled && activeCount === 0;

  return (
    <aside
      className="dock-in shl-panel"
      aria-label="Shell Config"
      style={{ width: width ?? '100%' }}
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
          {loading ? (
            <Loader2
              className="ic spin"
              style={{ width: 13, height: 13, color: 'var(--faint)' }}
              aria-hidden="true"
            />
          ) : null}
          <RightDockCloseButton />
        </div>
      </header>

      <div className="shl-pinned">
        <div
          className={cx(
            'shl-hero',
            config.enabled && !isEmptyLock && 'is-on',
            isEmptyLock && 'is-empty-lock',
          )}
        >
          <div className="shl-hero-info">
            <div className="shl-hero-title-row">
              <h2 className="shl-hero-title">Shell List</h2>
              <span
                className={cx(
                  'shl-status-pill',
                  config.enabled && activeCount > 0 && 'active',
                  isEmptyLock && 'warn',
                )}
              >
                {!config.enabled
                  ? 'Off'
                  : activeCount === 0
                    ? 'Blocking all'
                    : `Active · ${activeCount} allowed`}
              </span>
            </div>
            <p className="shl-hero-sub">
              {config.enabled
                ? 'Only listed commands can run in this session.'
                : 'Restrict terminal execution to your allowlist for this session.'}
            </p>
          </div>
          <Toggle
            hideLabel
            label="Enable Shell List"
            checked={config.enabled}
            disabled={!activeId || busy}
            onChange={(checked) => void handleToggleMaster(checked)}
          />
        </div>

        <div className="shl-toolbar">
          <button
            type="button"
            className={cx('shl-add-trigger', adding && 'open')}
            disabled={!activeId || busy}
            onClick={() => {
              setDraftError(null);
              setAdding((open) => !open);
            }}
          >
            {adding ? <X className="ic" aria-hidden="true" /> : <Plus className="ic" aria-hidden="true" />}
            {adding ? 'Close' : 'Add'}
          </button>

          {totalCount > 0 ? (
            <div className="shl-search">
              <Search className="ic" aria-hidden="true" />
              <input
                type="text"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="Filter commands…"
                aria-label="Filter shell list commands"
              />
              {query ? (
                <button
                  type="button"
                  className="ib xs"
                  onClick={() => setQuery('')}
                  aria-label="Clear filter"
                >
                  <X className="ic" aria-hidden="true" />
                </button>
              ) : null}
            </div>
          ) : null}
        </div>

        {adding ? (
          <form className="shl-composer" onSubmit={(event) => void handleAddSubmit(event)}>
            <div className="shl-composer-row">
              <input
                ref={addInputRef}
                type="text"
                value={draft}
                maxLength={SHELL_LIST_MAX_COMMAND_CHARS}
                onChange={(event) => {
                  setDraft(event.target.value);
                  if (draftError) setDraftError(null);
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Escape') {
                    setAdding(false);
                    setDraftError(null);
                  }
                }}
                placeholder="e.g. cargo check or cargo"
                aria-label="Allowed shell command"
                className="shl-composer-input"
              />
              <button
                type="submit"
                className="btn primary xs"
                style={{ height: 32, padding: '0 11px', flexShrink: 0 }}
                disabled={!activeId || busy || !draft.trim()}
              >
                Add
              </button>
            </div>
            {draftError ? (
              <p className="shl-error" role="alert">
                {draftError}
              </p>
            ) : null}
            <div className="shl-composer-hints">
              <span>
                <code>cargo check</code> → allows only <code>cargo check</code> + flags/args
              </span>
              <span>
                <code>cargo</code> → allows all <code>cargo</code> subcommands (<code>check</code>,{' '}
                <code>test</code>, <code>build</code>…)
              </span>
            </div>
          </form>
        ) : null}
      </div>

      <div className="shl-scroll thin-scroll">
        {!activeId ? (
          <div className="shl-empty-card">
            <span className="shl-empty-icon" aria-hidden="true">
              <SquareTerminal className="ic" />
            </span>
            <b>No active session</b>
            <p>Open or start a chat session first to configure its Shell List.</p>
          </div>
        ) : loadError && totalCount === 0 ? (
          <div className="shl-empty-card" role="alert">
            <b style={{ color: 'rgb(var(--c-danger))' }}>Could not load Shell List</b>
            <p>{loadError}</p>
          </div>
        ) : totalCount === 0 ? (
          <div className="shl-empty-card">
            <span className="shl-empty-icon" aria-hidden="true">
              <SquareTerminal className="ic" />
            </span>
            <b>No allowed commands yet</b>
            <p>
              Press <b>Add</b> to allow specific commands like <code>cargo check</code> or full
              tool prefixes like <code>cargo</code> for this session only.
            </p>
            {!adding ? (
              <button
                type="button"
                className="shl-add-trigger"
                style={{ marginTop: 2 }}
                onClick={() => setAdding(true)}
              >
                <Plus className="ic" aria-hidden="true" />
                Add command
              </button>
            ) : null}
          </div>
        ) : (
          <>
            <div className="shl-list-head">
              <div className="shl-list-head-left">
                <span className="shl-list-title">Allowed Commands</span>
                <span className="shl-count-chip">
                  {activeCount} / {totalCount}
                </span>
              </div>
              <button
                type="button"
                className={confirmClearAll ? 'btn danger xs' : 'btn ghost xs'}
                style={{ height: 22, padding: '0 7px', fontSize: 11 }}
                disabled={busy}
                onClick={() => void handleClearAll()}
              >
                {confirmClearAll ? 'Click again to clear' : 'Clear all'}
              </button>
            </div>

            {visibleEntries.length === 0 ? (
              <p className="tb-empty">No commands match “{query.trim()}”.</p>
            ) : (
              <ul className="shl-list">
                {visibleEntries.map((entry) => {
                  const isEditing = editingId === entry.id;
                  const broad = isBroadShellListRule(entry.command);
                  return (
                    <li
                      key={entry.id}
                      className={cx(
                        'shl-item',
                        config.enabled && entry.enabled && 'is-active',
                        !entry.enabled && 'is-off',
                        entry.danger && 'is-danger',
                      )}
                    >
                      <div className="shl-item-main">
                        {isEditing ? (
                          <>
                            <input
                              type="text"
                              value={editingDraft}
                              maxLength={SHELL_LIST_MAX_COMMAND_CHARS}
                              autoFocus
                              className="shl-edit-input"
                              onChange={(event) => {
                                setEditingDraft(event.target.value);
                                if (editError) setEditError(null);
                              }}
                              onKeyDown={(event) => {
                                if (event.key === 'Enter') {
                                  event.preventDefault();
                                  void commitEdit(entry.id);
                                } else if (event.key === 'Escape') {
                                  cancelEdit();
                                }
                              }}
                            />
                            {editError ? (
                              <p className="shl-error" role="alert">
                                {editError}
                              </p>
                            ) : null}
                          </>
                        ) : (
                          <>
                            <span className="shl-cmd">{entry.command}</span>
                            <div className="shl-item-meta">
                              <span className={cx('shl-scope-chip', broad && 'broad')}>
                                {broad ? 'All subcommands' : 'Prefix + args'}
                              </span>
                              {entry.danger ? (
                                <Tip
                                  label={`Flagged by dangerousCommands.ts (${entry.danger.description}) — will still require manual approval`}
                                >
                                  <span className="shl-danger-chip">
                                    <ShieldAlert className="ic" aria-hidden="true" />
                                    Guarded
                                  </span>
                                </Tip>
                              ) : null}
                            </div>
                          </>
                        )}
                      </div>

                      <div className="shl-item-acts">
                        {isEditing ? (
                          <>
                            <button
                              type="button"
                              className="ib xs"
                              aria-label="Save command"
                              disabled={busy || !editingDraft.trim()}
                              onClick={() => void commitEdit(entry.id)}
                            >
                              <Check
                                className="ic"
                                style={{ color: 'rgb(var(--c-ok))' }}
                                aria-hidden="true"
                              />
                            </button>
                            <button
                              type="button"
                              className="ib xs"
                              aria-label="Cancel edit"
                              onClick={cancelEdit}
                            >
                              <X className="ic" aria-hidden="true" />
                            </button>
                          </>
                        ) : (
                          <>
                            <button
                              type="button"
                              role="switch"
                              aria-checked={entry.enabled}
                              aria-label={`${entry.command} ${entry.enabled ? 'enabled' : 'disabled'}`}
                              className={cx('tb-toggle', entry.enabled && 'on')}
                              style={{ marginTop: 0 }}
                              disabled={busy}
                              onClick={() => void handleToggleEntry(entry, !entry.enabled)}
                            >
                              <span className="tb-toggle-thumb" aria-hidden="true" />
                            </button>
                            <button
                              type="button"
                              className="ib xs"
                              aria-label={`Edit ${entry.command}`}
                              disabled={busy}
                              onClick={() => startEdit(entry)}
                            >
                              <Pencil className="ic" aria-hidden="true" />
                            </button>
                            <button
                              type="button"
                              className="ib xs shl-del"
                              aria-label={`Remove ${entry.command}`}
                              disabled={busy}
                              onClick={() => void handleRemoveEntry(entry.id)}
                            >
                              <Trash2 className="ic" aria-hidden="true" />
                            </button>
                          </>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </>
        )}

        <div className="shl-guard-note">
          <div className="shl-guard-head">
            <ShieldCheck className="ic" aria-hidden="true" />
            <span>Session Security &amp; Guards</span>
          </div>
          <ul className="shl-guard-list">
            <li>Isolated to this chat session — never affects other sessions.</li>
            <li>
              Blocks command chaining (<code>&amp;&amp;</code>, <code>||</code>, <code>;</code>,{' '}
              <code>|</code>, <code>&amp;</code>), redirects (<code>&gt;</code>, <code>&lt;</code>),
              and subshells (<code>$(...)</code>, <code>`</code>).
            </li>
            <li>
              Works together with <code>dangerousCommands.ts</code> to keep destructive actions
              guarded.
            </li>
          </ul>
        </div>
      </div>
    </aside>
  );
}
