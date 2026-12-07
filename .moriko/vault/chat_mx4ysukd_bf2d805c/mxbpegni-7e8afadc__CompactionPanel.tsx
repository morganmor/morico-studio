import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  Check,
  ChevronDown,
  ChevronUp,
  Download,
  Eye,
  EyeOff,
  Pencil,
  Sparkles,
  Trash2,
  Upload,
  X,
} from './icons';
import {
  assembleCumulativeSummaries,
  checkpointEffectiveTokens,
  checkpointStoredTokens,
  formatCheckpointLabel,
} from '../../shared/compactionChain';
import {
  estimateTokens,
  formatAllCheckpointsSummary,
  formatCumulativeSummary,
  getCompactionCheckpoints,
  isCompactionCheckpointInjected,
  normalizeCompactionSectionHeading,
  parseCompactionSummarySections,
} from '../lib/compaction';
import { downloadJson, exportCompactionApi, importCompactionApi } from '../lib/api';
import { useStore } from '../store/useStore';
import type { CompactionCheckpoint, ConversationCompaction } from '../types';
import { Toggle, cx } from './ui';

interface CompactionPanelProps {
  open: boolean;
  onClose: () => void;
  onCompactNow?: (focus?: string) => void;
}

type FilterTab = 'all' | 'injected' | 'excluded';

function summarizePreviewLine(summary: string): string {
  const parsed = parseCompactionSummarySections(summary);
  const preferred = [
    'current work',
    'primary request and intent',
    'next step',
    'key technical concepts',
  ];
  for (const target of preferred) {
    const found = parsed.sections.find((sec) => sec.normalizedHeading.includes(target));
    if (found && found.body) {
      const firstLine = found.body
        .split(/\r?\n/)
        .map((line) => line.replace(/^[-*]\s+/, '').trim())
        .find((line) => line.length > 0 && line !== '(none)');
      if (firstLine) {
        return firstLine.length > 140 ? `${firstLine.slice(0, 140)}…` : firstLine;
      }
    }
  }
  const rawLine = (summary ?? '')
    .split(/\r?\n/)
    .map((line) => line.replace(/^#+\s*/, '').replace(/^[-*]\s+/, '').trim())
    .find((line) => line.length > 0 && line !== '(none)');
  if (!rawLine) return 'Empty summary';
  return rawLine.length > 140 ? `${rawLine.slice(0, 140)}…` : rawLine;
}

function formatShortTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0';
  if (tokens >= 1000) {
    const k = tokens / 1000;
    return `${k >= 100 ? Math.round(k) : Math.round(k * 10) / 10}k`;
  }
  return String(Math.round(tokens));
}

export function CompactionPanel({ open, onClose }: CompactionPanelProps) {
  const conversation = useStore((state) => state.activeConversation());
  const setCompaction = useStore((state) => state.setCompaction);
  const setLiveContext = useStore((state) => state.setLiveContext);
  const showNotice = useStore((state) => state.showNotice);

  const [tab, setTab] = useState<FilterTab>('all');
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const rootRef = useRef<HTMLElement>(null);
  const importInputRef = useRef<HTMLInputElement>(null);

  const sessionId = conversation?.id;
  const compaction = conversation?.compaction;

  const checkpoints = useMemo<CompactionCheckpoint[]>(
    () => getCompactionCheckpoints(compaction),
    [compaction],
  );

  const bundle = useMemo(
    () => assembleCumulativeSummaries(compaction),
    [compaction],
  );

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (editingId) {
          setEditingId(null);
          return;
        }
        onClose();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open, onClose, editingId]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Element | null;
      if (!target) return;
      if (rootRef.current?.contains(target)) return;
      if (target.closest('[data-plus-item]') || target.closest('[data-compaction-toggle]')) return;
      onClose();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [open, onClose]);

  if (!open) return null;

  const commitCompactionUpdate = (
    nextCheckpoints: CompactionCheckpoint[],
    nextExcludedSections?: string[],
    extraCoveredTurnIds?: string[],
  ) => {
    if (!sessionId || !compaction) return;
    if (nextCheckpoints.length === 0) {
      setCompaction(sessionId, undefined);
      return;
    }
    const cleanGlobalExcluded = (nextExcludedSections ?? compaction.excludedSections ?? []).filter(
      (sec) => typeof sec === 'string' && sec.trim().length > 0,
    );
    const allCovered = [
      ...new Set([
        ...(compaction.coveredTurnIds ?? []),
        ...nextCheckpoints.flatMap((cp) => cp.coveredTurnIds ?? []),
        ...(extraCoveredTurnIds ?? []),
      ]),
    ];
    const summaryText =
      formatCumulativeSummary(nextCheckpoints, cleanGlobalExcluded) ||
      formatAllCheckpointsSummary(nextCheckpoints);
    const nextCompaction: ConversationCompaction = {
      ...compaction,
      summary: summaryText,
      coveredTurnIds: allCovered,
      createdAt: Math.max(Date.now(), (compaction.createdAt ?? 0) + 1),
      checkpoints: nextCheckpoints,
      ...(cleanGlobalExcluded.length > 0 ? { excludedSections: cleanGlobalExcluded } : { excludedSections: undefined }),
    };
    if (!cleanGlobalExcluded.length) {
      delete nextCompaction.excludedSections;
    }
    setCompaction(sessionId, nextCompaction);
  };

  const toggleCheckpointInjected = (checkpointId: string, nextInjected: boolean) => {
    const next = checkpoints.map((cp) =>
      cp.id === checkpointId ? { ...cp, injected: nextInjected } : cp,
    );
    commitCompactionUpdate(next);
  };

  const setAllInjected = (injected: boolean) => {
    const next = checkpoints.map((cp) => ({ ...cp, injected }));
    commitCompactionUpdate(next);
  };

  const toggleCheckpointSection = (checkpointId: string, heading: string) => {
    const norm = normalizeCompactionSectionHeading(heading);
    const next = checkpoints.map((cp) => {
      if (cp.id !== checkpointId) return cp;
      const current = cp.excludedSections ?? [];
      const exists = current.some((item) => normalizeCompactionSectionHeading(item) === norm);
      const updated = exists
        ? current.filter((item) => normalizeCompactionSectionHeading(item) !== norm)
        : [...current, heading];
      const clone: CompactionCheckpoint = { ...cp };
      if (updated.length > 0) clone.excludedSections = updated;
      else delete clone.excludedSections;
      return clone;
    });
    commitCompactionUpdate(next);
  };

  const startEditCheckpoint = (cp: CompactionCheckpoint) => {
    setEditingId(cp.id);
    setEditDraft(cp.summary);
    setExpandedIds((prev) => ({ ...prev, [cp.id]: true }));
  };

  const saveEditCheckpoint = (checkpointId: string) => {
    const trimmed = editDraft.trim();
    if (!trimmed) return;
    const next = checkpoints.map((cp) =>
      cp.id === checkpointId
        ? {
            ...cp,
            summary: trimmed,
            summaryTokens: estimateTokens(trimmed),
          }
        : cp,
    );
    commitCompactionUpdate(next);
    setEditingId(null);
  };

  const deleteCheckpoint = (checkpointId: string) => {
    if (confirmDeleteId !== checkpointId) {
      setConfirmDeleteId(checkpointId);
      return;
    }
    setConfirmDeleteId(null);
    const target = checkpoints.find((cp) => cp.id === checkpointId);
    const remaining = checkpoints.filter((cp) => cp.id !== checkpointId);
    commitCompactionUpdate(remaining, undefined, target?.coveredTurnIds);
  };

  const handleExportCompaction = async () => {
    if (!sessionId) return;
    try {
      const exported = await exportCompactionApi(sessionId);
      downloadJson(`compaction-${sessionId}.json`, exported);
    } catch {
    }
  };

  const handleImportCompaction = async (file: File) => {
    if (!sessionId) return;
    try {
      const parsed = JSON.parse(await file.text()) as unknown;
      const res = await importCompactionApi(sessionId, parsed, 'replace');
      if (res.compaction) {
        useStore.getState().patchConversation(sessionId, { compaction: res.compaction });
      }
      if (res.liveContext) {
        setLiveContext(sessionId, res.liveContext, true);
      }
    } catch (cause) {
      showNotice(
        'export.importFailed',
        undefined,
        cause instanceof Error ? { detail: cause.message } : undefined,
      );
    }
  };

  const visibleCheckpoints = checkpoints.filter((cp) => {
    const injected = isCompactionCheckpointInjected(cp);
    if (tab === 'injected') return injected;
    if (tab === 'excluded') return !injected;
    return true;
  });

  const percent = checkpoints.length
    ? Math.round((bundle.checkpointCount / checkpoints.length) * 100)
    : 0;

  return (
    <aside
      ref={rootRef}
      aria-label="Compaction Summaries"
      style={{
        position: 'fixed',
        right: 12,
        top: 12,
        zIndex: 40,
        display: 'flex',
        height: 'calc(100vh - 1.5rem)',
        width: 420,
        maxWidth: 'calc(100vw - 1.5rem)',
        flexDirection: 'column',
        overflow: 'hidden',
        borderRadius: 'var(--r-lg)',
        border: '1px solid var(--line)',
        background: 'rgb(var(--c-canvas))',
        boxShadow: 'var(--sh2)',
        animation: 'mIn .25s var(--ease)',
      }}
    >
      <header style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '14px 16px 0' }}>
        <Archive
          className="ic"
          style={{ width: 20, height: 20, flexShrink: 0, color: 'rgb(var(--c-accent))' }}
          aria-hidden="true"
        />
        <div style={{ minWidth: 0, flex: 1 }}>
          <h2 style={{ margin: 0, fontSize: 15, fontWeight: 600, lineHeight: 1.2, color: 'rgb(var(--c-ink))' }}>
            Compaction Summaries
          </h2>
          <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>
            {!sessionId
              ? 'Open a chat first'
              : checkpoints.length > 0
                ? `${bundle.checkpointCount} of ${bundle.totalCheckpointCount} injected · ~${formatShortTokens(bundle.totalSummaryTokens)} tok`
                : 'No checkpoint summaries yet'}
          </div>
        </div>
        {sessionId ? (
          <>
            <button
              type="button"
              className="ib sm"
              title="Import compaction.json"
              aria-label="Import compaction.json"
              onClick={() => importInputRef.current?.click()}
            >
              <Upload className="ic" aria-hidden="true" />
            </button>
            <button
              type="button"
              className="ib sm"
              title="Export compaction.json"
              aria-label="Export compaction.json"
              disabled={checkpoints.length === 0}
              onClick={() => void handleExportCompaction()}
            >
              <Download className="ic" aria-hidden="true" />
            </button>
            <input
              ref={importInputRef}
              type="file"
              accept="application/json,.json"
              hidden
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = '';
                if (file) void handleImportCompaction(file);
              }}
            />
          </>
        ) : null}
        <button
          type="button"
          className="ib"
          aria-label="Close compaction summaries panel"
          onClick={onClose}
        >
          <X className="ic" aria-hidden="true" />
        </button>
      </header>

      {checkpoints.length > 0 ? (
        <>
          <div style={{ padding: '12px 16px 0' }}>
            <div className="todop-bar" role="progressbar" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100}>
              <div style={{ width: `${percent}%` }} />
            </div>
          </div>

          <div style={{ padding: '10px 16px 4px', display: 'flex', alignItems: 'center', gap: 8 }}>
            <div className="todop-seg" role="tablist" style={{ flex: 1 }}>
              {(['all', 'injected', 'excluded'] as FilterTab[]).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  role="tab"
                  aria-selected={tab === mode}
                  className={tab === mode ? 'on' : undefined}
                  onClick={() => setTab(mode)}
                >
                  {mode === 'all' ? 'All' : mode === 'injected' ? 'Injected' : 'Excluded'}{' '}
                  <span style={{ opacity: 0.6 }}>
                    {mode === 'all'
                      ? checkpoints.length
                      : mode === 'injected'
                        ? bundle.checkpointCount
                        : bundle.excludedCheckpointCount}
                  </span>
                </button>
              ))}
            </div>
            <button
              type="button"
              className="todop-chip"
              onClick={() => setAllInjected(bundle.checkpointCount < checkpoints.length)}
              style={{ fontSize: 11, whiteSpace: 'nowrap' }}
            >
              {bundle.checkpointCount < checkpoints.length ? 'Enable all' : 'Disable all'}
            </button>
          </div>
        </>
      ) : null}

      <div style={{ minHeight: 0, flex: 1, overflowY: 'auto', padding: '6px 16px 16px' }}>
        {!sessionId ? (
          <p className="todop-empty" style={{ padding: '28px 8px', fontSize: 12.5 }}>
            Summaries belong to a conversation — open or start a chat first.
          </p>
        ) : checkpoints.length === 0 ? (
          <div className="todop-empty">
            <Sparkles className="ic" style={{ width: 24, height: 24, color: 'var(--faint)' }} aria-hidden="true" />
            <div style={{ fontWeight: 500, color: 'rgb(var(--c-ink))', marginTop: 6 }}>
              No compaction summaries yet
            </div>
            <div style={{ fontSize: 12, marginTop: 2 }}>
              Checkpoint summaries will appear here once this conversation is compacted.
            </div>
          </div>
        ) : visibleCheckpoints.length === 0 ? (
          <div className="todop-empty">
            <Archive className="ic" style={{ width: 24, height: 24, color: 'var(--faint)' }} aria-hidden="true" />
            <div style={{ fontWeight: 500, color: 'rgb(var(--c-ink))', marginTop: 6 }}>
              {tab === 'injected' ? 'No summaries injected' : 'No excluded summaries'}
            </div>
            <div style={{ fontSize: 12, marginTop: 2 }}>
              {tab === 'injected'
                ? 'Toggle a summary in the All tab to inject it into context.'
                : 'All summaries are currently injected into context.'}
            </div>
          </div>
        ) : (
          <ul style={{ margin: 0, padding: 0, listStyle: 'none', display: 'flex', flexDirection: 'column', gap: 8 }}>
            {visibleCheckpoints.map((cp) => {
              const arrayIdx = checkpoints.findIndex((item) => item.id === cp.id);
              const num = typeof cp.index === 'number' && cp.index > 0 ? Math.trunc(cp.index) : arrayIdx + 1;
              const injected = isCompactionCheckpointInjected(cp);
              const storedTok = checkpointStoredTokens(cp);
              const effectiveTok = checkpointEffectiveTokens(cp, compaction?.excludedSections);
              const expanded = Boolean(expandedIds[cp.id]);
              const isEditing = editingId === cp.id;
              const parsed = parseCompactionSummarySections(cp.summary);
              const localExcludedSet = new Set(
                (cp.excludedSections ?? []).map((s) => normalizeCompactionSectionHeading(s)),
              );
              const previewSnippet = summarizePreviewLine(cp.summary);

              return (
                <li
                  key={cp.id}
                  style={{
                    borderRadius: 'var(--r-md)',
                    border: injected
                      ? '1px solid rgb(var(--c-accent) / 0.4)'
                      : '1px solid var(--line)',
                    background: injected
                      ? 'rgb(var(--c-elev) / 0.5)'
                      : 'rgb(var(--c-canvas))',
                    opacity: injected ? 1 : 0.68,
                  }}
                >
                  <div style={{ padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: 5 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                      <Toggle
                        checked={injected}
                        onChange={(nextVal) => toggleCheckpointInjected(cp.id, nextVal)}
                        label={`Inject Summary ${num}`}
                        hideLabel
                      />

                      <button
                        type="button"
                        onClick={() => setExpandedIds((prev) => ({ ...prev, [cp.id]: !expanded }))}
                        style={{
                          flex: 1,
                          minWidth: 0,
                          display: 'flex',
                          alignItems: 'center',
                          gap: 6,
                          background: 'none',
                          border: 0,
                          padding: 0,
                          textAlign: 'left',
                          cursor: 'pointer',
                          color: 'inherit',
                        }}
                      >
                        <span
                          style={{
                            fontSize: 12.5,
                            fontWeight: 600,
                            color: 'rgb(var(--c-ink))',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          Checkpoint {formatCheckpointLabel(num)} — Summary {num}
                        </span>
                      </button>

                      <span
                        style={{
                          fontFamily: 'var(--f-mono)',
                          fontSize: 11,
                          padding: '2px 6px',
                          borderRadius: 6,
                          background: injected ? 'var(--c-accent-soft)' : 'rgb(var(--c-elev))',
                          color: injected ? 'rgb(var(--c-accent))' : 'var(--faint)',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {injected
                          ? effectiveTok !== storedTok
                            ? `~${formatShortTokens(effectiveTok)}/${formatShortTokens(storedTok)} tok`
                            : `~${formatShortTokens(storedTok)} tok`
                          : `0/${formatShortTokens(storedTok)} tok`}
                      </span>

                      <button
                        type="button"
                        className="ib sm"
                        aria-label={expanded ? 'Collapse summary' : 'Expand summary'}
                        onClick={() => setExpandedIds((prev) => ({ ...prev, [cp.id]: !expanded }))}
                      >
                        {expanded ? (
                          <ChevronUp className="ic" style={{ width: 14, height: 14 }} aria-hidden="true" />
                        ) : (
                          <ChevronDown className="ic" style={{ width: 14, height: 14 }} aria-hidden="true" />
                        )}
                      </button>
                    </div>

                    {!expanded ? (
                      <div
                        style={{
                          fontSize: 11.5,
                          color: 'var(--muted)',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {previewSnippet}
                      </div>
                    ) : null}

                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 6,
                        fontSize: 10.5,
                        color: 'var(--faint)',
                      }}
                    >
                      <span>{cp.coveredTurnIds?.length ?? 0} turns</span>
                      <span>· {cp.trigger ?? 'manual'}</span>
                      {parsed.sections.length > 0 ? (
                        <span>
                          · {parsed.sections.filter((s) => !localExcludedSet.has(s.normalizedHeading)).length}/{parsed.sections.length} sections
                        </span>
                      ) : null}
                    </div>
                  </div>

                  {expanded ? (
                    <div
                      style={{
                        borderTop: '1px solid var(--line)',
                        padding: '10px 12px',
                        background: 'rgb(var(--c-field) / 0.65)',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 8,
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                        <span style={{ fontSize: 11, fontWeight: 600, color: 'var(--muted)' }}>
                          {isEditing ? `Editing Summary ${num}` : `Sections`}
                        </span>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                          {!isEditing ? (
                            <button
                              type="button"
                              className="todop-chip"
                              onClick={() => startEditCheckpoint(cp)}
                              style={{ fontSize: 10.5, padding: '1px 6px' }}
                            >
                              <Pencil className="ic" style={{ width: 10, height: 10 }} aria-hidden="true" />
                              Edit
                            </button>
                          ) : null}
                          <button
                            type="button"
                            className="todop-chip"
                            onClick={() => deleteCheckpoint(cp.id)}
                            style={{
                              fontSize: 10.5,
                              padding: '1px 6px',
                              color: confirmDeleteId === cp.id ? 'rgb(var(--c-danger))' : undefined,
                              borderColor: confirmDeleteId === cp.id ? 'rgb(var(--c-danger))' : undefined,
                            }}
                          >
                            <Trash2 className="ic" style={{ width: 10, height: 10 }} aria-hidden="true" />
                            {confirmDeleteId === cp.id ? 'Confirm?' : 'Delete'}
                          </button>
                        </div>
                      </div>

                      {isEditing ? (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                          <textarea
                            value={editDraft}
                            onChange={(event) => setEditDraft(event.target.value)}
                            rows={12}
                            className="field"
                            style={{
                              width: '100%',
                              fontFamily: 'var(--f-mono)',
                              fontSize: 11.5,
                              lineHeight: 1.55,
                              resize: 'vertical',
                            }}
                          />
                          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
                            <button
                              type="button"
                              className="btn ghost sm"
                              onClick={() => setEditingId(null)}
                            >
                              Cancel
                            </button>
                            <button
                              type="button"
                              className="btn primary sm"
                              disabled={!editDraft.trim()}
                              onClick={() => saveEditCheckpoint(cp.id)}
                            >
                              <Check className="ic" aria-hidden="true" />
                              Save
                            </button>
                          </div>
                        </div>
                      ) : parsed.sections.length > 0 ? (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                          {parsed.sections.map((sec) => {
                            const locallyOff = localExcludedSet.has(sec.normalizedHeading);
                            const sectionActive = !locallyOff;
                            return (
                              <div
                                key={sec.normalizedHeading}
                                style={{
                                  borderRadius: 6,
                                  border: '1px solid var(--line)',
                                  background: sectionActive ? 'rgb(var(--c-canvas))' : 'rgb(var(--c-elev) / 0.35)',
                                  opacity: sectionActive ? 1 : 0.6,
                                  padding: '7px 10px',
                                }}
                              >
                                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                                  <button
                                    type="button"
                                    onClick={() => toggleCheckpointSection(cp.id, sec.heading)}
                                    style={{
                                      display: 'flex',
                                      alignItems: 'center',
                                      gap: 6,
                                      background: 'none',
                                      border: 0,
                                      padding: 0,
                                      cursor: 'pointer',
                                      color: 'rgb(var(--c-ink))',
                                      fontSize: 11.5,
                                      fontWeight: 600,
                                      textAlign: 'left',
                                    }}
                                    title={sectionActive ? 'Click to exclude this section' : 'Click to include this section'}
                                  >
                                    {sectionActive ? (
                                      <Eye className="ic" style={{ width: 12, height: 12, color: 'rgb(var(--c-accent))' }} aria-hidden="true" />
                                    ) : (
                                      <EyeOff className="ic" style={{ width: 12, height: 12, color: 'var(--faint)' }} aria-hidden="true" />
                                    )}
                                    <span>{sec.heading}</span>
                                  </button>
                                  <span style={{ fontFamily: 'var(--f-mono)', fontSize: 10.5, color: 'var(--faint)' }}>
                                    ~{formatShortTokens(sec.tokens)} tok
                                  </span>
                                </div>
                                {sectionActive && sec.body ? (
                                  <pre
                                    style={{
                                      margin: '6px 0 0',
                                      whiteSpace: 'pre-wrap',
                                      wordBreak: 'break-word',
                                      fontFamily: 'var(--f-mono)',
                                      fontSize: 10.5,
                                      lineHeight: 1.5,
                                      color: 'var(--muted)',
                                      maxHeight: 160,
                                      overflowY: 'auto',
                                    }}
                                  >
                                    {sec.body}
                                  </pre>
                                ) : null}
                              </div>
                            );
                          })}
                        </div>
                      ) : (
                        <pre
                          style={{
                            margin: 0,
                            whiteSpace: 'pre-wrap',
                            wordBreak: 'break-word',
                            fontFamily: 'var(--f-mono)',
                            fontSize: 11,
                            lineHeight: 1.55,
                            color: 'var(--muted)',
                          }}
                        >
                          {cp.summary}
                        </pre>
                      )}
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </aside>
  );
}

                borderRadius: 'var(--r-md)',
                border: '1px solid var(--line)',
                background: 'rgb(var(--c-elev) / 0.5)',
              }}
            >
              <div style={{ minWidth: 0, flex: 1 }}>
                <div style={{ fontSize: 12, fontWeight: 600, color: 'rgb(var(--c-ink))', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {liveInjection ? liveInjection.title : 'Tidak ada summary yang diinjeksikan (0 token)'}
                </div>
                <div style={{ fontSize: 11, color: 'var(--faint)', marginTop: 1 }}>
                  {liveInjection
                    ? `${liveInjection.content.length.toLocaleString('id-ID')} karakter · ~${bundle.totalSummaryTokens.toLocaleString('id-ID')} token`
                    : 'Blok COMPACTION MEMORY tidak akan dikirim ke model pada giliran berikutnya.'}
                </div>
              </div>
              {liveInjection ? (
                <button
                  type="button"
                  className="btn ghost sm"
                  onClick={() => {
                    void navigator.clipboard.writeText(liveInjection.content).then(() => {
                      setCopiedPreview(true);
                      window.setTimeout(() => setCopiedPreview(false), 1600);
                    });
                  }}
                >
                  {copiedPreview ? <Check className="ic" aria-hidden="true" /> : <Copy className="ic" aria-hidden="true" />}
                  {copiedPreview ? 'Tersalin' : 'Salin Payload'}
                </button>
              ) : null}
            </div>

            {liveInjection ? (
              <pre
                style={{
                  margin: 0,
                  padding: 12,
                  borderRadius: 'var(--r-md)',
                  border: '1px solid var(--line)',
                  background: 'rgb(var(--c-field))',
                  whiteSpace: 'pre-wrap',
                  wordBreak: 'break-word',
                  fontFamily: 'var(--f-mono)',
                  fontSize: 11,
                  lineHeight: 1.6,
                  color: 'rgb(var(--c-ink))',
                }}
              >
                {liveInjection.content}
              </pre>
            ) : (
              <div className="todop-empty" style={{ padding: '28px 12px' }}>
                <EyeOff className="ic" style={{ width: 22, height: 22, color: 'var(--faint)' }} aria-hidden="true" />
                <div style={{ fontWeight: 500, color: 'rgb(var(--c-ink))', marginTop: 6 }}>
                  Injeksi Compaction Dinonaktifkan
                </div>
                <div style={{ fontSize: 12, marginTop: 2 }}>
                  Semua summary disimpan di disk tetapi tidak diinjeksikan ke system context.
                </div>
              </div>
            )}
          </div>
        ) : filteredCheckpoints.length === 0 ? (
          <div className="todop-empty" style={{ padding: '28px 12px' }}>
            <Filter className="ic" style={{ width: 22, height: 22, color: 'var(--faint)' }} aria-hidden="true" />
            <div style={{ fontWeight: 500, color: 'rgb(var(--c-ink))', marginTop: 6 }}>
              Tidak ada summary yang cocok
            </div>
            <div style={{ fontSize: 12, marginTop: 2 }}>
              Ubah kata kunci pencarian atau pilih tab lain.
            </div>
          </div>
        ) : (
          <ul style={{ margin: 0, padding: 0, listStyle: 'none', display: 'flex', flexDirection: 'column', gap: 8 }}>
            {filteredCheckpoints.map((cp) => {
              const arrayIdx = checkpoints.findIndex((item) => item.id === cp.id);
              const num = typeof cp.index === 'number' && cp.index > 0 ? Math.trunc(cp.index) : arrayIdx + 1;
              const injected = isCompactionCheckpointInjected(cp);
              const storedTok = checkpointStoredTokens(cp);
              const effectiveTok = checkpointEffectiveTokens(cp, compaction?.excludedSections);
              const expanded = Boolean(expandedIds[cp.id]);
              const isEditing = editingId === cp.id;
              const parsed = parseCompactionSummarySections(cp.summary);
              const localExcludedSet = new Set(
                (cp.excludedSections ?? []).map((s) => normalizeCompactionSectionHeading(s)),
              );
              const previewSnippet = summarizePreviewLine(cp.summary);

              return (
                <li
                  key={cp.id}
                  style={{
                    borderRadius: 'var(--r-md)',
                    border: injected
                      ? '1px solid rgb(var(--c-accent) / 0.45)'
                      : '1px solid var(--line)',
                    background: injected
                      ? 'rgb(var(--c-elev) / 0.55)'
                      : 'rgb(var(--c-canvas))',
                    opacity: injected ? 1 : 0.72,
                    transition: 'border-color .15s, opacity .15s, background .15s',
                  }}
                >
                  <div style={{ padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                      <Toggle
                        checked={injected}
                        onChange={(nextVal) => toggleCheckpointInjected(cp.id, nextVal)}
                        label={`Inject Summary ${num}`}
                        hideLabel
                      />

                      <button
                        type="button"
                        onClick={() => setExpandedIds((prev) => ({ ...prev, [cp.id]: !expanded }))}
                        style={{
                          flex: 1,
                          minWidth: 0,
                          display: 'flex',
                          alignItems: 'center',
                          gap: 6,
                          background: 'none',
                          border: 0,
                          padding: 0,
                          textAlign: 'left',
                          cursor: 'pointer',
                          color: 'inherit',
                        }}
                      >
                        <span
                          style={{
                            fontFamily: 'var(--f-mono)',
                            fontSize: 12,
                            fontWeight: 700,
                            color: injected ? 'rgb(var(--c-accent))' : 'var(--muted)',
                          }}
                        >
                          #{num}
                        </span>
                        <span
                          style={{
                            fontSize: 12.5,
                            fontWeight: 600,
                            color: 'rgb(var(--c-ink))',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          Checkpoint {formatCheckpointLabel(num)} — Summary {num}
                        </span>
                      </button>

                      <span
                        style={{
                          fontFamily: 'var(--f-mono)',
                          fontSize: 11,
                          padding: '2px 6px',
                          borderRadius: 6,
                          background: injected ? 'var(--c-accent-soft)' : 'rgb(var(--c-elev))',
                          color: injected ? 'rgb(var(--c-accent))' : 'var(--faint)',
                          whiteSpace: 'nowrap',
                        }}
                        title={
                          injected
                            ? `Diinjeksikan (~${effectiveTok.toLocaleString('id-ID')} dari ~${storedTok.toLocaleString('id-ID')} token)`
                            : `Disimpan, tidak diinjeksikan (~${storedTok.toLocaleString('id-ID')} token dihemat)`
                        }
                      >
                        {injected
                          ? effectiveTok !== storedTok
                            ? `~${formatShortTokens(effectiveTok)}/${formatShortTokens(storedTok)} tok`
                            : `~${formatShortTokens(storedTok)} tok`
                          : `0/${formatShortTokens(storedTok)} tok`}
                      </span>

                      <button
                        type="button"
                        className="ib sm"
                        aria-label={expanded ? 'Tutup rincian summary' : 'Buka rincian summary'}
                        onClick={() => setExpandedIds((prev) => ({ ...prev, [cp.id]: !expanded }))}
                      >
                        {expanded ? (
                          <ChevronUp className="ic" style={{ width: 14, height: 14 }} aria-hidden="true" />
                        ) : (
                          <ChevronDown className="ic" style={{ width: 14, height: 14 }} aria-hidden="true" />
                        )}
                      </button>
                    </div>

                    {!expanded ? (
                      <div
                        style={{
                          fontSize: 11.5,
                          color: 'var(--muted)',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                          paddingLeft: 2,
                        }}
                      >
                        {previewSnippet}
                      </div>
                    ) : null}

                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 6,
                        flexWrap: 'wrap',
                        fontSize: 10.5,
                        color: 'var(--faint)',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <span
                          style={{
                            padding: '1px 6px',
                            borderRadius: 4,
                            background: injected ? 'rgb(var(--c-ok) / 0.12)' : 'rgb(var(--c-elev))',
                            color: injected ? 'rgb(var(--c-ok))' : 'var(--faint)',
                            fontWeight: 600,
                          }}
                        >
                          {injected ? 'INJECTED' : 'EXCLUDED'}
                        </span>
                        <span>{cp.coveredTurnIds?.length ?? 0} turns</span>
                        <span>· {cp.trigger ?? 'manual'}</span>
                        {parsed.sections.length > 0 ? (
                          <span>
                            · {parsed.sections.filter((s) => !globalExcludedSet.has(s.normalizedHeading) && !localExcludedSet.has(s.normalizedHeading)).length}/{parsed.sections.length} bagian
                          </span>
                        ) : null}
                      </div>

                      <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                        <button
                          type="button"
                          className="todop-chip"
                          title="Hanya injeksikan summary ini saja"
                          onClick={() => applySelectionPredicate((item) => item.id === cp.id)}
                          style={{ fontSize: 10.5, padding: '1px 6px' }}
                        >
                          Solo
                        </button>
                        <button
                          type="button"
                          className="todop-chip"
                          title={`Injeksi Summary 1 + mulai dari Summary ${num} hingga terbaru`}
                          onClick={() =>
                            applySelectionPredicate(
                              (_item, itemNum, idx) => idx === 0 || itemNum === 1 || itemNum >= num,
                            )
                          }
                          style={{ fontSize: 10.5, padding: '1px 6px' }}
                        >
                          #1 + &gt;={num}
                        </button>
                        <button
                          type="button"
                          className="todop-chip"
                          title="Edit isi summary ini"
                          onClick={() => startEditCheckpoint(cp)}
                          style={{ fontSize: 10.5, padding: '1px 6px' }}
                        >
                          <Pencil className="ic" style={{ width: 10, height: 10 }} aria-hidden="true" />
                          Edit
                        </button>
                        <button
                          type="button"
                          className="todop-chip"
                          title={confirmDeleteId === cp.id ? 'Klik sekali lagi untuk menghapus permanen' : 'Hapus checkpoint ini'}
                          onClick={() => deleteCheckpoint(cp.id)}
                          style={{
                            fontSize: 10.5,
                            padding: '1px 6px',
                            color: confirmDeleteId === cp.id ? 'rgb(var(--c-danger))' : undefined,
                            borderColor: confirmDeleteId === cp.id ? 'rgb(var(--c-danger))' : undefined,
                          }}
                        >
                          <Trash2 className="ic" style={{ width: 10, height: 10 }} aria-hidden="true" />
                          {confirmDeleteId === cp.id ? 'Yakin?' : 'Hapus'}
                        </button>
                      </div>
                    </div>
                  </div>

                  {expanded ? (
                    <div
                      style={{
                        borderTop: '1px solid var(--line)',
                        padding: '10px 12px',
                        background: 'rgb(var(--c-field) / 0.65)',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 10,
                      }}
                    >
                      {isEditing ? (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                            <span style={{ fontSize: 11.5, fontWeight: 600, color: 'rgb(var(--c-ink))' }}>
                              Edit Markdown Summary #{num}
                            </span>
                            <span style={{ fontFamily: 'var(--f-mono)', fontSize: 11, color: 'var(--muted)' }}>
                              ~{estimateTokens(editDraft).toLocaleString('id-ID')} token
                            </span>
                          </div>
                          <textarea
                            value={editDraft}
                            onChange={(event) => setEditDraft(event.target.value)}
                            rows={14}
                            className="field"
                            style={{
                              width: '100%',
                              fontFamily: 'var(--f-mono)',
                              fontSize: 11.5,
                              lineHeight: 1.55,
                              resize: 'vertical',
                            }}
                          />
                          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
                            <button
                              type="button"
                              className="btn ghost sm"
                              onClick={() => setEditingId(null)}
                            >
                              Batal
                            </button>
                            <button
                              type="button"
                              className="btn primary sm"
                              disabled={!editDraft.trim()}
                              onClick={() => saveEditCheckpoint(cp.id)}
                            >
                              <Check className="ic" aria-hidden="true" />
                              Simpan Summary
                            </button>
                          </div>
                        </div>
                      ) : parsed.sections.length > 0 ? (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                            <span style={{ fontSize: 11, fontWeight: 600, color: 'var(--muted)' }}>
                              Bagian Summary #{num} (klik bagian untuk aktif/nonaktifkan khusus di summary ini):
                            </span>
                            {cp.excludedSections && cp.excludedSections.length > 0 ? (
                              <button
                                type="button"
                                className="todop-chip"
                                onClick={() => {
                                  const next = checkpoints.map((item) => {
                                    if (item.id !== cp.id) return item;
                                    const clone = { ...item };
                                    delete clone.excludedSections;
                                    return clone;
                                  });
                                  commitCompactionUpdate(next);
                                }}
                                style={{ fontSize: 10.5 }}
                              >
                                Reset Bagian #{num}
                              </button>
                            ) : null}
                          </div>

                          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                            {parsed.sections.map((sec) => {
                              const globallyOff = globalExcludedSet.has(sec.normalizedHeading);
                              const locallyOff = localExcludedSet.has(sec.normalizedHeading);
                              const sectionActive = !globallyOff && !locallyOff;
                              return (
                                <div
                                  key={sec.normalizedHeading}
                                  style={{
                                    borderRadius: 6,
                                    border: '1px solid var(--line)',
                                    background: sectionActive ? 'rgb(var(--c-canvas))' : 'rgb(var(--c-elev) / 0.35)',
                                    opacity: sectionActive ? 1 : 0.6,
                                    padding: '7px 10px',
                                  }}
                                >
                                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                                    <button
                                      type="button"
                                      onClick={() => toggleCheckpointSection(cp.id, sec.heading)}
                                      style={{
                                        display: 'flex',
                                        alignItems: 'center',
                                        gap: 6,
                                        background: 'none',
                                        border: 0,
                                        padding: 0,
                                        cursor: 'pointer',
                                        color: 'rgb(var(--c-ink))',
                                        fontSize: 11.5,
                                        fontWeight: 600,
                                        textAlign: 'left',
                                      }}
                                      title={
                                        globallyOff
                                          ? 'Dinonaktifkan lewat Filter Bagian Global'
                                          : locallyOff
                                            ? 'Klik untuk mengikutsertakan bagian ini'
                                            : 'Klik untuk mengecualikan bagian ini dari Summary #' + num
                                      }
                                    >
                                      {sectionActive ? (
                                        <Eye className="ic" style={{ width: 12, height: 12, color: 'rgb(var(--c-accent))' }} aria-hidden="true" />
                                      ) : (
                                        <EyeOff className="ic" style={{ width: 12, height: 12, color: 'var(--faint)' }} aria-hidden="true" />
                                      )}
                                      <span>{sec.heading}</span>
                                    </button>
                                    <span style={{ fontFamily: 'var(--f-mono)', fontSize: 10.5, color: 'var(--faint)' }}>
                                      {globallyOff
                                        ? 'Global OFF'
                                        : locallyOff
                                          ? `OFF (~${formatShortTokens(sec.tokens)} tok)`
                                          : `~${formatShortTokens(sec.tokens)} tok`}
                                    </span>
                                  </div>
                                  {sectionActive && sec.body ? (
                                    <pre
                                      style={{
                                        margin: '6px 0 0',
                                        whiteSpace: 'pre-wrap',
                                        wordBreak: 'break-word',
                                        fontFamily: 'var(--f-mono)',
                                        fontSize: 10.5,
                                        lineHeight: 1.5,
                                        color: 'var(--muted)',
                                        maxHeight: 180,
                                        overflowY: 'auto',
                                      }}
                                    >
                                      {sec.body}
                                    </pre>
                                  ) : null}
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      ) : (
                        <pre
                          style={{
                            margin: 0,
                            whiteSpace: 'pre-wrap',
                            wordBreak: 'break-word',
                            fontFamily: 'var(--f-mono)',
                            fontSize: 11,
                            lineHeight: 1.55,
                            color: 'var(--muted)',
                          }}
                        >
                          {cp.summary}
                        </pre>
                      )}
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </aside>
  );
}
