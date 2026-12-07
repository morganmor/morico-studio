import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  Eye,
  EyeOff,
  Filter,
  Pencil,
  RotateCcw,
  Search,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Upload,
  X,
  Zap,
} from './icons';
import {
  assembleCumulativeSummaries,
  buildCompactionSystemInjection,
  checkpointEffectiveTokens,
  checkpointStoredTokens,
  formatCheckpointLabel,
  formatSummaryIndexRanges,
  parseSummaryRangeExpression,
} from '../../shared/compactionChain';
import {
  COMPACTION_STANDARD_SECTIONS,
  estimateTokens,
  formatAllCheckpointsSummary,
  formatCumulativeSummary,
  getCompactionCheckpoints,
  isCompactionCheckpointInjected,
  normalizeCompactionSectionHeading,
  parseCompactionSummarySections,
} from '../lib/compaction';
import { downloadJson, exportCompactionApi, importCompactionApi } from '../lib/api';
import { resolveCapability, useStore } from '../store/useStore';
import type { CompactionCheckpoint, ConversationCompaction } from '../types';
import { Toggle, cx } from './ui';

interface CompactionPanelProps {
  open: boolean;
  onClose: () => void;
  onCompactNow?: (focus?: string) => void;
}

type PanelTab = 'all' | 'injected' | 'excluded' | 'preview';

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

export function CompactionPanel({ open, onClose, onCompactNow }: CompactionPanelProps) {
  const conversation = useStore((state) => state.activeConversation());
  const setCompaction = useStore((state) => state.setCompaction);
  const setLiveContext = useStore((state) => state.setLiveContext);
  const showNotice = useStore((state) => state.showNotice);
  const compacting = useStore((state) => Boolean(state.activeId && state.compactingId === state.activeId));
  const defaultProviderId = useStore((state) => state.providerId);
  const defaultModel = useStore((state) => state.model);
  const providers = useStore((state) => state.providers);
  const modelMeta = useStore((state) => state.modelMeta);

  const [tab, setTab] = useState<PanelTab>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [rangeDraft, setRangeDraft] = useState('');
  const [rangeEditing, setRangeEditing] = useState(false);
  const [sectionFilterOpen, setSectionFilterOpen] = useState(false);
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [importMode, setImportMode] = useState<'replace' | 'merge'>('replace');
  const [copiedPreview, setCopiedPreview] = useState(false);
  const [compactFocusDraft, setCompactFocusDraft] = useState('');
  const [compactFocusOpen, setCompactFocusOpen] = useState(false);

  const rootRef = useRef<HTMLElement>(null);
  const importInputRef = useRef<HTMLInputElement>(null);

  const sessionId = conversation?.id;
  const compaction = conversation?.compaction;

  const effectiveProviderId = conversation?.providerId || defaultProviderId;
  const effectiveModel = conversation?.model || defaultModel;
  const capability = useMemo(
    () => resolveCapability(effectiveProviderId, effectiveModel),
    [effectiveProviderId, effectiveModel, providers, modelMeta],
  );

  const checkpoints = useMemo<CompactionCheckpoint[]>(
    () => getCompactionCheckpoints(compaction),
    [compaction],
  );

  const bundle = useMemo(
    () => assembleCumulativeSummaries(compaction),
    [compaction],
  );

  const liveInjection = useMemo(
    () => buildCompactionSystemInjection(compaction),
    [compaction],
  );

  const availableIndices = useMemo(
    () =>
      checkpoints.map((cp, idx) =>
        typeof cp.index === 'number' && cp.index > 0 ? Math.trunc(cp.index) : idx + 1,
      ),
    [checkpoints],
  );

  const currentRangeLabel = useMemo(
    () => formatSummaryIndexRanges(bundle.injectedIndices),
    [bundle.injectedIndices],
  );

  useEffect(() => {
    if (!rangeEditing) {
      setRangeDraft(currentRangeLabel);
    }
  }, [currentRangeLabel, rangeEditing]);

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

  const sectionStats = useMemo(() => {
    const map = new Map<string, { heading: string; normalized: string; tokens: number; count: number }>();
    for (const standard of COMPACTION_STANDARD_SECTIONS) {
      const norm = normalizeCompactionSectionHeading(standard);
      map.set(norm, { heading: standard, normalized: norm, tokens: 0, count: 0 });
    }
    for (const cp of checkpoints) {
      const parsed = parseCompactionSummarySections(cp.summary);
      for (const sec of parsed.sections) {
        const existing = map.get(sec.normalizedHeading);
        if (existing) {
          existing.tokens += sec.tokens;
          existing.count += 1;
        } else {
          map.set(sec.normalizedHeading, {
            heading: sec.heading,
            normalized: sec.normalizedHeading,
            tokens: sec.tokens,
            count: 1,
          });
        }
      }
    }
    return [...map.values()].filter((entry) => entry.count > 0);
  }, [checkpoints]);

  const globalExcludedSet = useMemo(
    () => new Set((compaction?.excludedSections ?? []).map((s) => normalizeCompactionSectionHeading(s))),
    [compaction?.excludedSections],
  );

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

  const applySelectionPredicate = (predicate: (cp: CompactionCheckpoint, num: number, arrayIdx: number) => boolean) => {
    const next = checkpoints.map((cp, idx) => {
      const num = typeof cp.index === 'number' && cp.index > 0 ? Math.trunc(cp.index) : idx + 1;
      return {
        ...cp,
        injected: predicate(cp, num, idx),
      };
    });
    commitCompactionUpdate(next);
  };

  const applyRangeDraft = () => {
    const trimmed = rangeDraft.trim();
    setRangeEditing(false);
    if (!trimmed) {
      applySelectionPredicate(() => false);
      return;
    }
    const selected = parseSummaryRangeExpression(trimmed, availableIndices);
    applySelectionPredicate((_cp, num) => selected.has(num));
  };

  const toggleGlobalSection = (heading: string) => {
    const norm = normalizeCompactionSectionHeading(heading);
    const current = compaction?.excludedSections ?? [];
    const exists = current.some((item) => normalizeCompactionSectionHeading(item) === norm);
    const nextExcluded = exists
      ? current.filter((item) => normalizeCompactionSectionHeading(item) !== norm)
      : [...current, heading];
    commitCompactionUpdate(checkpoints, nextExcluded);
  };

  const applySectionPreset = (mode: 'all' | 'no-files-errors' | 'core-only') => {
    if (mode === 'all') {
      commitCompactionUpdate(checkpoints, []);
      return;
    }
    if (mode === 'no-files-errors') {
      commitCompactionUpdate(checkpoints, ['Files and Code', 'Errors and Fixes']);
      return;
    }
    const coreSet = new Set([
      'primary request and intent',
      'pending jobs',
      'goals & todos',
      'next step',
      'critical context',
    ]);
    const excluded = sectionStats
      .filter((sec) => !coreSet.has(sec.normalized))
      .map((sec) => sec.heading);
    commitCompactionUpdate(checkpoints, excluded);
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
      const res = await importCompactionApi(sessionId, parsed, importMode);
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

  const normalizedQuery = searchQuery.trim().toLowerCase();
  const filteredCheckpoints = checkpoints.filter((cp, idx) => {
    const injected = isCompactionCheckpointInjected(cp);
    if (tab === 'injected' && !injected) return false;
    if (tab === 'excluded' && injected) return false;
    if (!normalizedQuery) return true;
    const num = typeof cp.index === 'number' && cp.index > 0 ? Math.trunc(cp.index) : idx + 1;
    const labelMatch = `checkpoint ${num}.0 summary ${num}`.includes(normalizedQuery);
    return labelMatch || cp.summary.toLowerCase().includes(normalizedQuery);
  });

  const matchingIndices = normalizedQuery
    ? checkpoints
        .map((cp, idx) => ({
          cp,
          num: typeof cp.index === 'number' && cp.index > 0 ? Math.trunc(cp.index) : idx + 1,
        }))
        .filter(
          ({ cp, num }) =>
            `checkpoint ${num}.0 summary ${num}`.includes(normalizedQuery) ||
            cp.summary.toLowerCase().includes(normalizedQuery),
        )
        .map(({ num }) => num)
    : [];

  const effectiveContextLimit = useMemo(() => {
    const modelLimit = capability?.context ?? null;
    const userLimit = conversation?.settings.maxContextTokens ?? null;
    if (modelLimit && userLimit && userLimit < modelLimit) return userLimit;
    return modelLimit ?? userLimit ?? null;
  }, [capability?.context, conversation?.settings.maxContextTokens]);

  const contextSharePct =
    effectiveContextLimit && effectiveContextLimit > 0
      ? Math.min(100, Math.round((bundle.totalSummaryTokens / effectiveContextLimit) * 1000) / 10)
      : null;

  const activeTokenRatio =
    bundle.totalStoredSummaryTokens > 0
      ? Math.min(100, Math.round((bundle.totalSummaryTokens / bundle.totalStoredSummaryTokens) * 100))
      : 0;

  return (
    <aside
      ref={rootRef}
      aria-label="Compaction Summaries"
      style={{
        position: 'fixed',
        right: 12,
        top: 12,
        zIndex: 42,
        display: 'flex',
        height: 'calc(100vh - 1.5rem)',
        width: 480,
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
      <header
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 10,
          padding: '14px 16px 10px',
          borderBottom: '1px solid var(--line)',
        }}
      >
        <Archive
          className="ic"
          style={{ width: 20, height: 20, flexShrink: 0, color: 'rgb(var(--c-accent))' }}
          aria-hidden="true"
        />
        <div style={{ minWidth: 0, flex: 1 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <h2
              style={{
                margin: 0,
                fontSize: 15,
                fontWeight: 600,
                lineHeight: 1.2,
                color: 'rgb(var(--c-ink))',
              }}
            >
              Compaction Summaries
            </h2>
            {checkpoints.length > 0 ? (
              <span
                style={{
                  borderRadius: 999,
                  padding: '2px 7px',
                  fontSize: 10.5,
                  fontWeight: 600,
                  fontFamily: 'var(--f-mono)',
                  background: 'var(--c-accent-soft)',
                  color: 'rgb(var(--c-accent))',
                }}
              >
                CP {bundle.activeCheckpointLabel}
              </span>
            ) : null}
          </div>
          <div style={{ fontSize: 11.5, color: 'var(--muted)', marginTop: 2 }}>
            {!sessionId
              ? 'Buka percakapan terlebih dahulu'
              : checkpoints.length > 0
                ? `${bundle.checkpointCount} dari ${bundle.totalCheckpointCount} summary diinjeksikan ke konteks`
                : 'Belum ada checkpoint summary di sesi ini'}
          </div>
        </div>

        {sessionId && onCompactNow ? (
          <button
            type="button"
            className={cx('ib sm', compactFocusOpen && 'on')}
            title=" Buat checkpoint summary baru (/compact)"
            aria-label="Compact conversation now"
            disabled={compacting}
            onClick={() => setCompactFocusOpen((v) => !v)}
          >
            <Zap className="ic" aria-hidden="true" />
          </button>
        ) : null}

        {sessionId ? (
          <>
            <button
              type="button"
              className="ib sm"
              title={`Import compaction.json (${importMode})`}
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

      {compactFocusOpen && onCompactNow ? (
        <div
          style={{
            padding: '10px 16px',
            borderBottom: '1px solid var(--line)',
            background: 'rgb(var(--c-elev) / 0.5)',
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <span style={{ fontSize: 12, fontWeight: 500, color: 'rgb(var(--c-ink))' }}>
              Buat Checkpoint Summary Baru
            </span>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11, color: 'var(--faint)' }}>
              <span>Mode Import:</span>
              <button
                type="button"
                className={cx('todop-chip', importMode === 'replace' && 'on')}
                onClick={() => setImportMode('replace')}
              >
                Replace
              </button>
              <button
                type="button"
                className={cx('todop-chip', importMode === 'merge' && 'on')}
                onClick={() => setImportMode('merge')}
              >
                Merge
              </button>
            </div>
          </div>
          <div style={{ display: 'flex', gap: 6 }}>
            <input
              type="text"
              value={compactFocusDraft}
              onChange={(event) => setCompactFocusDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  onCompactNow(compactFocusDraft.trim() || undefined);
                  setCompactFocusDraft('');
                  setCompactFocusOpen(false);
                }
              }}
              placeholder="Instruksi fokus opsional untuk summarizer…"
              className="field"
              style={{ flex: 1, fontSize: 12 }}
            />
            <button
              type="button"
              className="btn primary sm"
              disabled={compacting}
              onClick={() => {
                onCompactNow(compactFocusDraft.trim() || undefined);
                setCompactFocusDraft('');
                setCompactFocusOpen(false);
              }}
            >
              <Sparkles className="ic" aria-hidden="true" />
              Compact
            </button>
          </div>
        </div>
      ) : null}

      {checkpoints.length > 0 ? (
        <div
          style={{
            padding: '12px 16px 10px',
            borderBottom: '1px solid var(--line)',
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
          }}
        >
          {/* Token Telemetry Box */}
          <div
            style={{
              borderRadius: 'var(--r-md)',
              border: '1px solid var(--line)',
              background: 'rgb(var(--c-elev) / 0.45)',
              padding: '10px 12px',
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 8 }}>
              <div style={{ display: 'flex', alignItems: 'baseline', gap: 6, flexWrap: 'wrap' }}>
                <span style={{ fontSize: 12, fontWeight: 600, color: 'rgb(var(--c-ink))' }}>
                  Injeksi Aktif:
                </span>
                <span
                  style={{
                    fontFamily: 'var(--f-mono)',
                    fontSize: 13,
                    fontWeight: 700,
                    color: bundle.checkpointCount > 0 ? 'rgb(var(--c-accent))' : 'var(--muted)',
                  }}
                >
                  ~{bundle.totalSummaryTokens.toLocaleString('id-ID')} tok
                </span>
                {contextSharePct !== null ? (
                  <span style={{ fontSize: 11, color: 'var(--faint)' }}>
                    ({contextSharePct}% dari limit {formatShortTokens(effectiveContextLimit!)})
                  </span>
                ) : null}
              </div>
              <div style={{ fontSize: 11.5, fontFamily: 'var(--f-mono)', color: 'rgb(var(--c-ok))' }}>
                {bundle.savedSummaryTokens > 0
                  ? `Hemat ~${bundle.savedSummaryTokens.toLocaleString('id-ID')} tok`
                  : `Total ~${bundle.totalStoredSummaryTokens.toLocaleString('id-ID')} tok`}
              </div>
            </div>

            <div
              className="todop-bar"
              role="progressbar"
              aria-valuenow={activeTokenRatio}
              aria-valuemin={0}
              aria-valuemax={100}
              style={{ height: 6 }}
            >
              <div style={{ width: `${activeTokenRatio}%` }} />
            </div>

            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
                fontSize: 11,
                color: 'var(--muted)',
              }}
            >
              <span>
                Summary aktif:{' '}
                <b style={{ fontFamily: 'var(--f-mono)', color: 'rgb(var(--c-ink))' }}>
                  {currentRangeLabel || 'Tidak ada (0 diinjeksikan)'}
                </b>
              </span>
              <span>
                {bundle.coveredTurnIds.length} turn tetap terkompaksi
              </span>
            </div>
          </div>

          {/* Quick Selection Presets */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <span style={{ fontSize: 11, fontWeight: 600, textTransform: 'uppercase', letterSpacing: '.05em', color: 'var(--faint)' }}>
                Preset Pilihan Cepat
              </span>
              <button
                type="button"
                className={cx('todop-chip', (sectionFilterOpen || globalExcludedSet.size > 0) && 'on')}
                onClick={() => setSectionFilterOpen((v) => !v)}
                style={{ fontSize: 11 }}
              >
                <SlidersHorizontal className="ic" style={{ width: 11, height: 11 }} aria-hidden="true" />
                Filter Bagian
                {globalExcludedSet.size > 0 ? ` (${sectionStats.length - globalExcludedSet.size}/${sectionStats.length})` : ''}
              </button>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
              <button
                type="button"
                className={cx('todop-chip', bundle.checkpointCount === bundle.totalCheckpointCount && 'on')}
                onClick={() => applySelectionPredicate(() => true)}
              >
                Semua ({checkpoints.length})
              </button>
              <button
                type="button"
                className={cx('todop-chip', bundle.checkpointCount === 0 && 'on')}
                onClick={() => applySelectionPredicate(() => false)}
              >
                Matikan Semua (0)
              </button>
              {checkpoints.length > 3 ? (
                <button
                  type="button"
                  className="todop-chip"
                  title="Injeksi Summary 1 (pondasi awal) + 3 summary terbaru"
                  onClick={() =>
                    applySelectionPredicate((_cp, num, idx) => idx === 0 || num === 1 || idx >= checkpoints.length - 3)
                  }
                >
                  #1 + 3 Terakhir
                </button>
              ) : null}
              {checkpoints.length > 5 ? (
                <button
                  type="button"
                  className="todop-chip"
                  title="Injeksi Summary 1 (pondasi awal) + 5 summary terbaru"
                  onClick={() =>
                    applySelectionPredicate((_cp, num, idx) => idx === 0 || num === 1 || idx >= checkpoints.length - 5)
                  }
                >
                  #1 + 5 Terakhir
                </button>
              ) : null}
              {checkpoints.length > 8 ? (
                <button
                  type="button"
                  className="todop-chip"
                  title="Injeksi Summary 1 (pondasi awal) + 8 summary terbaru"
                  onClick={() =>
                    applySelectionPredicate((_cp, num, idx) => idx === 0 || num === 1 || idx >= checkpoints.length - 8)
                  }
                >
                  #1 + 8 Terakhir
                </button>
              ) : null}
              {checkpoints.length > 3 ? (
                <button
                  type="button"
                  className="todop-chip"
                  onClick={() => applySelectionPredicate((_cp, _num, idx) => idx >= checkpoints.length - 3)}
                >
                  3 Terakhir
                </button>
              ) : null}
              {checkpoints.length > 5 ? (
                <button
                  type="button"
                  className="todop-chip"
                  onClick={() => applySelectionPredicate((_cp, _num, idx) => idx >= checkpoints.length - 5)}
                >
                  5 Terakhir
                </button>
              ) : null}
              <button
                type="button"
                className="todop-chip"
                title="Balikkan pilihan summary aktif/nonaktif"
                onClick={() => applySelectionPredicate((cp) => !isCompactionCheckpointInjected(cp))}
              >
                <RotateCcw className="ic" style={{ width: 11, height: 11 }} aria-hidden="true" />
                Invert
              </button>
            </div>

            {/* Range Expression Input */}
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 2 }}>
              <span style={{ fontSize: 11.5, color: 'var(--muted)', whiteSpace: 'nowrap' }}>Rentang:</span>
              <input
                type="text"
                value={rangeDraft}
                onFocus={() => setRangeEditing(true)}
                onChange={(event) => {
                  setRangeEditing(true);
                  setRangeDraft(event.target.value);
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    applyRangeDraft();
                  }
                  if (event.key === 'Escape') {
                    setRangeEditing(false);
                    setRangeDraft(currentRangeLabel);
                  }
                }}
                placeholder="Contoh: 1, 51-57"
                aria-label="Rentang nomor summary yang diinjeksikan"
                className="field"
                style={{ flex: 1, fontFamily: 'var(--f-mono)', fontSize: 12, padding: '5px 8px' }}
              />
              <button
                type="button"
                className="btn ghost sm"
                onClick={applyRangeDraft}
                style={{ fontSize: 11.5 }}
              >
                Terapkan
              </button>
            </div>
          </div>

          {/* Global Section Filter Drawer */}
          {sectionFilterOpen ? (
            <div
              style={{
                borderRadius: 'var(--r-md)',
                border: '1px solid var(--line)',
                background: 'rgb(var(--c-field))',
                padding: '10px 12px',
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, flexWrap: 'wrap' }}>
                <span style={{ fontSize: 11.5, fontWeight: 600, color: 'rgb(var(--c-ink))' }}>
                  Filter Bagian Markdown Summary
                </span>
                <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className={cx('todop-chip', globalExcludedSet.size === 0 && 'on')}
                    onClick={() => applySectionPreset('all')}
                  >
                    Semua Bagian
                  </button>
                  <button
                    type="button"
                    className="todop-chip"
                    title="Sembunyikan Files and Code serta Errors and Fixes dari injeksi untuk menghemat ribuan token"
                    onClick={() => applySectionPreset('no-files-errors')}
                  >
                    Tanpa Files & Errors
                  </button>
                  <button
                    type="button"
                    className="todop-chip"
                    title="Hanya injeksikan Primary Request, Pending Jobs, Goals & Todos, Next Step, dan Critical Context"
                    onClick={() => applySectionPreset('core-only')}
                  >
                    Inti Saja
                  </button>
                </div>
              </div>
              <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
                {sectionStats.map((sec) => {
                  const included = !globalExcludedSet.has(sec.normalized);
                  return (
                    <button
                      key={sec.normalized}
                      type="button"
                      className={cx('todop-chip', included && 'on')}
                      aria-pressed={included}
                      onClick={() => toggleGlobalSection(sec.heading)}
                      style={{ fontSize: 11, opacity: included ? 1 : 0.6 }}
                    >
                      {included ? (
                        <Check className="ic" style={{ width: 11, height: 11, color: 'rgb(var(--c-accent))' }} aria-hidden="true" />
                      ) : (
                        <EyeOff className="ic" style={{ width: 11, height: 11 }} aria-hidden="true" />
                      )}
                      <span>{sec.heading}</span>
                      <span style={{ fontFamily: 'var(--f-mono)', fontSize: 10, opacity: 0.7 }}>
                        ~{formatShortTokens(sec.tokens)}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null}

          {/* Search & View Tabs */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <div style={{ position: 'relative', flex: 1 }}>
                <Search
                  className="ic"
                  style={{
                    position: 'absolute',
                    left: 9,
                    top: '50%',
                    transform: 'translateY(-50%)',
                    width: 13,
                    height: 13,
                    color: 'var(--faint)',
                    pointerEvents: 'none',
                  }}
                  aria-hidden="true"
                />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(event) => setSearchQuery(event.target.value)}
                  placeholder="Cari isi summary, nama crate, file, error…"
                  aria-label="Cari summary"
                  className="field"
                  style={{ width: '100%', paddingLeft: 28, fontSize: 12 }}
                />
                {searchQuery ? (
                  <button
                    type="button"
                    onClick={() => setSearchQuery('')}
                    aria-label="Bersihkan pencarian"
                    style={{
                      position: 'absolute',
                      right: 6,
                      top: '50%',
                      transform: 'translateY(-50%)',
                      background: 'none',
                      border: 0,
                      color: 'var(--faint)',
                      cursor: 'pointer',
                      padding: 2,
                    }}
                  >
                    <X className="ic" style={{ width: 12, height: 12 }} aria-hidden="true" />
                  </button>
                ) : null}
              </div>
              {normalizedQuery && matchingIndices.length > 0 ? (
                <button
                  type="button"
                  className="btn ghost sm"
                  title="Injeksi hanya summary yang cocok dengan pencarian ini"
                  onClick={() => {
                    const set = new Set(matchingIndices);
                    applySelectionPredicate((_cp, num) => set.has(num));
                  }}
                  style={{ fontSize: 11, whiteSpace: 'nowrap' }}
                >
                  <Filter className="ic" style={{ width: 12, height: 12 }} aria-hidden="true" />
                  Hanya Cocok ({matchingIndices.length})
                </button>
              ) : null}
            </div>

            <div className="todop-seg" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'all'}
                className={tab === 'all' ? 'on' : undefined}
                onClick={() => setTab('all')}
              >
                Semua <span style={{ opacity: 0.6 }}>{checkpoints.length}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'injected'}
                className={tab === 'injected' ? 'on' : undefined}
                onClick={() => setTab('injected')}
              >
                Diinjeksi <span style={{ opacity: 0.6 }}>{bundle.checkpointCount}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'excluded'}
                className={tab === 'excluded' ? 'on' : undefined}
                onClick={() => setTab('excluded')}
              >
                Disimpan <span style={{ opacity: 0.6 }}>{bundle.excludedCheckpointCount}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'preview'}
                className={tab === 'preview' ? 'on' : undefined}
                onClick={() => setTab('preview')}
              >
                Preview Injeksi
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {/* Main Scrollable Content */}
      <div style={{ minHeight: 0, flex: 1, overflowY: 'auto', padding: '10px 16px 16px' }}>
        {!sessionId ? (
          <p className="todop-empty" style={{ padding: '32px 8px', fontSize: 12.5 }}>
            Compaction summary terikat pada percakapan — buka atau mulai sesi chat terlebih dahulu.
          </p>
        ) : checkpoints.length === 0 ? (
          <div className="todop-empty" style={{ padding: '36px 12px' }}>
            <Archive className="ic" style={{ width: 26, height: 26, color: 'var(--faint)' }} aria-hidden="true" />
            <div style={{ fontWeight: 500, color: 'rgb(var(--c-ink))', marginTop: 8 }}>
              Belum ada Compaction Summary
            </div>
            <div style={{ fontSize: 12, marginTop: 4, maxWidth: 320, lineHeight: 1.45 }}>
              Sesi ini masih berada di Checkpoint 1.0. Saat konteks dipadatkan secara otomatis atau lewat perintah{' '}
              <code style={{ fontFamily: 'var(--f-mono)' }}>/compact</code>, setiap summary akan muncul di sini dan dapat diatur injeksinya.
            </div>
            <div style={{ display: 'flex', gap: 8, marginTop: 14, justifyContent: 'center' }}>
              {onCompactNow ? (
                <button
                  type="button"
                  className="btn primary sm"
                  disabled={compacting || (conversation?.turns.length ?? 0) === 0}
                  onClick={() => onCompactNow()}
                >
                  <Sparkles className="ic" aria-hidden="true" />
                  Compact Sekarang
                </button>
              ) : null}
              <button
                type="button"
                className="btn ghost sm"
                onClick={() => importInputRef.current?.click()}
              >
                <Upload className="ic" aria-hidden="true" />
                Import compaction.json
              </button>
            </div>
          </div>
        ) : tab === 'preview' ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
                padding: '6px 10px',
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
