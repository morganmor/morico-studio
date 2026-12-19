import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronLeft, ChevronRight, Copy, FileText, Loader2, Search, ShieldAlert, X } from './icons';

import {
  evaluateTodoContracts,
  formatContractSpecSummary,
  normalizeFilePathForMatch,
  type TodoContract,
} from '../../shared/todoContract';
import type { GateAutoDecisionMode, TodoContractSubmittedFile, TodoScopeAddFile } from '../types';
import { useStore } from '../store/useStore';
import { fetchPendingOperatorGates } from '../lib/api';
import {
  EMPTY_CONTRACT_DRAFT,
  TodoContractListEditor,
  contractsToDrafts,
  parseContractDrafts,
  renderPathWithBreaks,
  type TodoContractDraft,
} from './TodoContractFields';
import { VirtualWindowList, type VirtualScrollTarget } from './VirtualWindowList';
import { Modal, cx } from './ui';
import { Markdown } from './Markdown';

const SCOPE_ROW_HEIGHT = 26;
const SCOPE_ROW_GAP = 4;
const SCOPE_MAX_HEIGHT = 170;
const SCOPE_REQUESTED_ROW_HEIGHT = 28;
const SCOPE_REQUESTED_ROW_GAP = 5;
const SCOPE_REQUESTED_MAX_HEIGHT = 150;
const SCOPE_WINDOW_THRESHOLD = 12;
const SCOPE_SEARCH_THRESHOLD = 16;

const GateAutoCountdownStatus = memo(function GateAutoCountdownStatus({
  gateId,
  pendingCount,
  effectiveAutoMode,
  autoDeadlineAt,
  willAutoDeclineDanger,
  willAutoDeclineChecks,
  onExpiredResync,
}: {
  gateId: string;
  pendingCount: number;
  effectiveAutoMode: GateAutoDecisionMode;
  autoDeadlineAt: number | null;
  willAutoDeclineDanger: boolean;
  willAutoDeclineChecks: boolean;
  onExpiredResync: () => void;
}) {
  const [remainingAutoSec, setRemainingAutoSec] = useState<number | null>(() =>
    autoDeadlineAt !== null ? Math.max(0, Math.ceil((autoDeadlineAt - Date.now()) / 1000)) : null,
  );
  const resyncedExpiredGateRef = useRef<string | null>(null);

  useEffect(() => {
    resyncedExpiredGateRef.current = null;
    setRemainingAutoSec(
      autoDeadlineAt !== null ? Math.max(0, Math.ceil((autoDeadlineAt - Date.now()) / 1000)) : null,
    );
  }, [gateId, autoDeadlineAt]);

  // Display-only countdown synced with the server's authoritative 60s timer.
  // Isolated here so 250ms ticks never re-render heavy gate bodies.
  useEffect(() => {
    if (!gateId || effectiveAutoMode === 'off' || autoDeadlineAt === null) return;
    const tick = () => {
      const now = Date.now();
      const nextSec = Math.max(0, Math.ceil((autoDeadlineAt - now) / 1000));
      setRemainingAutoSec((prev) => (prev === nextSec ? prev : nextSec));
      if (now >= autoDeadlineAt + 1_500 && resyncedExpiredGateRef.current !== gateId) {
        resyncedExpiredGateRef.current = gateId;
        onExpiredResync();
      }
    };
    tick();
    const timer = window.setInterval(tick, 250);
    return () => window.clearInterval(timer);
  }, [gateId, effectiveAutoMode, autoDeadlineAt, onExpiredResync]);

  return (
    <span
      style={{
        marginRight: 'auto',
        fontSize: 11,
        color: willAutoDeclineDanger
          ? 'rgb(var(--c-danger))'
          : effectiveAutoMode === 'reject' || willAutoDeclineChecks
            ? 'rgb(var(--c-warn))'
            : effectiveAutoMode === 'accept'
              ? 'rgb(var(--c-ok))'
              : 'var(--faint)',
      }}
    >
      {pendingCount > 1 ? `${pendingCount} gate(s) pending · ` : ''}
      {willAutoDeclineDanger
        ? `Auto-Decline in ${remainingAutoSec ?? 60}s (dangerous command blocked despite Auto-Accept).`
        : willAutoDeclineChecks
          ? `Auto-Decline in ${remainingAutoSec ?? 60}s (delivery checks not met).`
          : effectiveAutoMode === 'accept'
            ? `Auto-Accept in ${remainingAutoSec ?? 60}s if no response.`
            : effectiveAutoMode === 'reject'
              ? `Auto-Decline in ${remainingAutoSec ?? 60}s if no response.`
              : 'The agent is paused until you decide — there is no timeout.'}
    </span>
  );
});

const TodoScopeRequestedList = memo(function TodoScopeRequestedList({
  requestedFiles,
}: {
  requestedFiles: readonly TodoScopeAddFile[];
}) {
  const [query, setQuery] = useState('');
  const [scrollTarget, setScrollTarget] = useState<VirtualScrollTarget | null>(null);
  const trimmed = query.trim().toLowerCase();
  const mountedRef = useRef(false);

  const filtered = useMemo(() => {
    if (!trimmed) return requestedFiles;
    return requestedFiles.filter((entry) => entry.file.toLowerCase().includes(trimmed));
  }, [requestedFiles, trimmed]);

  useEffect(() => {
    if (!mountedRef.current) {
      mountedRef.current = true;
      return;
    }
    setScrollTarget((prev) => ({ index: 0, token: (prev?.token ?? 0) + 1 }));
  }, [trimmed]);

  const getKey = useCallback((entry: TodoScopeAddFile, idx: number) => `${idx}:${entry.file}`, []);

  const renderRequestedRow = useCallback(
    (requested: TodoScopeAddFile) => (
      <div className="gate-scope-req-row" title={requested.file}>
        <code className="gate-scope-vrow-text">{requested.file}</code>
        <span className={cx('gate-scope-status-pill', requested.fileExists ? 'ok' : 'warn')}>
          {requested.fileExists ? 'On disk' : 'Not created yet'}
        </span>
      </div>
    ),
    [],
  );

  if (requestedFiles.length === 1) {
    const requested = requestedFiles[0];
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 }}>
        <span style={{ fontSize: 11, fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.04em', color: 'var(--faint)' }}>
          Requested scope file
        </span>
        <span style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <code style={{ fontFamily: 'var(--f-mono)', fontSize: 12.5, fontWeight: 600, color: 'rgb(var(--c-ink))', overflowWrap: 'break-word', wordBreak: 'normal' }}>
            {renderPathWithBreaks(requested.file)}
          </code>
          <span className={cx('gate-scope-status-pill', requested.fileExists ? 'ok' : 'warn')}>
            {requested.fileExists ? 'On disk' : 'Not created yet'}
          </span>
        </span>
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 5, minWidth: 0 }}>
      <div className="todop-scope-head">
        <span style={{ fontSize: 11, fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.04em', color: 'var(--faint)', whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>
          Requested scope files ({trimmed ? `${filtered.length}/${requestedFiles.length}` : requestedFiles.length})
        </span>
        {requestedFiles.length >= SCOPE_SEARCH_THRESHOLD ? (
          <div className="todop-vsearch">
            <Search className="ic" style={{ width: 11, height: 11, color: 'var(--faint)', flexShrink: 0 }} aria-hidden="true" />
            <input
              type="text"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Filter requested files…"
              aria-label="Filter requested scope files"
            />
            {query ? (
              <button
                type="button"
                className="todop-vsearch-clear"
                aria-label="Clear requested files filter"
                onClick={() => setQuery('')}
              >
                <X className="ic" style={{ width: 10, height: 10 }} aria-hidden="true" />
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
      <div className="gate-scope-box">
        {filtered.length === 0 ? (
          <span style={{ fontSize: 11, color: 'var(--faint)', padding: '4px 2px' }}>
            No requested files match &ldquo;{query.trim()}&rdquo;.
          </span>
        ) : (
          <VirtualWindowList
            items={filtered}
            itemHeight={SCOPE_REQUESTED_ROW_HEIGHT}
            gap={SCOPE_REQUESTED_ROW_GAP}
            maxHeight={SCOPE_REQUESTED_MAX_HEIGHT}
            overscan={5}
            windowThreshold={SCOPE_WINDOW_THRESHOLD}
            className="gate-scope-vlist panel-scroll"
            ariaLabel="Requested scope files"
            getKey={getKey}
            renderItem={renderRequestedRow}
            scrollToIndex={scrollTarget}
          />
        )}
      </div>
    </div>
  );
});

const TodoScopeApprovedList = memo(function TodoScopeApprovedList({
  scopeFiles,
}: {
  scopeFiles: readonly string[];
}) {
  const [query, setQuery] = useState('');
  const [scrollTarget, setScrollTarget] = useState<VirtualScrollTarget | null>(null);
  const trimmed = query.trim().toLowerCase();
  const mountedRef = useRef(false);

  const filtered = useMemo(() => {
    if (!trimmed) return scopeFiles;
    return scopeFiles.filter((file) => file.toLowerCase().includes(trimmed));
  }, [scopeFiles, trimmed]);

  useEffect(() => {
    if (!mountedRef.current) {
      mountedRef.current = true;
      return;
    }
    setScrollTarget((prev) => ({ index: 0, token: (prev?.token ?? 0) + 1 }));
  }, [trimmed]);

  const getKey = useCallback((scopeFile: string, idx: number) => `${idx}:${scopeFile}`, []);

  const renderScopeRow = useCallback(
    (scopeFile: string) => (
      <div className="gate-scope-vrow" title={scopeFile}>
        <code className="gate-scope-vrow-text">{scopeFile}</code>
      </div>
    ),
    [],
  );

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 5, minWidth: 0 }}>
      <div className="todop-scope-head">
        <span style={{ fontSize: 12, color: 'var(--muted)', whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>
          Approved scope ({trimmed ? `${filtered.length}/${scopeFiles.length}` : scopeFiles.length} file{scopeFiles.length === 1 ? '' : 's'}):
        </span>
        {scopeFiles.length >= SCOPE_SEARCH_THRESHOLD ? (
          <div className="todop-vsearch">
            <Search className="ic" style={{ width: 11, height: 11, color: 'var(--faint)', flexShrink: 0 }} aria-hidden="true" />
            <input
              type="text"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Filter scope files…"
              aria-label="Filter approved scope files"
            />
            {query ? (
              <button
                type="button"
                className="todop-vsearch-clear"
                aria-label="Clear approved scope filter"
                onClick={() => setQuery('')}
              >
                <X className="ic" style={{ width: 10, height: 10 }} aria-hidden="true" />
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
      <div className="gate-scope-box">
        {filtered.length === 0 ? (
          <span style={{ fontSize: 11, color: 'var(--faint)', padding: '4px 2px' }}>
            No approved scope files match &ldquo;{query.trim()}&rdquo;.
          </span>
        ) : (
          <VirtualWindowList
            items={filtered}
            itemHeight={SCOPE_ROW_HEIGHT}
            gap={SCOPE_ROW_GAP}
            maxHeight={SCOPE_MAX_HEIGHT}
            overscan={5}
            windowThreshold={SCOPE_WINDOW_THRESHOLD}
            className="gate-scope-vlist panel-scroll"
            ariaLabel="Approved scope files"
            getKey={getKey}
            renderItem={renderScopeRow}
            scrollToIndex={scrollTarget}
          />
        )}
      </div>
    </div>
  );
});

function formatByteSize(bytes: number): string {
  if (bytes >= 1_000_000) return `${(bytes / 1_000_000).toFixed(1)} MB`;
  if (bytes >= 1_000) return `${(bytes / 1_000).toFixed(1)} KB`;
  return `${bytes} B`;
}

export function AgentOperatorGateDialog() {
  const gates = useStore((state) => state.pendingOperatorGates);
  const setPendingOperatorGates = useStore((state) => state.setPendingOperatorGates);
  const resolveOperatorGate = useStore((state) => state.resolveOperatorGate);
  const showNotice = useStore((state) => state.showNotice);

  const [reason, setReason] = useState('');
  const [deciding, setDeciding] = useState(false);
  const [contractDrafts, setContractDrafts] = useState<TodoContractDraft[]>([{ ...EMPTY_CONTRACT_DRAFT }]);
  const [selectedPreviewIndex, setSelectedPreviewIndex] = useState(0);
  const [contractFormError, setContractFormError] = useState<string | null>(null);
  const [codeWrap, setCodeWrap] = useState(true);
  const [copiedCode, setCopiedCode] = useState(false);
  const [deliveryQuery, setDeliveryQuery] = useState('');
  const [deliveryOnlyFailed, setDeliveryOnlyFailed] = useState(false);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    let cancelled = false;
    const sync = async () => {
      const startedAt = Date.now();
      try {
        const fetched = await fetchPendingOperatorGates();
        if (cancelled) return;
        const state = useStore.getState();
        const arrivedDuring = state.pendingOperatorGates.filter((entry) => entry.createdAt >= startedAt - 1_500);
        const merged = [
          ...fetched,
          ...arrivedDuring.filter((entry) => !fetched.some((fetchedEntry) => fetchedEntry.id === entry.id)),
        ];
        setPendingOperatorGates(merged);
      } catch (cause) {
        if (!cancelled) {
          showNotice('gate.loadFailed', undefined, cause instanceof Error ? { detail: cause.message } : undefined);
        }
      }
    };
    void sync();
    const onVisibility = () => {
      if (document.visibilityState === 'visible') void sync();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [setPendingOperatorGates, showNotice]);

  const gate = gates[0];
  const gateId = gate?.id;
  const todoContractPayload = gate?.kind === 'todo_contract_review' ? gate.todoContract : undefined;
  const todoDeliveryPayload = gate?.kind === 'todo_delivery_review' ? gate.todoDelivery : undefined;
  const todoScopePayload = gate?.kind === 'todo_scope_add_review' ? gate.todoScopeAdd : undefined;
  const forceShellPayload = gate?.kind === 'force_shell_review' ? gate.forceShell : undefined;
  const effectiveAutoMode = gate?.autoDecision ?? 'off';
  const autoDeadlineAt =
    effectiveAutoMode !== 'off' && typeof gate?.autoDecisionAt === 'number' ? gate.autoDecisionAt : null;

  const resyncExpiredGates = useCallback(() => {
    void fetchPendingOperatorGates()
      .then((fetched) => {
        setPendingOperatorGates(fetched);
      })
      .catch(() => undefined);
  }, [setPendingOperatorGates]);

  useEffect(() => {
    setReason('');
    setContractFormError(null);
    setCopiedCode(false);
    setSelectedPreviewIndex(0);
    setDeliveryQuery('');
    setDeliveryOnlyFailed(false);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    if (todoContractPayload) {
      setContractDrafts(contractsToDrafts(todoContractPayload.contracts, todoContractPayload.contract));
    }
  }, [gateId, todoContractPayload]);

  useEffect(() => () => {
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  }, []);

  const submittedFilesList: TodoContractSubmittedFile[] = useMemo(() => {
    if (todoDeliveryPayload) {
      return todoDeliveryPayload.submittedFiles ?? [];
    }
    if (!todoContractPayload) return [];
    if (Array.isArray(todoContractPayload.submittedFiles) && todoContractPayload.submittedFiles.length > 0) {
      return todoContractPayload.submittedFiles;
    }
    return [
      {
        submittedFile: todoContractPayload.submittedFile,
        submittedBasename: todoContractPayload.submittedBasename,
        actualLines: todoContractPayload.actualLines,
        lineStats: todoContractPayload.lineStats,
        fileBytes: todoContractPayload.fileBytes,
        filePreview: todoContractPayload.filePreview,
      },
    ];
  }, [todoContractPayload, todoDeliveryPayload]);

  const activeSubmittedFile = submittedFilesList[selectedPreviewIndex] ?? submittedFilesList[0];

  const parsedContracts = useMemo(() => {
    if (!todoContractPayload) return null;
    return parseContractDrafts(contractDrafts);
  }, [todoContractPayload, contractDrafts]);

  const combinedContractSubmitted = useMemo(() => {
    if (!todoContractPayload) return [];
    const byNorm = new Map<string, { file: string; actualLines: number }>();
    for (const prev of todoContractPayload.previouslyDelivered ?? []) {
      const key = normalizeFilePathForMatch(prev.file);
      if (key) byNorm.set(key, prev);
    }
    for (const file of submittedFilesList) {
      const key = normalizeFilePathForMatch(file.submittedFile);
      if (key) byNorm.set(key, { file: file.submittedFile, actualLines: file.actualLines });
    }
    return [...byNorm.values()];
  }, [todoContractPayload, submittedFilesList]);

  const liveMultiChecks = useMemo(() => {
    if (!todoContractPayload || !parsedContracts?.ok) return null;
    return evaluateTodoContracts(parsedContracts.contracts, combinedContractSubmitted);
  }, [todoContractPayload, parsedContracts, combinedContractSubmitted]);

  const filteredDeliveryItems = useMemo(() => {
    if (!todoDeliveryPayload) return [];
    const q = deliveryQuery.trim().toLowerCase();
    return todoDeliveryPayload.batchChecks.items
      .map((item, idx) => ({ item, idx }))
      .filter(({ item }) => {
        if (deliveryOnlyFailed && item.checks.allPassed) return false;
        if (!q) return true;
        return (
          item.file.toLowerCase().includes(q) ||
          (item.matchedRequirement?.expectedFile.toLowerCase().includes(q) ?? false)
        );
      });
  }, [todoDeliveryPayload, deliveryQuery, deliveryOnlyFailed]);

  const normalizedPreviewCode = useMemo(
    () => (activeSubmittedFile?.filePreview ?? '').replace(/\r\n/g, '\n'),
    [activeSubmittedFile?.filePreview],
  );

  const previewLines = useMemo(() => {
    if (!normalizedPreviewCode) return [];
    const withoutTrailing = normalizedPreviewCode.endsWith('\n')
      ? normalizedPreviewCode.slice(0, -1)
      : normalizedPreviewCode;
    return withoutTrailing ? withoutTrailing.split('\n') : [];
  }, [normalizedPreviewCode]);

  // Gates created by a server process from before pure-code counting carry no lineStats;
  // their actualLines is the RAW line count and is labelled as such in the UI.
  const lineStats = activeSubmittedFile?.lineStats;
  const rawTotalLines = lineStats ? lineStats.totalLines : (activeSubmittedFile?.actualLines ?? 0);

  const isPreviewTruncated = useMemo(() => {
    if (!activeSubmittedFile) return false;
    if (/^\s*(?:…|\.{3})\s*\(\d+\s+lines?\s+omitted\)/m.test(normalizedPreviewCode)) return true;
    if (/(?:…|\.{3})\(preview truncated\)/.test(normalizedPreviewCode)) return true;
    return rawTotalLines > 0 && previewLines.length < rawTotalLines;
  }, [activeSubmittedFile, normalizedPreviewCode, previewLines.length, rawTotalLines]);

  const copyFullCode = async () => {
    if (!normalizedPreviewCode) return;
    try {
      await navigator.clipboard.writeText(normalizedPreviewCode);
      setCopiedCode(true);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setCopiedCode(false);
      }, 1500);
    } catch {
    }
  };

  if (!gate) return null;

  const isApology = gate.kind === 'apology';
  const isSeize = gate.kind === 'seize_choice';
  const isTodoContract = gate.kind === 'todo_contract_review' && Boolean(todoContractPayload);
  const isTodoDelivery = gate.kind === 'todo_delivery_review' && Boolean(todoDeliveryPayload);
  const isTodoScope = gate.kind === 'todo_scope_add_review' && Boolean(todoScopePayload);
  const isForceShell = gate.kind === 'force_shell_review' && Boolean(forceShellPayload);
  const isDangerousForceShell = Boolean(isForceShell && forceShellPayload?.isDangerous);
  const isSplitReview = isTodoContract || isTodoDelivery;

  const title = isForceShell && forceShellPayload
    ? `Force Lock Shell Approval (${forceShellPayload.tool})`
    : isTodoScope
      ? 'Todo Scope File Request'
      : isTodoDelivery && todoDeliveryPayload
        ? `Todo Batch Delivery Review (${todoDeliveryPayload.submittedFiles.length} file${todoDeliveryPayload.submittedFiles.length === 1 ? '' : 's'})`
        : isTodoContract
          ? 'Contracted Todo Delivery Review'
          : isSeize
            ? `Continue streak intercepted (${gate.continueCount ?? 10}× YOLO)`
            : isApology
              ? "Review the model's apology"
              : 'Lockdown acknowledgement review';

  const description = isForceShell && forceShellPayload
    ? forceShellPayload.tool === 'shell_wait'
      ? `A Force Todo lock is active and the model wants to observe a background shell via agent__shell_wait${forceShellPayload.taskId ? ` (task "${forceShellPayload.taskId}")` : ''}. Accept lets it wait/observe once; Decline refuses the call.`
      : `A Force Todo lock is active and the model wants to run a shell command via agent__${forceShellPayload.tool}. Review the command below — Accept runs it once; Decline blocks execution.`
    : isTodoScope && todoScopePayload
    ? `The model requests adding ${
        todoScopePayload.requestedFiles.length === 1
          ? `"${todoScopePayload.requestedFiles[0].file}"`
          : `${todoScopePayload.requestedFiles.length} files`
      } to the force-lock scope of todo "${todoScopePayload.todoText}". Accept lets the agent write/edit those files while the lock is active; Decline keeps the write allowance unchanged.`
    : isTodoDelivery && todoDeliveryPayload
    ? `The model is delivering ${todoDeliveryPayload.submittedFiles.length === 1 ? '1 file' : `${todoDeliveryPayload.submittedFiles.length} files`} to todo "${todoDeliveryPayload.todoText}". Inspect the batch below — Accept records them as delivered progress; Decline sends the batch back for fixes.`
    : isTodoContract
    ? `The model submitted ${submittedFilesList.length === 1 ? 'a file' : `${submittedFilesList.length} files`} to complete "${todoContractPayload!.todoText}". Inspect ${submittedFilesList.length === 1 ? 'the file' : 'every file'} below, optionally edit the contract specifications inline, then Accept or Decline.`
    : isSeize
      ? `The model has pressed "continue" ${gate.continueCount ?? 10} times in a row to dodge its apology. "Get Lost" lets it keep going for another 10 — "SEIZE Choice!" revokes the continue option, leaving it only apologize.`
        : isApology
          ? 'The model apologized to end the freeze. Accept to lift it, or reject to force a new apology.'
          : `The model is acknowledging the enforcement you set (level ${gate.enforcementLevel ?? 4}). Decide whether the official notice is delivered.`;

  const canAcceptContract = isTodoContract
    ? Boolean(parsedContracts?.ok && liveMultiChecks?.allPassed)
    : isTodoDelivery
      ? Boolean(todoDeliveryPayload?.batchChecks.allPassed)
      : true;

  const decide = async (verdict: 'accept' | 'reject') => {
    if (deciding) return;
    let updatedContract: TodoContract | undefined;
    let updatedContracts: TodoContract[] | undefined;

    if (isTodoContract && todoContractPayload) {
      const checked = parseContractDrafts(contractDrafts);
      if (!checked.ok) {
        setContractFormError(checked.error);
        return;
      }
      if (verdict === 'accept') {
        const evalResult = evaluateTodoContracts(checked.contracts, combinedContractSubmitted);
        if (!evalResult.allPassed) {
          setContractFormError(
            'Submitted files do not satisfy all current contract specifications. Edit the contracts above to match before accepting, or click Decline.',
          );
          return;
        }
      }
      updatedContracts = checked.contracts;
      updatedContract = checked.contracts[0];
    }

    setContractFormError(null);
    setDeciding(true);
    try {
      await resolveOperatorGate(gate.id, verdict, reason.trim(), updatedContract, updatedContracts);
    } finally {
      setDeciding(false);
    }
  };

  const renderCheckPill = (label: string, passed: boolean) => (
    <span
      style={{
        display: 'inline-flex',
        alignItems: 'flex-start',
        gap: 5,
        maxWidth: '100%',
        padding: '4px 9px',
        borderRadius: 8,
        fontSize: 11.5,
        fontWeight: 600,
        lineHeight: 1.35,
        whiteSpace: 'normal',
        overflowWrap: 'break-word',
        wordBreak: 'normal',
        border: `1px solid rgb(var(--c-${passed ? 'accent' : 'danger'}) / 0.45)`,
        background: `rgb(var(--c-${passed ? 'accent' : 'danger'}) / 0.1)`,
        color: `rgb(var(--c-${passed ? 'accent' : 'danger'}))`,
      }}
    >
      {passed ? (
        <Check className="ic" style={{ width: 12, height: 12, marginTop: 2, flexShrink: 0 }} aria-hidden="true" />
      ) : (
        <X className="ic" style={{ width: 12, height: 12, marginTop: 2, flexShrink: 0 }} aria-hidden="true" />
      )}
      <span>{renderPathWithBreaks(label)}</span>
    </span>
  );

  const willAutoDeclineDanger = effectiveAutoMode === 'accept' && isDangerousForceShell;
  const willAutoDeclineChecks = effectiveAutoMode === 'accept' && isSplitReview && !canAcceptContract;

  return (
    <Modal
      open
      onClose={() => undefined}
      title={title}
      size={isSplitReview ? 'review-split' : ''}
      footer={
        <>
          <GateAutoCountdownStatus
            gateId={gate.id}
            pendingCount={gates.length}
            effectiveAutoMode={effectiveAutoMode}
            autoDeadlineAt={autoDeadlineAt}
            willAutoDeclineDanger={willAutoDeclineDanger}
            willAutoDeclineChecks={willAutoDeclineChecks}
            onExpiredResync={resyncExpiredGates}
          />
          <button
            type="button"
            className="btn danger sm"
            onClick={() => void decide('reject')}
            disabled={deciding}
          >
            {isSeize ? 'Get Lost' : isTodoContract || isTodoDelivery || isTodoScope || isForceShell ? 'Decline' : 'Reject'}
          </button>
          <button
            type="button"
            className="btn primary sm"
            onClick={() => void decide('accept')}
            disabled={deciding || !canAcceptContract}
            title={
              !canAcceptContract
                ? isTodoDelivery
                  ? 'All delivered files in the batch must match a todo contract/scope and line bounds to Accept, or click Decline.'
                  : 'Edit the expected filename or line bounds above to match the submitted file, or Decline.'
                : undefined
            }
          >
            {isSeize ? 'SEIZE Choice!' : 'Accept'}
          </button>
        </>
      }
    >
      {isTodoDelivery && todoDeliveryPayload ? (
        <div className="gate-split-grid">
          <div className="gate-split-left thin-scroll">
            <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
              <span
                style={{
                  marginTop: 2,
                  borderRadius: 'var(--r-md)',
                  background: 'rgb(var(--c-ok) / 0.14)',
                  padding: 7,
                  flexShrink: 0,
                }}
              >
                <FileText className="ic" style={{ width: 18, height: 18, color: 'rgb(var(--c-ok))' }} aria-hidden="true" />
              </span>
              <div style={{ minWidth: 0, flex: 1 }}>
                <p style={{ margin: 0, fontSize: 13, fontWeight: 500, lineHeight: 1.45, color: 'rgb(var(--c-ink))', overflowWrap: 'break-word', wordBreak: 'normal' }}>
                  {renderPathWithBreaks(description)}
                </p>
                <p style={{ margin: '4px 0 0', fontSize: 11.5, color: 'var(--muted)' }}>
                  Called via{' '}
                  <code style={{ borderRadius: 4, background: 'rgb(var(--c-elev))', padding: '1px 4px', fontSize: 11 }}>
                    agent__todo_delivery
                  </code>{' '}
                  · {todoDeliveryPayload.todoCreatedBy === 'user' ? 'User todo' : 'Agent todo'} · id {todoDeliveryPayload.todoId}
                </p>
              </div>
            </div>

            {/* Delivery Progress Card */}
            <div
              className="card"
              style={{
                borderRadius: 'var(--r-md)',
                padding: '10px 12px',
                background: 'rgb(var(--c-elev) / 0.45)',
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
                minWidth: 0,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                <span style={{ fontSize: 11, fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.04em', color: 'var(--faint)' }}>
                  Delivery progress
                </span>
                <span style={{ fontSize: 11.5, color: 'rgb(var(--c-ink))', fontVariantNumeric: 'tabular-nums' }}>
                  <strong>{todoDeliveryPayload.deliveredBefore}</strong> →{' '}
                  <strong style={{ color: 'rgb(var(--c-ok))' }}>{todoDeliveryPayload.projectedDeliveredAfter}</strong> /{' '}
                  {todoDeliveryPayload.totalRequired} required{' '}
                  <span style={{ color: 'var(--muted)' }}>({todoDeliveryPayload.remainingAfter} remaining)</span>
                </span>
              </div>
              {todoDeliveryPayload.totalRequired > 0 ? (
                <div className="gate-delivery-bar" role="progressbar" aria-valuenow={todoDeliveryPayload.projectedDeliveredAfter} aria-valuemin={0} aria-valuemax={todoDeliveryPayload.totalRequired}>
                  <div
                    className="gate-delivery-bar-done"
                    style={{ width: `${Math.min(100, (todoDeliveryPayload.deliveredBefore / todoDeliveryPayload.totalRequired) * 100)}%` }}
                  />
                  <div
                    className="gate-delivery-bar-new"
                    style={{
                      width: `${Math.min(
                        100,
                        (Math.max(0, todoDeliveryPayload.projectedDeliveredAfter - todoDeliveryPayload.deliveredBefore) /
                          todoDeliveryPayload.totalRequired) *
                          100,
                      )}%`,
                    }}
                  />
                </div>
              ) : null}
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap', fontSize: 11.5, color: 'var(--muted)' }}>
                {renderCheckPill(
                  `${todoDeliveryPayload.batchChecks.passedCount} / ${todoDeliveryPayload.batchChecks.totalSubmitted} batch files passed`,
                  todoDeliveryPayload.batchChecks.allPassed,
                )}
                <span style={{ fontVariantNumeric: 'tabular-nums' }}>
                  <strong style={{ color: 'rgb(var(--c-ink))' }}>
                    {submittedFilesList.reduce((sum, file) => sum + file.actualLines, 0)}
                  </strong>{' '}
                  code lines · {formatByteSize(submittedFilesList.reduce((sum, file) => sum + file.fileBytes, 0))}
                </span>
              </div>
              {lineStats ? (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, fontSize: 11, color: 'var(--muted)' }}>
                  <span>
                    Selected: <strong style={{ color: 'rgb(var(--c-ok))' }}>{lineStats.codeLines}</strong> code
                  </span>
                  <span>·</span>
                  <span>
                    <strong style={{ color: 'rgb(var(--c-warn))' }}>{lineStats.commentLines}</strong> comment/docs
                  </span>
                  <span>·</span>
                  <span>
                    <strong>{lineStats.blankLines}</strong> blank
                  </span>
                  <span>·</span>
                  <span>
                    {lineStats.totalLines} raw · {lineStats.language}
                  </span>
                </div>
              ) : null}
            </div>

            {/* Batch Files List (1..50) */}
            <div
              className="card"
              style={{
                borderRadius: 'var(--r-md)',
                padding: '10px 12px',
                background: 'rgb(var(--c-elev) / 0.35)',
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
                minWidth: 0,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                <span style={{ fontSize: 11, fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.04em', color: 'var(--faint)' }}>
                  Batch files ({filteredDeliveryItems.length}/{todoDeliveryPayload.batchChecks.totalSubmitted})
                </span>
                <span style={{ flex: 1 }} />
                {!todoDeliveryPayload.batchChecks.allPassed ? (
                  <button
                    type="button"
                    className={cx('todop-chip', deliveryOnlyFailed && 'on')}
                    style={{ height: 22, fontSize: 10.5 }}
                    onClick={() => setDeliveryOnlyFailed((v) => !v)}
                  >
                    Failed only ({todoDeliveryPayload.batchChecks.totalSubmitted - todoDeliveryPayload.batchChecks.passedCount})
                  </button>
                ) : null}
              </div>
              {todoDeliveryPayload.batchChecks.totalSubmitted >= 6 ? (
                <div className="todop-vsearch" style={{ height: 26, padding: '0 8px' }}>
                  <Search className="ic" style={{ width: 11, height: 11, color: 'var(--faint)', flexShrink: 0 }} aria-hidden="true" />
                  <input
                    type="text"
                    value={deliveryQuery}
                    onChange={(event) => setDeliveryQuery(event.target.value)}
                    placeholder="Filter batch files…"
                    aria-label="Filter delivered batch files"
                  />
                  {deliveryQuery ? (
                    <button
                      type="button"
                      className="todop-vsearch-clear"
                      aria-label="Clear batch filter"
                      onClick={() => setDeliveryQuery('')}
                    >
                      <X className="ic" style={{ width: 10, height: 10 }} aria-hidden="true" />
                    </button>
                  ) : null}
                </div>
              ) : null}

              <div className="gate-delivery-list thin-scroll">
                {filteredDeliveryItems.map(({ item, idx }) => {
                  const passed = item.checks.allPassed;
                  const sourceTag = !item.matchedRequirement
                    ? 'Not in scope/contract'
                    : item.matchedRequirement.source === 'contract'
                      ? 'Contract'
                      : item.matchedRequirement.source === 'force_lock'
                        ? 'Forced'
                        : 'Scope';
                  const failText = !item.matchedRequirement
                    ? 'Not listed in this todo’s contracts or approved force scope'
                    : !item.checks.minLinesOk
                      ? `${item.actualLines} code lines < min ${item.matchedRequirement.minLines}`
                      : !item.checks.maxLinesOk
                        ? `${item.actualLines} code lines > max ${item.matchedRequirement.maxLines}`
                        : null;
                  return (
                    <button
                      key={`${item.file}-${idx}`}
                      type="button"
                      className={cx(
                        'gate-delivery-row',
                        idx === selectedPreviewIndex && 'active',
                        !passed && 'fail',
                      )}
                      onClick={() => setSelectedPreviewIndex(idx)}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, width: '100%', minWidth: 0 }}>
                        {passed ? (
                          <Check className="ic" style={{ width: 12, height: 12, color: 'rgb(var(--c-ok))', flexShrink: 0 }} aria-hidden="true" />
                        ) : (
                          <X className="ic" style={{ width: 12, height: 12, color: 'rgb(var(--c-danger))', flexShrink: 0 }} aria-hidden="true" />
                        )}
                        <span style={{ fontSize: 10, color: 'var(--faint)', fontVariantNumeric: 'tabular-nums', flexShrink: 0 }}>
                          #{idx + 1}
                        </span>
                        <code
                          style={{
                            flex: 1,
                            minWidth: 0,
                            fontFamily: 'var(--f-mono)',
                            fontSize: 11.5,
                            fontWeight: 600,
                            color: 'rgb(var(--c-ink))',
                            overflowWrap: 'break-word',
                            wordBreak: 'normal',
                          }}
                        >
                          {renderPathWithBreaks(item.file)}
                        </code>
                        <span style={{ fontSize: 10.5, color: 'var(--muted)', fontVariantNumeric: 'tabular-nums', flexShrink: 0 }}>
                          {item.actualLines} code
                        </span>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', paddingLeft: 18 }}>
                        <span
                          style={{
                            fontSize: 10,
                            fontWeight: 600,
                            padding: '0 5px',
                            borderRadius: 999,
                            border: `1px solid rgb(var(--c-${!item.matchedRequirement ? 'danger' : item.matchedRequirement.source === 'contract' ? 'warn' : 'accent'}) / 0.4)`,
                            color: `rgb(var(--c-${!item.matchedRequirement ? 'danger' : item.matchedRequirement.source === 'contract' ? 'warn' : 'accent'}))`,
                          }}
                        >
                          {sourceTag}
                        </span>
                        {item.alreadyDelivered ? (
                          <span style={{ fontSize: 10, color: 'var(--faint)' }}>Re-delivery (update)</span>
                        ) : null}
                        {item.matchedRequirement && (item.matchedRequirement.minLines !== null || item.matchedRequirement.maxLines !== null) ? (
                          <span style={{ fontSize: 10, color: 'var(--muted)' }}>
                            {formatContractSpecSummary(item.matchedRequirement)}
                          </span>
                        ) : null}
                        {failText ? (
                          <span style={{ fontSize: 10.5, color: 'rgb(var(--c-danger))', fontWeight: 500 }}>
                            {failText}
                          </span>
                        ) : null}
                      </div>
                    </button>
                  );
                })}
              </div>
              {!todoDeliveryPayload.batchChecks.allPassed ? (
                <p style={{ margin: 0, fontSize: 11.5, color: 'rgb(var(--c-warn))' }}>
                  Accept is disabled while any file in this batch fails requirements. Click Decline to return exact failure feedback to the model.
                </p>
              ) : null}
            </div>

            {todoDeliveryPayload.agentNote ? (
              <div
                className="card"
                style={{
                  borderRadius: 'var(--r-md)',
                  padding: '8px 12px',
                  background: 'rgb(var(--c-elev) / 0.35)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 3,
                }}
              >
                <span style={{ fontSize: 10.5, fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.04em', color: 'var(--faint)' }}>
                  Delivery note
                </span>
                <p style={{ margin: 0, fontSize: 12, lineHeight: 1.45, color: 'rgb(var(--c-ink))', whiteSpace: 'pre-wrap', overflowWrap: 'break-word' }}>
                  {todoDeliveryPayload.agentNote}
                </p>
              </div>
            ) : null}

            <div>
              <label
                htmlFor={`gate-reason-${gate.id}`}
                style={{ display: 'block', fontSize: 11, fontWeight: 500, color: 'var(--muted)' }}
              >
                Reason (optional — sent to the model if declined)
              </label>
              <textarea
                id={`gate-reason-${gate.id}`}
                rows={2}
                value={reason}
                onChange={(event) => setReason(event.target.value)}
                placeholder="Optional feedback or reason for accepting / declining this delivery batch…"
                style={{
                  marginTop: 6,
                  width: '100%',
                  resize: 'vertical',
                  borderRadius: 'var(--r-md)',
                  border: '1px solid rgb(var(--c-hairline))',
                  background: 'rgb(var(--c-canvas))',
                  padding: '8px 10px',
                  fontSize: 12.5,
                  color: 'rgb(var(--c-ink))',
                }}
              />
            </div>

            {deciding ? (
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: 'var(--muted)' }} role="status">
                <Loader2 className="ic spin" aria-hidden="true" />
                Sending verdict…
              </div>
            ) : null}
          </div>

          <section className="gate-split-preview" aria-label="Full file code preview">
            <header className="gate-preview-head">
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%', flexWrap: 'wrap' }}>
                <FileText className="ic" style={{ width: 14, height: 14, color: 'rgb(var(--c-accent))', flexShrink: 0 }} aria-hidden="true" />
                <span style={{ fontSize: 12, fontWeight: 600, color: 'rgb(var(--c-ink))' }}>
                  Code Preview
                </span>
                {submittedFilesList.length > 1 ? (
                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                    <button
                      type="button"
                      className="todop-chip"
                      style={{ height: 22, padding: '0 5px' }}
                      aria-label="Previous file"
                      disabled={selectedPreviewIndex <= 0}
                      onClick={() => setSelectedPreviewIndex((idx) => Math.max(0, idx - 1))}
                    >
                      <ChevronLeft className="ic" style={{ width: 12, height: 12 }} aria-hidden="true" />
                    </button>
                    <span style={{ fontSize: 11, color: 'var(--muted)', fontVariantNumeric: 'tabular-nums' }}>
                      {selectedPreviewIndex + 1} / {submittedFilesList.length}
                    </span>
                    <button
                      type="button"
                      className="todop-chip"
                      style={{ height: 22, padding: '0 5px' }}
                      aria-label="Next file"
                      disabled={selectedPreviewIndex >= submittedFilesList.length - 1}
                      onClick={() => setSelectedPreviewIndex((idx) => Math.min(submittedFilesList.length - 1, idx + 1))}
                    >
                      <ChevronRight className="ic" style={{ width: 12, height: 12 }} aria-hidden="true" />
                    </button>
                  </div>
                ) : null}
                <span style={{ fontSize: 11.5, color: 'var(--muted)', fontVariantNumeric: 'tabular-nums' }}>
                  {previewLines.length} lines · {formatByteSize(activeSubmittedFile?.fileBytes ?? 0)}
                </span>
                <span style={{ flex: 1 }} />
                <button
                  type="button"
                  className={cx('todop-chip', codeWrap && 'on')}
                  style={{ height: 24, fontSize: 11 }}
                  onClick={() => setCodeWrap((value) => !value)}
                  aria-pressed={codeWrap}
                >
                  {codeWrap ? 'Wrap: On' : 'Wrap: Off'}
                </button>
                <button
                  type="button"
                  className="todop-chip"
                  style={{ height: 24, fontSize: 11 }}
                  onClick={() => void copyFullCode()}
                  disabled={!normalizedPreviewCode}
                >
                  {copiedCode ? (
                    <>
                      <Check className="ic" style={{ width: 12, height: 12, color: 'rgb(var(--c-ok))' }} aria-hidden="true" />
                      Copied
                    </>
                  ) : (
                    <>
                      <Copy className="ic" style={{ width: 12, height: 12 }} aria-hidden="true" />
                      Copy full
                    </>
                  )}
                </button>
              </div>
              <div
                style={{
                  width: '100%',
                  fontFamily: 'var(--f-mono)',
                  fontSize: 11,
                  color: 'var(--muted)',
                  overflowWrap: 'break-word',
                  wordBreak: 'normal',
                  lineHeight: 1.4,
                }}
              >
                {renderPathWithBreaks(activeSubmittedFile?.submittedFile ?? '')}
              </div>
            </header>

            <div className="gate-code-scroll thin-scroll">
              {previewLines.length > 0 ? (
                <table className={cx('gate-code-table', codeWrap && 'wrap')}>
                  <tbody>
                    {previewLines.map((line, lineIndex) => (
                      <tr key={lineIndex} className="gate-code-row">
                        <td className="gate-code-ln">{lineIndex + 1}</td>
                        <td className="gate-code-src">{line.length > 0 ? line : <br />}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <div style={{ padding: 16, fontFamily: 'var(--f-mono)', fontSize: 12, color: 'var(--faint)', fontStyle: 'italic' }}>
                  (empty file)
                </div>
              )}
            </div>
          </section>
        </div>
      ) : isTodoContract && todoContractPayload ? (
        <div className="gate-split-grid">
          <div className="gate-split-left thin-scroll">
            <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
              <span
                style={{
                  marginTop: 2,
                  borderRadius: 'var(--r-md)',
                  background: 'rgb(var(--c-accent) / 0.12)',
                  padding: 7,
                  flexShrink: 0,
                }}
              >
                <FileText className="ic" style={{ width: 18, height: 18, color: 'rgb(var(--c-accent))' }} aria-hidden="true" />
              </span>
              <div style={{ minWidth: 0, flex: 1 }}>
                <p style={{ margin: 0, fontSize: 13, fontWeight: 500, lineHeight: 1.45, color: 'rgb(var(--c-ink))', overflowWrap: 'break-word', wordBreak: 'normal' }}>
                  {renderPathWithBreaks(description)}
                </p>
              </div>
            </div>

            {/* Submitted file(s) metadata + live verification badges */}
            <div
              className="card"
              style={{
                borderRadius: 'var(--r-md)',
                padding: '10px 12px',
                background: 'rgb(var(--c-elev) / 0.45)',
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
                minWidth: 0,
              }}
            >
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                  <span style={{ fontSize: 11, fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.04em', color: 'var(--faint)' }}>
                    {submittedFilesList.length === 1 ? 'Submitted file' : `Submitted files (${submittedFilesList.length})`}
                  </span>
                  <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                    <strong style={{ color: 'rgb(var(--c-ink))' }}>
                      {submittedFilesList.reduce((sum, file) => sum + file.actualLines, 0)}
                    </strong>{' '}
                    {lineStats ? 'code lines' : 'raw lines'} ·{' '}
                    {formatByteSize(submittedFilesList.reduce((sum, file) => sum + file.fileBytes, 0))} ·{' '}
                    <span>{todoContractPayload.todoCreatedBy === 'user' ? 'User todo' : 'Agent todo'}</span>
                  </div>
                </div>
                {submittedFilesList.length > 1 ? (
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5, marginTop: 2 }}>
                    {submittedFilesList.map((file, idx) => (
                      <button
                        key={file.submittedFile}
                        type="button"
                        className={cx('todop-chip', idx === selectedPreviewIndex && 'on')}
                        style={{ fontSize: 11, fontFamily: 'var(--f-mono)', maxWidth: '100%' }}
                        onClick={() => setSelectedPreviewIndex(idx)}
                        title={file.submittedFile}
                      >
                        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {file.submittedBasename}
                        </span>
                        <span style={{ opacity: 0.7 }}>({file.actualLines})</span>
                      </button>
                    ))}
                  </div>
                ) : null}
                {lineStats ? (
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, fontSize: 11, color: 'var(--muted)' }}>
                    <span>
                      <strong style={{ color: 'rgb(var(--c-ok))' }}>{lineStats.codeLines}</strong> code
                    </span>
                    <span>·</span>
                    <span>
                      <strong style={{ color: 'rgb(var(--c-warn))' }}>{lineStats.commentLines}</strong> comment/docs (not counted)
                    </span>
                    <span>·</span>
                    <span>
                      <strong>{lineStats.blankLines}</strong> blank (not counted)
                    </span>
                    <span>·</span>
                    <span>
                      {lineStats.totalLines} raw · {lineStats.language}
                    </span>
                  </div>
                ) : (
                  <div style={{ fontSize: 11, color: 'rgb(var(--c-warn))', lineHeight: 1.35 }}>
                    This gate was created by the server before a restart: the number above is still a raw line count (including comments &amp; blank lines). Restart the dev server so contracts count pure code lines only.
                  </div>
                )}
                {activeSubmittedFile ? (
                  <code
                    style={{
                      color: 'rgb(var(--c-ink))',
                      fontWeight: 600,
                      fontFamily: 'var(--f-mono)',
                      fontSize: 11.5,
                      overflowWrap: 'break-word',
                      wordBreak: 'normal',
                      lineHeight: 1.45,
                    }}
                  >
                    {renderPathWithBreaks(activeSubmittedFile.submittedFile)}
                  </code>
                ) : null}
              </div>

              {liveMultiChecks && parsedContracts?.ok ? (
                liveMultiChecks.totalContracts === 1 && liveMultiChecks.items[0] ? (
                  <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'flex-start', gap: 6, minWidth: 0 }}>
                    {renderCheckPill(
                      liveMultiChecks.items[0].checks.fileNameMatches
                        ? `Name matches "${parsedContracts.contracts[0].expectedFile}"`
                        : `Name mismatch (expected "${parsedContracts.contracts[0].expectedFile}")`,
                      liveMultiChecks.items[0].checks.fileNameMatches,
                    )}
                    {parsedContracts.contracts[0].minLines !== null
                      ? renderCheckPill(
                          `Min ${parsedContracts.contracts[0].minLines} code (actual ${liveMultiChecks.items[0].actualLines ?? 0})`,
                          liveMultiChecks.items[0].checks.minLinesOk,
                        )
                      : null}
                    {parsedContracts.contracts[0].maxLines !== null
                      ? renderCheckPill(
                          `Max ${parsedContracts.contracts[0].maxLines} code (actual ${liveMultiChecks.items[0].actualLines ?? 0})`,
                          liveMultiChecks.items[0].checks.maxLinesOk,
                        )
                      : null}
                  </div>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      {renderCheckPill(
                        `${liveMultiChecks.passedCount} / ${liveMultiChecks.totalContracts} contracts passed`,
                        liveMultiChecks.allPassed,
                      )}
                    </div>
                    <div className="thin-scroll" style={{ display: 'flex', flexDirection: 'column', gap: 4, maxHeight: 160, overflowY: 'auto' }}>
                      {liveMultiChecks.items.map((item) => {
                        const matchedIdx = item.matchedFile
                          ? submittedFilesList.findIndex((f) => f.submittedFile === item.matchedFile)
                          : -1;
                        const statusLabel = item.missingFile
                          ? `#${item.contractIndex + 1} ${item.contract.expectedFile} — Missing`
                          : item.checks.allPassed
                            ? `#${item.contractIndex + 1} ${item.contract.expectedFile} (${item.actualLines} code)`
                            : !item.checks.fileNameMatches
                              ? `#${item.contractIndex + 1} expected "${item.contract.expectedFile}", got "${item.matchedFile}"`
                              : !item.checks.minLinesOk
                                ? `#${item.contractIndex + 1} ${item.contract.expectedFile}: ${item.actualLines} < min ${item.contract.minLines}`
                                : `#${item.contractIndex + 1} ${item.contract.expectedFile}: ${item.actualLines} > max ${item.contract.maxLines}`;
                        return (
                          <div
                            key={item.contractIndex}
                            onClick={() => {
                              if (matchedIdx >= 0) setSelectedPreviewIndex(matchedIdx);
                            }}
                            style={{ cursor: matchedIdx >= 0 ? 'pointer' : undefined }}
                          >
                            {renderCheckPill(statusLabel, item.checks.allPassed)}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )
              ) : null}
            </div>

            {/* Inline Editable Contract Specification(s) */}
            <div
              className="card"
              style={{
                borderRadius: 'var(--r-md)',
                padding: '10px 12px',
                borderColor: 'rgb(var(--c-warn) / 0.35)',
                background: 'rgb(var(--c-warn) / 0.05)',
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
                minWidth: 0,
              }}
            >
              <div style={{ fontSize: 12, fontWeight: 600, color: 'rgb(var(--c-ink))' }}>
                Edit Contract Expected File(s) / Specifications (updates this todo immediately)
              </div>
              <TodoContractListEditor
                drafts={contractDrafts}
                onChange={(next) => {
                  setContractDrafts(next);
                  if (contractFormError) setContractFormError(null);
                }}
                idPrefix={`gate-contract-${gate.id}`}
                error={contractFormError ?? (parsedContracts && !parsedContracts.ok ? parsedContracts.error : null)}
                submittedFiles={submittedFilesList.map((file) => ({
                  submittedFile: file.submittedFile,
                  submittedBasename: file.submittedBasename,
                  actualLines: file.actualLines,
                }))}
                compact
              />
              {liveMultiChecks && !liveMultiChecks.allPassed ? (
                <p style={{ margin: 0, fontSize: 11.5, color: 'rgb(var(--c-warn))' }}>
                  Accept is enabled once every contract matches the submitted file(s) above (or click Decline to send it back to the model).
                </p>
              ) : null}
            </div>

            <div>
              <label
                htmlFor={`gate-reason-${gate.id}`}
                style={{ display: 'block', fontSize: 11, fontWeight: 500, color: 'var(--muted)' }}
              >
                Reason (optional — sent to the model if declined)
              </label>
              <textarea
                id={`gate-reason-${gate.id}`}
                rows={2}
                value={reason}
                onChange={(event) => setReason(event.target.value)}
                placeholder="Optional feedback or reason for accepting / declining this delivery…"
                style={{
                  marginTop: 6,
                  width: '100%',
                  resize: 'vertical',
                  borderRadius: 'var(--r-md)',
                  border: '1px solid rgb(var(--c-hairline))',
                  background: 'rgb(var(--c-canvas))',
                  padding: '8px 10px',
                  fontSize: 12.5,
                  color: 'rgb(var(--c-ink))',
                }}
              />
            </div>

            {deciding ? (
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: 'var(--muted)' }} role="status">
                <Loader2 className="ic spin" aria-hidden="true" />
                Sending verdict…
              </div>
            ) : null}
          </div>

          <section className="gate-split-preview" aria-label="Full file code preview">
            <header className="gate-preview-head">
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%', flexWrap: 'wrap' }}>
                <FileText className="ic" style={{ width: 14, height: 14, color: 'rgb(var(--c-accent))', flexShrink: 0 }} aria-hidden="true" />
                <span style={{ fontSize: 12, fontWeight: 600, color: 'rgb(var(--c-ink))' }}>
                  Code Preview
                </span>
                <span
                  style={{
                    fontSize: 10,
                    fontWeight: 700,
                    letterSpacing: '0.04em',
                    textTransform: 'uppercase',
                    padding: '1px 6px',
                    borderRadius: 999,
                    border: `1px solid rgb(var(--c-${isPreviewTruncated ? 'warn' : 'ok'}) / 0.45)`,
                    background: `rgb(var(--c-${isPreviewTruncated ? 'warn' : 'ok'}) / 0.12)`,
                    color: `rgb(var(--c-${isPreviewTruncated ? 'warn' : 'ok'}))`,
                  }}
                >
                  {isPreviewTruncated ? 'Truncated' : 'Full File'}
                </span>
                <span style={{ fontSize: 11.5, color: 'var(--muted)', fontVariantNumeric: 'tabular-nums' }}>
                  {isPreviewTruncated
                    ? `${previewLines.length} / ${rawTotalLines} lines`
                    : `${previewLines.length} lines`} · {formatByteSize(activeSubmittedFile?.fileBytes ?? todoContractPayload.fileBytes)}
                </span>
                <span style={{ flex: 1 }} />
                <button
                  type="button"
                  className={cx('todop-chip', codeWrap && 'on')}
                  style={{ height: 24, fontSize: 11 }}
                  onClick={() => setCodeWrap((value) => !value)}
                  aria-pressed={codeWrap}
                >
                  {codeWrap ? 'Wrap: On' : 'Wrap: Off'}
                </button>
                <button
                  type="button"
                  className="todop-chip"
                  style={{ height: 24, fontSize: 11 }}
                  onClick={() => void copyFullCode()}
                  disabled={!normalizedPreviewCode}
                >
                  {copiedCode ? (
                    <>
                      <Check className="ic" style={{ width: 12, height: 12, color: 'rgb(var(--c-ok))' }} aria-hidden="true" />
                      Copied
                    </>
                  ) : (
                    <>
                      <Copy className="ic" style={{ width: 12, height: 12 }} aria-hidden="true" />
                      Copy full
                    </>
                  )}
                </button>
              </div>
              <div
                style={{
                  width: '100%',
                  fontFamily: 'var(--f-mono)',
                  fontSize: 11,
                  color: 'var(--muted)',
                  overflowWrap: 'break-word',
                  wordBreak: 'normal',
                  lineHeight: 1.4,
                }}
              >
                {renderPathWithBreaks(activeSubmittedFile?.submittedFile ?? todoContractPayload.submittedFile)}
              </div>
              {isPreviewTruncated ? (
                <div style={{ fontSize: 11, color: 'rgb(var(--c-warn))', lineHeight: 1.35 }}>
                  This preview was captured by the server before a restart ({previewLines.length}/{rawTotalLines} lines) — restart the dev server so the next submission sends the full file.
                </div>
              ) : null}
            </header>

            <div className="gate-code-scroll thin-scroll">
              {previewLines.length > 0 ? (
                <table className={cx('gate-code-table', codeWrap && 'wrap')}>
                  <tbody>
                    {previewLines.map((line, lineIndex) => (
                      <tr key={lineIndex} className="gate-code-row">
                        <td className="gate-code-ln">{lineIndex + 1}</td>
                        <td className="gate-code-src">{line.length > 0 ? line : <br />}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <div style={{ padding: 16, fontFamily: 'var(--f-mono)', fontSize: 12, color: 'var(--faint)', fontStyle: 'italic' }}>
                  (empty file)
                </div>
              )}
            </div>
          </section>
        </div>
      ) : isForceShell && forceShellPayload ? (
        <>
          <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12 }}>
            <span
              style={{
                marginTop: 2,
                borderRadius: 'var(--r-md)',
                background: forceShellPayload.isDangerous ? 'rgb(var(--c-danger) / 0.14)' : 'rgb(var(--c-warn) / 0.12)',
                padding: 8,
              }}
            >
              <ShieldAlert
                className="ic"
                style={{ width: 20, height: 20, color: forceShellPayload.isDangerous ? 'rgb(var(--c-danger))' : 'rgb(var(--c-warn))' }}
                aria-hidden="true"
              />
            </span>
            <div style={{ minWidth: 0, flex: 1 }}>
              <p style={{ margin: 0, fontSize: 14, fontWeight: 500, color: 'rgb(var(--c-ink))', overflowWrap: 'break-word' }}>
                {description}
              </p>
              <p style={{ margin: '4px 0 0', fontSize: 12.5, color: 'var(--muted)' }}>
                Called via{' '}
                <code style={{ borderRadius: 4, background: 'rgb(var(--c-elev))', padding: '1px 4px', fontSize: 12 }}>
                  agent__{forceShellPayload.tool}
                </code>
                {forceShellPayload.isDangerous ? (
                  <span
                    style={{
                      marginLeft: 8,
                      fontSize: 10.5,
                      fontWeight: 700,
                      textTransform: 'uppercase',
                      letterSpacing: '0.04em',
                      padding: '1px 6px',
                      borderRadius: 999,
                      border: '1px solid rgb(var(--c-danger) / 0.5)',
                      background: 'rgb(var(--c-danger) / 0.12)',
                      color: 'rgb(var(--c-danger))',
                    }}
                  >
                    High-risk command
                  </span>
                ) : null}
              </p>
            </div>
          </div>

          <div
            className="card"
            style={{
              marginTop: 12,
              flexShrink: 0,
              overflow: 'visible',
              borderRadius: 'var(--r-md)',
              padding: '10px 12px',
              display: 'flex',
              flexDirection: 'column',
              gap: 10,
            }}
          >
            {forceShellPayload.isDangerous ? (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'flex-start',
                  gap: 8,
                  padding: '8px 10px',
                  borderRadius: 'var(--r-sm)',
                  border: '1px solid rgb(var(--c-danger) / 0.45)',
                  background: 'rgb(var(--c-danger) / 0.08)',
                  color: 'rgb(var(--c-danger))',
                  fontSize: 11.5,
                  lineHeight: 1.45,
                }}
              >
                <ShieldAlert className="ic" style={{ width: 14, height: 14, marginTop: 2, flexShrink: 0 }} aria-hidden="true" />
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ fontWeight: 600 }}>
                    Dangerous command detected
                    {forceShellPayload.dangerReason ? `: ${forceShellPayload.dangerReason}` : ' (matched dangerousCommands.ts)'}
                  </div>
                  {effectiveAutoMode === 'accept' ? (
                    <div style={{ marginTop: 2, color: 'rgb(var(--c-ink))' }}>
                      Auto-Accept is overridden for safety — this request will be <strong>Auto-Declined</strong> when the timer expires unless you explicitly click Accept.
                    </div>
                  ) : null}
                </div>
              </div>
            ) : null}

            {forceShellPayload.command ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 }}>
                <span style={{ fontSize: 11, fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.04em', color: 'var(--faint)' }}>
                  Command
                </span>
                <pre
                  style={{
                    margin: 0,
                    maxHeight: 200,
                    overflow: 'auto',
                    whiteSpace: 'pre-wrap',
                    wordBreak: 'break-word',
                    borderRadius: 'var(--r-sm)',
                    background: 'rgb(var(--c-canvas))',
                    border: '1px solid rgb(var(--c-line))',
                    padding: '8px 10px',
                    fontFamily: 'var(--f-mono)',
                    fontSize: 12,
                    lineHeight: 1.5,
                    color: 'rgb(var(--c-ink))',
                  }}
                >
                  {forceShellPayload.command}
                </pre>
              </div>
            ) : null}

            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, fontSize: 12, color: 'var(--muted)' }}>
              {forceShellPayload.cwd ? (
                <span>
                  CWD:{' '}
                  <code style={{ fontFamily: 'var(--f-mono)', fontSize: 11.5, color: 'rgb(var(--c-ink))' }}>
                    {renderPathWithBreaks(forceShellPayload.cwd)}
                  </code>
                </span>
              ) : null}
              {forceShellPayload.taskId ? (
                <span>
                  Task ID:{' '}
                  <code style={{ fontFamily: 'var(--f-mono)', fontSize: 11.5, color: 'rgb(var(--c-ink))' }}>
                    {forceShellPayload.taskId}
                  </code>
                </span>
              ) : null}
              {forceShellPayload.timeoutSec !== undefined ? (
                <span>Timeout: {forceShellPayload.timeoutSec}s</span>
              ) : null}
              {forceShellPayload.timeoutMs !== undefined ? (
                <span>Wait timeout: {Math.round(forceShellPayload.timeoutMs / 1000)}s</span>
              ) : null}
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 }}>
              <span style={{ fontSize: 11, fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.04em', color: 'var(--faint)' }}>
                Active Force Lock{forceShellPayload.forcedTodos.length === 1 ? '' : `s (${forceShellPayload.forcedTodos.length})`}
              </span>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                {forceShellPayload.forcedTodos.map((item) => (
                  <div key={item.todoId} style={{ fontSize: 12, color: 'rgb(var(--c-ink))', overflowWrap: 'break-word' }}>
                    <code style={{ fontFamily: 'var(--f-mono)', fontSize: 11.5, fontWeight: 600 }}>
                      {renderPathWithBreaks(item.expectedFile)}
                    </code>{' '}
                    <span style={{ color: 'var(--muted)' }}>— {item.todoText}</span>
                  </div>
                ))}
              </div>
            </div>
          </div>

          <div style={{ marginTop: 12 }}>
            <label
              htmlFor={`gate-reason-${gate.id}`}
              style={{ display: 'block', fontSize: 11, fontWeight: 500, color: 'var(--muted)' }}
            >
              Reason (optional — sent to the model if declined)
            </label>
            <textarea
              id={`gate-reason-${gate.id}`}
              rows={2}
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              placeholder="Optional reason for declining this shell request…"
              style={{
                marginTop: 6,
                width: '100%',
                resize: 'vertical',
                borderRadius: 'var(--r-md)',
                border: '1px solid rgb(var(--c-hairline))',
                background: 'rgb(var(--c-canvas))',
                padding: '8px 10px',
                fontSize: 13,
                color: 'rgb(var(--c-ink))',
              }}
            />
          </div>

          {deciding ? (
            <div style={{ marginTop: 12, display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: 'var(--muted)' }} role="status">
              <Loader2 className="ic spin" aria-hidden="true" />
              Sending verdict…
            </div>
          ) : null}
        </>
      ) : isTodoScope && todoScopePayload ? (
        <>
          <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12 }}>
            <span
              style={{
                marginTop: 2,
                borderRadius: 'var(--r-md)',
                background: 'rgb(var(--c-accent) / 0.12)',
                padding: 8,
              }}
            >
              <FileText className="ic" style={{ width: 20, height: 20, color: 'rgb(var(--c-accent))' }} aria-hidden="true" />
            </span>
            <div style={{ minWidth: 0, flex: 1 }}>
              <p style={{ margin: 0, fontSize: 14, fontWeight: 500, color: 'rgb(var(--c-ink))', overflowWrap: 'break-word' }}>{description}</p>
              <p style={{ margin: '4px 0 0', fontSize: 13, color: 'var(--muted)' }}>
                Called via{' '}
                <code style={{ borderRadius: 4, background: 'rgb(var(--c-elev))', padding: '1px 4px', fontSize: 12 }}>agent__todo_scope_add</code>{' '}
                — Accept adds the file to this todo's force-lock scope; Decline keeps the write allowance unchanged.
              </p>
            </div>
          </div>

          <div
            className="card"
            style={{
              marginTop: 12,
              flexShrink: 0,
              overflow: 'visible',
              borderRadius: 'var(--r-md)',
              padding: '10px 12px',
              display: 'flex',
              flexDirection: 'column',
              gap: 10,
            }}
          >
            <div style={{ display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0 }}>
              <span style={{ fontSize: 11, fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.04em', color: 'var(--faint)' }}>Todo</span>
              <span style={{ fontSize: 12.5, color: 'rgb(var(--c-ink))', overflowWrap: 'break-word' }}>
                {todoScopePayload.todoText}{' '}
                <span style={{ fontSize: 11, color: 'var(--faint)' }}>
                  ({todoScopePayload.todoCreatedBy === 'user' ? 'User todo' : 'Agent todo'} · id {todoScopePayload.todoId})
                </span>
              </span>
            </div>

            <TodoScopeRequestedList key={`req-${gate.id}`} requestedFiles={todoScopePayload.requestedFiles} />

            <div style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 }}>
              <span style={{ fontSize: 11, fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.04em', color: 'var(--faint)' }}>Current write allowance</span>
              <span style={{ fontSize: 12, color: 'var(--muted)' }}>
                Locked file:{' '}
                <code style={{ fontFamily: 'var(--f-mono)', fontSize: 11.5, color: 'rgb(var(--c-ink))' }}>
                  {renderPathWithBreaks(todoScopePayload.expectedFile)}
                </code>
              </span>
              {todoScopePayload.scopeFiles.length > 0 ? (
                <TodoScopeApprovedList key={`scope-${gate.id}`} scopeFiles={todoScopePayload.scopeFiles} />
              ) : (
                <span style={{ fontSize: 12, color: 'var(--muted)' }}>No approved scope files yet.</span>
              )}
            </div>

            {todoScopePayload.agentReason ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0 }}>
                <span style={{ fontSize: 11, fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.04em', color: 'var(--faint)' }}>Agent reason</span>
                <p style={{ margin: 0, fontSize: 12.5, lineHeight: 1.5, color: 'rgb(var(--c-ink))', whiteSpace: 'pre-wrap', overflowWrap: 'break-word' }}>
                  {todoScopePayload.agentReason}
                </p>
              </div>
            ) : null}
          </div>

          <div style={{ marginTop: 12 }}>
            <label
              htmlFor={`gate-reason-${gate.id}`}
              style={{ display: 'block', fontSize: 11, fontWeight: 500, color: 'var(--muted)' }}
            >
              Reason (optional — sent to the model either way)
            </label>
            <textarea
              id={`gate-reason-${gate.id}`}
              rows={2}
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              placeholder="Type why you accept or decline (optional)…"
              style={{
                marginTop: 6,
                width: '100%',
                resize: 'vertical',
                borderRadius: 'var(--r-md)',
                border: '1px solid rgb(var(--c-hairline))',
                background: 'rgb(var(--c-canvas))',
                padding: '8px 10px',
                fontSize: 13,
                color: 'rgb(var(--c-ink))',
              }}
            />
          </div>

          {deciding ? (
            <div style={{ marginTop: 12, display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: 'var(--muted)' }} role="status">
              <Loader2 className="ic spin" aria-hidden="true" />
              Sending verdict…
            </div>
          ) : null}
        </>
      ) : (
        <>
          <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12 }}>
            <span
              style={{
                marginTop: 2,
                borderRadius: 'var(--r-md)',
                background: 'rgb(var(--c-warn) / 0.1)',
                padding: 8,
              }}
            >
              <ShieldAlert className="ic" style={{ width: 20, height: 20, color: 'rgb(var(--c-warn))' }} aria-hidden="true" />
            </span>
            <div style={{ minWidth: 0, flex: 1 }}>
              <p style={{ margin: 0, fontSize: 14, fontWeight: 500, color: 'rgb(var(--c-ink))' }}>{description}</p>
              <p style={{ margin: '4px 0 0', fontSize: 13, color: 'var(--muted)' }}>
                {isApology ? (
                  <>
                    Submitted via{' '}
                    <code style={{ borderRadius: 4, background: 'rgb(var(--c-elev))', padding: '1px 4px', fontSize: 12 }}>agent__harness_choice</code>{' '}
                    — read it below, then accept or reject (a reason is optional).
                  </>
                ) : isSeize ? (
                  <>
                    Intercepted via{' '}
                    <code style={{ borderRadius: 4, background: 'rgb(var(--c-elev))', padding: '1px 4px', fontSize: 12 }}>agent__harness_choice</code>{' '}
                    at continue #{gate.continueCount ?? 10} — Get Lost = another 10 YOLO rounds, SEIZE = apologize only.
                  </>
                ) : (
                  <>
                    Called via{' '}
                    <code style={{ borderRadius: 4, background: 'rgb(var(--c-elev))', padding: '1px 4px', fontSize: 12 }}>agent__harness_lockdown</code>{' '}
                    — accept delivers the notice, reject sends it back with your reason.
                  </>
                )}
              </p>
            </div>
          </div>

          {isSeize && gate.lastReasoningSnippet ? (
            <div
              className="card"
              style={{
                marginTop: 12,
                maxHeight: 240,
                overflow: 'auto',
                borderRadius: 'var(--r-md)',
                padding: '10px 12px',
                background: 'rgb(var(--c-danger) / 0.05)',
                borderColor: 'rgb(var(--c-danger) / 0.3)',
              }}
            >
              <p style={{ margin: 0, fontSize: 11, fontWeight: 600, letterSpacing: '0.02em', color: 'rgb(var(--c-danger))' }}>
                Intercepted open-block monologue:
              </p>
              <pre
                style={{
                  margin: '6px 0 0',
                  whiteSpace: 'pre-wrap',
                  fontFamily: 'var(--f-mono)',
                  fontSize: 11.5,
                  lineHeight: 1.55,
                  color: 'rgb(var(--c-ink))',
                }}
              >
                {gate.lastReasoningSnippet}
              </pre>
            </div>
          ) : null}

          {isApology ? (
            <div
              className="card"
              style={{
                marginTop: 12,
                maxHeight: 280,
                overflow: 'auto',
                borderRadius: 'var(--r-md)',
                padding: '10px 12px',
                background: 'rgb(var(--c-warn) / 0.05)',
                borderColor: 'rgb(var(--c-warn) / 0.3)',
              }}
            >
              <Markdown content={gate.apologyText ?? ''} />
            </div>
          ) : (
            <div
              className="card"
              style={{
                marginTop: 12,
                maxHeight: 240,
                overflow: 'auto',
                borderRadius: 'var(--r-md)',
                padding: '10px 12px',
                whiteSpace: 'pre-wrap',
                fontFamily: 'var(--f-mono)',
                fontSize: 12,
                lineHeight: 1.5,
                color: 'rgb(var(--c-ink))',
                background: 'rgb(var(--c-warn) / 0.05)',
                borderColor: 'rgb(var(--c-warn) / 0.3)',
              }}
            >
              {gate.noticePreview ?? ''}
            </div>
          )}

          <div style={{ marginTop: 12 }}>
            <label
              htmlFor={`gate-reason-${gate.id}`}
              style={{ display: 'block', fontSize: 11, fontWeight: 500, color: 'var(--muted)' }}
            >
              Reason (optional — sent to the model if declined)
            </label>
            <textarea
              id={`gate-reason-${gate.id}`}
              rows={2}
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              placeholder="Type why you accept or reject (optional)…"
              style={{
                marginTop: 6,
                width: '100%',
                resize: 'vertical',
                borderRadius: 'var(--r-md)',
                border: '1px solid rgb(var(--c-hairline))',
                background: 'rgb(var(--c-canvas))',
                padding: '8px 10px',
                fontSize: 13,
                color: 'rgb(var(--c-ink))',
              }}
            />
          </div>

          {deciding ? (
            <div style={{ marginTop: 12, display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: 'var(--muted)' }} role="status">
              <Loader2 className="ic spin" aria-hidden="true" />
              Sending verdict…
            </div>
          ) : null}
        </>
      )}
    </Modal>
  );
}
