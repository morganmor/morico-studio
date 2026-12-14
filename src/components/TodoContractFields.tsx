import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  getTodoContracts,
  matchesExpectedFile,
  normalizeFilePathForMatch,
  normalizeTodoContract,
  normalizeTodoContracts,
  type TodoContract,
} from '../../shared/todoContract';
import { Check, Plus, Search, X } from './icons';
import { cx } from './ui';
import { VirtualWindowList, type VirtualScrollTarget } from './VirtualWindowList';

export function renderPathWithBreaks(text: string): ReactNode {
  const parts = text.split(/([\\/])/);
  if (parts.length <= 1) return text;
  return parts.map((part, index) => (
    <Fragment key={index}>
      {part}
      {part === '/' || part === '\\' ? <wbr /> : null}
    </Fragment>
  ));
}

export interface TodoContractDraft {
  expectedFile: string;
  minLines: string;
  maxLines: string;
}

export const EMPTY_CONTRACT_DRAFT: TodoContractDraft = {
  expectedFile: '',
  minLines: '',
  maxLines: '',
};

export function contractToDraft(contract?: TodoContract | null): TodoContractDraft {
  return {
    expectedFile: contract?.expectedFile ?? '',
    minLines: contract?.minLines != null ? String(contract.minLines) : '',
    maxLines: contract?.maxLines != null ? String(contract.maxLines) : '',
  };
}

export function contractsToDrafts(
  contracts?: TodoContract[] | null,
  fallback?: TodoContract | null,
): TodoContractDraft[] {
  const list = getTodoContracts({ contracts, contract: fallback });
  if (list.length === 0) return [{ ...EMPTY_CONTRACT_DRAFT }];
  return list.map((item) => contractToDraft(item));
}

export function parseContractDraft(
  draft: TodoContractDraft,
): { ok: true; contract: TodoContract } | { ok: false; error: string } {
  try {
    const contract = normalizeTodoContract({
      expectedFile: draft.expectedFile,
      minLines: draft.minLines.trim() === '' ? null : draft.minLines,
      maxLines: draft.maxLines.trim() === '' ? null : draft.maxLines,
    });
    if (!contract) {
      return { ok: false, error: 'Expected file name is required.' };
    }
    return { ok: true, contract };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'Invalid contract specification.',
    };
  }
}

export function parseContractDrafts(
  drafts: TodoContractDraft[],
): { ok: true; contracts: TodoContract[] } | { ok: false; error: string } {
  if (drafts.length === 0) {
    return { ok: false, error: 'Add at least one file contract.' };
  }
  try {
    const contracts = normalizeTodoContracts(
      drafts.map((draft) => ({
        expectedFile: draft.expectedFile,
        minLines: draft.minLines.trim() === '' ? null : draft.minLines,
        maxLines: draft.maxLines.trim() === '' ? null : draft.maxLines,
      })),
    );
    if (contracts.length === 0) {
      return { ok: false, error: 'Add at least one file contract.' };
    }
    return { ok: true, contracts };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'Invalid contract specifications.',
    };
  }
}

interface TodoContractFieldsProps {
  draft: TodoContractDraft;
  onChange: (next: TodoContractDraft) => void;
  idPrefix: string;
  error?: string | null;
  quickActions?: {
    submittedFile: string;
    submittedBasename: string;
    actualLines: number;
  };
  compact?: boolean;
  fixedLayout?: boolean;
}

export const TodoContractFields = memo(function TodoContractFields({
  draft,
  onChange,
  idPrefix,
  error,
  quickActions,
  compact = false,
  fixedLayout = false,
}: TodoContractFieldsProps) {
  const fontSize = compact || fixedLayout ? 12 : 12.5;
  const labelStyle = {
    display: 'block',
    fontSize: 11,
    fontWeight: 500,
    lineHeight: '15px',
    color: 'var(--muted)',
    marginBottom: fixedLayout ? 3 : 4,
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
  } as const;

  const normalizedDraftFile = quickActions ? normalizeFilePathForMatch(draft.expectedFile) : '';
  const pathMatched = Boolean(
    quickActions && normalizedDraftFile === normalizeFilePathForMatch(quickActions.submittedFile),
  );
  const basenameMatched = Boolean(
    quickActions && normalizedDraftFile === normalizeFilePathForMatch(quickActions.submittedBasename),
  );

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: fixedLayout ? 6 : compact ? 8 : 10, minWidth: 0 }}>
      <div style={{ minWidth: 0 }}>
        <label htmlFor={`${idPrefix}-file`} style={labelStyle}>
          Expected File Name / Path *
        </label>
        <input
          id={`${idPrefix}-file`}
          type="text"
          value={draft.expectedFile}
          onChange={(event) => onChange({ ...draft, expectedFile: event.target.value })}
          placeholder="e.g. living_entity.rs or src/entity/living_entity.rs"
          className="field"
          style={{ width: '100%', minWidth: 0, fontSize, fontFamily: 'var(--f-mono)' }}
        />
        {quickActions ? (
          <div className="tc-quick-list">
            <button
              type="button"
              className={cx('tc-quick-btn', pathMatched && 'on')}
              onClick={() => onChange({ ...draft, expectedFile: quickActions.submittedFile })}
              title={quickActions.submittedFile}
            >
              <span className="tc-quick-k">Use path</span>
              <span className="tc-quick-v">{renderPathWithBreaks(quickActions.submittedFile)}</span>
              {pathMatched ? (
                <Check className="ic" style={{ width: 12, height: 12, color: 'rgb(var(--c-accent))', marginTop: 1 }} aria-hidden="true" />
              ) : null}
            </button>
            {quickActions.submittedBasename !== quickActions.submittedFile ? (
              <button
                type="button"
                className={cx('tc-quick-btn', basenameMatched && 'on')}
                onClick={() => onChange({ ...draft, expectedFile: quickActions.submittedBasename })}
                title={quickActions.submittedBasename}
              >
                <span className="tc-quick-k">Use name</span>
                <span className="tc-quick-v">{renderPathWithBreaks(quickActions.submittedBasename)}</span>
                {basenameMatched ? (
                  <Check className="ic" style={{ width: 12, height: 12, color: 'rgb(var(--c-accent))', marginTop: 1 }} aria-hidden="true" />
                ) : null}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)', gap: 8 }}>
        <div style={{ minWidth: 0 }}>
          <label htmlFor={`${idPrefix}-min`} style={labelStyle}>
            Minimum Code Lines (optional)
          </label>
          <input
            id={`${idPrefix}-min`}
            type="number"
            min={0}
            step={1}
            value={draft.minLines}
            onChange={(event) => onChange({ ...draft, minLines: event.target.value })}
            placeholder="No minimum"
            className="field"
            style={{ width: '100%', minWidth: 0, fontSize }}
          />
        </div>
        <div style={{ minWidth: 0 }}>
          <label htmlFor={`${idPrefix}-max`} style={labelStyle}>
            Maximum Code Lines (optional)
          </label>
          <input
            id={`${idPrefix}-max`}
            type="number"
            min={0}
            step={1}
            value={draft.maxLines}
            onChange={(event) => onChange({ ...draft, maxLines: event.target.value })}
            placeholder="No maximum"
            className="field"
            style={{ width: '100%', minWidth: 0, fontSize }}
          />
        </div>
      </div>

      {quickActions ? (
        <button
          type="button"
          className="tc-quick-btn"
          onClick={() => {
            const currentMin = draft.minLines.trim() ? Number(draft.minLines) : null;
            const currentMax = draft.maxLines.trim() ? Number(draft.maxLines) : null;
            onChange({
              expectedFile: quickActions.submittedFile,
              minLines:
                currentMin !== null && Number.isFinite(currentMin) && currentMin > quickActions.actualLines
                  ? String(quickActions.actualLines)
                  : draft.minLines,
              maxLines:
                currentMax !== null && Number.isFinite(currentMax) && currentMax < quickActions.actualLines
                  ? String(quickActions.actualLines)
                  : draft.maxLines,
            });
          }}
        >
          <span className="tc-quick-k">Fit contract</span>
          <span className="tc-quick-v" style={{ fontFamily: 'var(--f)' }}>
            Match path &amp; clamp bounds to submitted file ({quickActions.actualLines} code lines)
          </span>
        </button>
      ) : null}

      {error ? (
        <p role="alert" style={{ margin: 0, fontSize: 11.5, color: 'rgb(var(--c-danger))' }}>
          {error}
        </p>
      ) : null}
    </div>
  );
});

export interface TodoContractListSubmittedFile {
  submittedFile: string;
  submittedBasename: string;
  actualLines: number;
}

interface TodoContractListEditorProps {
  drafts: TodoContractDraft[];
  onChange: (next: TodoContractDraft[]) => void;
  idPrefix: string;
  error?: string | null;
  compact?: boolean;
  submittedFiles?: TodoContractListSubmittedFile[];
  scopeFilesToImport?: string[];
}

function splitBulkPaths(raw: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(/[\r\n,]+/)) {
    const normalized = normalizeFilePathForMatch(part);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

interface IndexedContractDraft {
  draft: TodoContractDraft;
  index: number;
}

interface ContractDraftCardProps {
  draft: TodoContractDraft;
  index: number;
  showCardChrome: boolean;
  idPrefix: string;
  compact: boolean;
  fixedLayout: boolean;
  matchedSubmitted?: TodoContractListSubmittedFile;
  onUpdateAt: (index: number, next: TodoContractDraft) => void;
  onRemoveAt: (index: number) => void;
}

const ContractDraftCard = memo(function ContractDraftCard({
  draft,
  index,
  showCardChrome,
  idPrefix,
  compact,
  fixedLayout,
  matchedSubmitted,
  onUpdateAt,
  onRemoveAt,
}: ContractDraftCardProps) {
  const handleChange = useCallback(
    (next: TodoContractDraft) => onUpdateAt(index, next),
    [index, onUpdateAt],
  );
  const handleRemove = useCallback(() => onRemoveAt(index), [index, onRemoveAt]);

  return (
    <div
      className={showCardChrome ? 'todop-contract-card' : undefined}
      style={
        showCardChrome
          ? fixedLayout
            ? { height: '100%' }
            : undefined
          : { display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0 }
      }
    >
      {showCardChrome ? (
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, height: 20 }}>
          <span
            style={{
              fontSize: 10.5,
              fontWeight: 600,
              color: 'var(--faint)',
              textTransform: 'uppercase',
              letterSpacing: '0.04em',
              fontVariantNumeric: 'tabular-nums',
            }}
          >
            Contract #{index + 1}
          </span>
          <button
            type="button"
            className="btn ghost xs"
            style={{ padding: '1px 5px', height: 20 }}
            aria-label={`Remove contract #${index + 1}`}
            onClick={handleRemove}
          >
            <X className="ic" style={{ width: 11, height: 11 }} aria-hidden="true" />
            Remove
          </button>
        </div>
      ) : null}
      <TodoContractFields
        draft={draft}
        onChange={handleChange}
        idPrefix={`${idPrefix}-${index}`}
        quickActions={matchedSubmitted}
        compact={compact}
        fixedLayout={fixedLayout}
      />
    </div>
  );
});

const CONTRACT_WINDOW_THRESHOLD = 10;
const CONTRACT_CARD_HEIGHT = 148;
const CONTRACT_CARD_WITH_SUBMITTED_HEIGHT = 232;

export function TodoContractListEditor({
  drafts,
  onChange,
  idPrefix,
  error,
  compact = false,
  submittedFiles,
  scopeFilesToImport,
}: TodoContractListEditorProps) {
  const [bulkOpen, setBulkOpen] = useState(false);
  const [bulkPaths, setBulkPaths] = useState('');
  const [bulkMinLines, setBulkMinLines] = useState('');
  const [bulkMaxLines, setBulkMaxLines] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [scrollTarget, setScrollTarget] = useState<VirtualScrollTarget | null>(null);
  const pendingFocusIndexRef = useRef<number | null>(null);

  const draftsRef = useRef(drafts);
  draftsRef.current = drafts;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  const newBulkFiles = useMemo(() => {
    if (!bulkOpen || !bulkPaths.trim()) return [];
    const bulkCandidates = splitBulkPaths(bulkPaths);
    if (bulkCandidates.length === 0) return [];
    const existingKeys = new Set<string>();
    for (const d of drafts) {
      const norm = normalizeFilePathForMatch(d.expectedFile);
      if (norm) existingKeys.add(norm);
    }
    return bulkCandidates.filter((file) => !existingKeys.has(file));
  }, [bulkOpen, bulkPaths, drafts]);

  const submittedLookup = useMemo(() => {
    if (!submittedFiles || submittedFiles.length === 0) return null;
    const byNorm = new Map<string, TodoContractListSubmittedFile>();
    const byBase = new Map<string, TodoContractListSubmittedFile>();
    for (const sub of submittedFiles) {
      const norm = normalizeFilePathForMatch(sub.submittedFile);
      if (norm && !byNorm.has(norm)) byNorm.set(norm, sub);
      const base = normalizeFilePathForMatch(sub.submittedBasename);
      if (base && !byBase.has(base)) byBase.set(base, sub);
    }
    return { byNorm, byBase, list: submittedFiles };
  }, [submittedFiles]);

  const trimmedQuery = searchQuery.trim().toLowerCase();
  const indexedEntries = useMemo<IndexedContractDraft[]>(() => {
    if (!trimmedQuery) {
      return drafts.map((draft, index) => ({ draft, index }));
    }
    const filtered: IndexedContractDraft[] = [];
    for (let index = 0; index < drafts.length; index += 1) {
      const draft = drafts[index];
      if (
        draft.expectedFile === '' ||
        draft.expectedFile.toLowerCase().includes(trimmedQuery) ||
        `#${index + 1}`.includes(trimmedQuery)
      ) {
        filtered.push({ draft, index });
      }
    }
    return filtered;
  }, [drafts, trimmedQuery]);

  useEffect(() => {
    const focusIdx = pendingFocusIndexRef.current;
    if (focusIdx === null) return;
    pendingFocusIndexRef.current = null;
    const frame = window.requestAnimationFrame(() => {
      const input = document.getElementById(`${idPrefix}-${focusIdx}-file`) as HTMLInputElement | null;
      input?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [scrollTarget, idPrefix]);

  const addSingleContract = useCallback(() => {
    const nextIdx = draftsRef.current.length;
    setSearchQuery('');
    onChangeRef.current([...draftsRef.current, { ...EMPTY_CONTRACT_DRAFT }]);
    pendingFocusIndexRef.current = nextIdx;
    setScrollTarget({ index: nextIdx, token: Date.now() });
  }, []);

  const removeContractAt = useCallback((index: number) => {
    const current = draftsRef.current;
    if (current.length <= 1) {
      onChangeRef.current([{ ...EMPTY_CONTRACT_DRAFT }]);
      return;
    }
    onChangeRef.current(current.filter((_, i) => i !== index));
  }, []);

  const updateContractAt = useCallback((index: number, next: TodoContractDraft) => {
    const current = draftsRef.current;
    if (index < 0 || index >= current.length) return;
    const copy = current.slice();
    copy[index] = next;
    onChangeRef.current(copy);
  }, []);

  const applyBulkAdd = () => {
    if (newBulkFiles.length === 0) return;
    const preserved = drafts.filter((d) => d.expectedFile.trim() !== '');
    const appended: TodoContractDraft[] = newBulkFiles.map((file) => ({
      expectedFile: file,
      minLines: bulkMinLines.trim(),
      maxLines: bulkMaxLines.trim(),
    }));
    const next = [...preserved, ...appended];
    setSearchQuery('');
    onChange(next);
    setBulkPaths('');
    setBulkMinLines('');
    setBulkMaxLines('');
    setBulkOpen(false);
    setScrollTarget({ index: next.length - 1, token: Date.now() });
  };

  const openScopeImport = () => {
    if (!scopeFilesToImport || scopeFilesToImport.length === 0) return;
    setBulkPaths(scopeFilesToImport.join('\n'));
    setBulkOpen(true);
  };

  const fitAllSubmitted = () => {
    if (!submittedFiles || submittedFiles.length === 0) return;
    const nextDrafts: TodoContractDraft[] = submittedFiles.map((sub, idx) => {
      const existing =
        drafts.find((d) => d.expectedFile.trim() && matchesExpectedFile(sub.submittedFile, d.expectedFile)) ??
        drafts[idx];
      const currentMin = existing?.minLines.trim() ? Number(existing.minLines) : null;
      const currentMax = existing?.maxLines.trim() ? Number(existing.maxLines) : null;
      return {
        expectedFile: sub.submittedFile,
        minLines:
          currentMin !== null && Number.isFinite(currentMin) && currentMin > sub.actualLines
            ? String(sub.actualLines)
            : (existing?.minLines ?? ''),
        maxLines:
          currentMax !== null && Number.isFinite(currentMax) && currentMax < sub.actualLines
            ? String(sub.actualLines)
            : (existing?.maxLines ?? ''),
      };
    });
    onChange(nextDrafts);
  };

  const showCardChrome = drafts.length > 1;
  const hasSubmitted = Boolean(submittedLookup);
  const fixedLayout = showCardChrome && !hasSubmitted;
  const listMaxHeight = drafts.length > 2 ? (compact ? 250 : 340) : Number.POSITIVE_INFINITY;

  const resolveSubmitted = useCallback(
    (draft: TodoContractDraft, index: number): TodoContractListSubmittedFile | undefined => {
      if (!submittedLookup) return undefined;
      const raw = draft.expectedFile.trim();
      if (raw) {
        const norm = normalizeFilePathForMatch(raw);
        const exact = submittedLookup.byNorm.get(norm) ?? submittedLookup.byBase.get(norm);
        if (exact) return exact;
        const slow = submittedLookup.list.find((sub) => matchesExpectedFile(sub.submittedFile, raw));
        if (slow) return slow;
      }
      return submittedLookup.list.length === 1 ? submittedLookup.list[0] : submittedLookup.list[index];
    },
    [submittedLookup],
  );

  const getEntryKey = useCallback((entry: IndexedContractDraft) => entry.index, []);

  const renderEntry = useCallback(
    (entry: IndexedContractDraft) => (
      <ContractDraftCard
        draft={entry.draft}
        index={entry.index}
        showCardChrome={showCardChrome}
        idPrefix={idPrefix}
        compact={compact}
        fixedLayout={fixedLayout}
        matchedSubmitted={resolveSubmitted(entry.draft, entry.index)}
        onUpdateAt={updateContractAt}
        onRemoveAt={removeContractAt}
      />
    ),
    [showCardChrome, idPrefix, compact, fixedLayout, resolveSubmitted, updateContractAt, removeContractAt],
  );

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: compact ? 8 : 10, minWidth: 0 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
        <span style={{ fontSize: 11, fontWeight: 600, color: 'rgb(var(--c-ink))', fontVariantNumeric: 'tabular-nums' }}>
          Contracts ({drafts.length})
        </span>
        <span style={{ flex: 1 }} />
        {submittedFiles && submittedFiles.length > 1 ? (
          <button
            type="button"
            className="todop-chip"
            style={{ fontSize: 11, padding: '2px 7px' }}
            onClick={fitAllSubmitted}
            title="Align all contracts to the submitted files and clamp bounds"
          >
            Fit all ({submittedFiles.length})
          </button>
        ) : null}
        {scopeFilesToImport && scopeFilesToImport.length > 0 ? (
          <button
            type="button"
            className="todop-chip"
            style={{ fontSize: 11, padding: '2px 7px' }}
            onClick={openScopeImport}
            title="Convert Force Lock scope files into real contracts"
          >
            From Scope (+{scopeFilesToImport.length})
          </button>
        ) : null}
        <button
          type="button"
          className={cx('todop-chip', bulkOpen && 'on')}
          style={{ fontSize: 11, padding: '2px 7px' }}
          onClick={() => setBulkOpen((value) => !value)}
        >
          Bulk Add
        </button>
        <button
          type="button"
          className="todop-chip"
          style={{ fontSize: 11, padding: '2px 7px' }}
          onClick={addSingleContract}
        >
          <Plus className="ic" style={{ width: 11, height: 11 }} aria-hidden="true" />
          Add Contract
        </button>
      </div>

      {drafts.length >= 12 ? (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <div className="todop-vsearch" style={{ height: 28, padding: '0 8px' }}>
            <Search className="ic" style={{ width: 12, height: 12, color: 'var(--faint)', flexShrink: 0 }} aria-hidden="true" />
            <input
              type="text"
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
              placeholder={`Filter ${drafts.length} contracts by path or #index…`}
              aria-label="Filter contracts"
              style={{ fontSize: 11.5 }}
            />
            {searchQuery ? (
              <button
                type="button"
                className="todop-vsearch-clear"
                aria-label="Clear contract filter"
                onClick={() => setSearchQuery('')}
              >
                <X className="ic" style={{ width: 11, height: 11 }} aria-hidden="true" />
              </button>
            ) : null}
          </div>
          {trimmedQuery ? (
            <span style={{ fontSize: 11, color: 'var(--faint)', whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>
              {indexedEntries.length} / {drafts.length}
            </span>
          ) : null}
        </div>
      ) : null}

      {bulkOpen ? (
        <div
          style={{
            padding: 8,
            borderRadius: 'var(--r-md)',
            border: '1px solid rgb(var(--c-accent) / 0.35)',
            background: 'rgb(var(--c-accent) / 0.06)',
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
          }}
        >
          <label
            htmlFor={`${idPrefix}-bulk-paths`}
            style={{ fontSize: 11, fontWeight: 500, color: 'var(--muted)' }}
          >
            Bulk file paths (one per line or comma-separated)
          </label>
          <textarea
            id={`${idPrefix}-bulk-paths`}
            rows={4}
            value={bulkPaths}
            onChange={(event) => setBulkPaths(event.target.value)}
            placeholder={'src/entity/living_entity.rs\nsrc/entity/player.rs\nsrc/world/chunk.rs'}
            className="field"
            style={{ width: '100%', fontSize: 11.5, fontFamily: 'var(--f-mono)', resize: 'vertical' }}
          />
          <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)', gap: 6 }}>
            <input
              type="number"
              min={0}
              step={1}
              value={bulkMinLines}
              onChange={(event) => setBulkMinLines(event.target.value)}
              placeholder="Shared min lines (optional)"
              aria-label="Shared minimum code lines"
              className="field"
              style={{ width: '100%', fontSize: 11.5 }}
            />
            <input
              type="number"
              min={0}
              step={1}
              value={bulkMaxLines}
              onChange={(event) => setBulkMaxLines(event.target.value)}
              placeholder="Shared max lines (optional)"
              aria-label="Shared maximum code lines"
              className="field"
              style={{ width: '100%', fontSize: 11.5 }}
            />
          </div>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 6 }}>
            <button
              type="button"
              className="btn ghost xs"
              onClick={() => setBulkOpen(false)}
            >
              Cancel
            </button>
            <button
              type="button"
              className="btn primary xs"
              onClick={applyBulkAdd}
              disabled={newBulkFiles.length === 0}
            >
              <Plus className="ic" style={{ width: 11, height: 11 }} aria-hidden="true" />
              Add {newBulkFiles.length} contract{newBulkFiles.length === 1 ? '' : 's'}
            </button>
          </div>
        </div>
      ) : null}

      {indexedEntries.length === 0 ? (
        <p style={{ margin: '6px 0', fontSize: 12, color: 'var(--faint)', textAlign: 'center' }}>
          No contracts match &ldquo;{searchQuery.trim()}&rdquo;.
        </p>
      ) : (
        <VirtualWindowList
          items={indexedEntries}
          itemHeight={hasSubmitted ? CONTRACT_CARD_WITH_SUBMITTED_HEIGHT : CONTRACT_CARD_HEIGHT}
          gap={8}
          maxHeight={listMaxHeight}
          overscan={3}
          windowThreshold={CONTRACT_WINDOW_THRESHOLD}
          className="thin-scroll"
          style={{ paddingRight: drafts.length > 2 ? 4 : undefined }}
          ariaLabel="Contract list"
          getKey={getEntryKey}
          renderItem={renderEntry}
          scrollToIndex={scrollTarget}
        />
      )}

      {error ? (
        <p role="alert" style={{ margin: 0, fontSize: 11.5, color: 'rgb(var(--c-danger))' }}>
          {error}
        </p>
      ) : null}
    </div>
  );
}
