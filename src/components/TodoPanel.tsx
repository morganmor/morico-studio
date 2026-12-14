import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  Download,
  FileText,
  ListTodo,
  Loader2,
  Lock,
  LockOpen,
  Pencil,
  Plus,
  Search,
  ShieldCheck,
  Sparkles,
  Trash2,
  Upload,
  X,
} from './icons';

import {
  evaluateTodoDeliveryProgress,
  extractFileBasename,
  formatContractSpecSummary,
  getTodoContracts,
  getTodoDeliveryRequirements,
  normalizeFilePathForMatch,
  normalizeTodoForceLock,
} from '../../shared/todoContract';
import {
  createTodoApi,
  deleteTodoApi,
  downloadJson,
  exportTodosApi,
  fetchTodos,
  importTodosApi,
  patchTodoApi,
} from '../lib/api';
import type { Todo, TodoContract, TodoDeliveredFile, TodoForceLock } from '../types';
import { useStore } from '../store/useStore';
import {
  EMPTY_CONTRACT_DRAFT,
  TodoContractListEditor,
  contractsToDrafts,
  parseContractDrafts,
  type TodoContractDraft,
} from './TodoContractFields';
import { Modal, cx } from './ui';
import { VirtualWindowList } from './VirtualWindowList';

interface TodoPanelProps {
  open: boolean;
  onClose: () => void;
}

type FilterMode = 'all' | 'open' | 'done';
type DraftTodoKind = 'ordinary' | 'contracted';

const PRIORITIES: Array<{ value: Todo['priority']; label: string }> = [
  { value: 'high', label: 'High' },
  { value: 'medium', label: 'Medium' },
  { value: 'low', label: 'Low' },
];

const WINDOW_ROW_HEIGHT = 26;
const WINDOW_ROW_GAP = 4;
const WINDOW_MAX_HEIGHT = 132;
const SEARCH_SHOW_THRESHOLD = 16;

function renderPriorityChips(
  value: Todo['priority'],
  setValue: (next: Todo['priority']) => void,
) {
  return PRIORITIES.map((entry) => (
    <button
      key={entry.value}
      type="button"
      className={cx('todop-chip', value === entry.value ? 'on' : undefined)}
      aria-pressed={value === entry.value}
      onClick={() => setValue(entry.value)}
    >
      <span
        className="todop-dot"
        style={{ background: `rgb(var(--c-todo-${entry.value}))` }}
        aria-hidden="true"
      />
      {entry.label}
    </button>
  ));
}

const TodoContractsBox = memo(function TodoContractsBox({
  todo,
  contracts,
  deliveredExpectedSet,
  onEditContracts,
}: {
  todo: Todo;
  contracts: TodoContract[];
  deliveredExpectedSet?: ReadonlySet<string>;
  onEditContracts: (todo: Todo) => void;
}) {
  const [query, setQuery] = useState('');
  const trimmed = query.trim().toLowerCase();

  const filtered = useMemo(() => {
    if (!trimmed) return contracts;
    return contracts.filter((item) => item.expectedFile.toLowerCase().includes(trimmed));
  }, [contracts, trimmed]);

  const handleOpen = useCallback(() => onEditContracts(todo), [onEditContracts, todo]);
  const getKey = useCallback((item: TodoContract, idx: number) => `${item.expectedFile}-${idx}`, []);

  const renderContractRow = useCallback(
    (item: TodoContract) => {
      const summary = formatContractSpecSummary(item);
      const isDelivered = Boolean(deliveredExpectedSet?.has(item.expectedFile));
      return (
        <button
          type="button"
          className={cx('todop-vrow contract', isDelivered && 'is-delivered')}
          title={isDelivered ? `${summary} — Delivered` : summary}
          onClick={handleOpen}
        >
          {isDelivered ? (
            <Check className="ic" style={{ width: 10, height: 10, color: 'rgb(var(--c-ok))', flexShrink: 0 }} aria-hidden="true" />
          ) : null}
          <span className="todop-vrow-text">{summary}</span>
        </button>
      );
    },
    [deliveredExpectedSet, handleOpen],
  );

  return (
    <div className="todop-scope-box" style={{ width: '100%' }}>
      <div className="todop-scope-head">
        <button
          type="button"
          className="todop-badge contract"
          title="Multiple hidden contracts (click to edit or add more)"
          onClick={handleOpen}
          style={{ flexShrink: 0 }}
        >
          <FileText className="ic" style={{ width: 11, height: 11, flexShrink: 0 }} aria-hidden="true" />
          <span style={{ fontVariantNumeric: 'tabular-nums' }}>
            Contracts ({trimmed ? `${filtered.length}/${contracts.length}` : contracts.length})
          </span>
        </button>
        {contracts.length >= SEARCH_SHOW_THRESHOLD ? (
          <div className="todop-vsearch">
            <Search className="ic" style={{ width: 11, height: 11, color: 'var(--faint)', flexShrink: 0 }} aria-hidden="true" />
            <input
              type="text"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Filter…"
              aria-label="Filter contracted files"
            />
            {query ? (
              <button
                type="button"
                className="todop-vsearch-clear"
                aria-label="Clear filter"
                onClick={() => setQuery('')}
              >
                <X className="ic" style={{ width: 10, height: 10 }} aria-hidden="true" />
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
      {filtered.length === 0 ? (
        <span style={{ fontSize: 10.5, color: 'var(--faint)', padding: '4px 2px' }}>
          No contracts match &ldquo;{query.trim()}&rdquo;.
        </span>
      ) : (
        <VirtualWindowList
          items={filtered}
          itemHeight={WINDOW_ROW_HEIGHT}
          gap={WINDOW_ROW_GAP}
          maxHeight={WINDOW_MAX_HEIGHT}
          overscan={5}
          windowThreshold={12}
          className="todop-vlist panel-scroll"
          ariaLabel="Contracted files"
          getKey={getKey}
          renderItem={renderContractRow}
        />
      )}
    </div>
  );
});

const TodoScopeBox = memo(function TodoScopeBox({
  todo,
  scopeFiles,
  deliveredExpectedSet,
  label = 'Approved scope',
  onRemoveScopeFile,
}: {
  todo: Todo;
  scopeFiles: string[];
  deliveredExpectedSet?: ReadonlySet<string>;
  label?: string;
  onRemoveScopeFile: (todo: Todo, file: string) => void;
}) {
  const [query, setQuery] = useState('');
  const trimmed = query.trim().toLowerCase();

  const filtered = useMemo(() => {
    if (!trimmed) return scopeFiles;
    return scopeFiles.filter((file) => file.toLowerCase().includes(trimmed));
  }, [scopeFiles, trimmed]);

  const getKey = useCallback((scopeFile: string) => scopeFile, []);

  const renderScopeRow = useCallback(
    (scopeFile: string) => {
      const isDelivered = Boolean(deliveredExpectedSet?.has(scopeFile));
      return (
        <span
          className={cx('todop-vrow forced', isDelivered && 'is-delivered')}
          title={
            isDelivered
              ? `Delivered scope file — click × to remove "${scopeFile}"`
              : `Approved scope file — click × to remove "${scopeFile}"`
          }
        >
          {isDelivered ? (
            <Check className="ic" style={{ width: 10, height: 10, color: 'rgb(var(--c-ok))', flexShrink: 0 }} aria-hidden="true" />
          ) : null}
          <span className="todop-vrow-text">{scopeFile}</span>
          <button
            type="button"
            className="todop-vrow-x"
            aria-label={`Remove scope file ${scopeFile}`}
            onClick={() => onRemoveScopeFile(todo, scopeFile)}
          >
            <X className="ic" style={{ width: 10, height: 10 }} aria-hidden="true" />
          </button>
        </span>
      );
    },
    [deliveredExpectedSet, onRemoveScopeFile, todo],
  );

  return (
    <div className="todop-scope-box">
      <div className="todop-scope-head">
        <span className="todop-scope-label" style={{ fontVariantNumeric: 'tabular-nums' }}>
          {label} ({trimmed ? `${filtered.length}/${scopeFiles.length}` : scopeFiles.length})
        </span>
        {scopeFiles.length >= SEARCH_SHOW_THRESHOLD ? (
          <div className="todop-vsearch">
            <Search className="ic" style={{ width: 11, height: 11, color: 'var(--faint)', flexShrink: 0 }} aria-hidden="true" />
            <input
              type="text"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Filter…"
              aria-label="Filter approved scope files"
            />
            {query ? (
              <button
                type="button"
                className="todop-vsearch-clear"
                aria-label="Clear filter"
                onClick={() => setQuery('')}
              >
                <X className="ic" style={{ width: 10, height: 10 }} aria-hidden="true" />
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
      {filtered.length === 0 ? (
        <span style={{ fontSize: 10.5, color: 'var(--faint)', padding: '4px 2px' }}>
          No scope files match &ldquo;{query.trim()}&rdquo;.
        </span>
      ) : (
        <VirtualWindowList
          items={filtered}
          itemHeight={WINDOW_ROW_HEIGHT}
          gap={WINDOW_ROW_GAP}
          maxHeight={WINDOW_MAX_HEIGHT}
          overscan={5}
          windowThreshold={12}
          className="todop-vlist panel-scroll"
          ariaLabel="Approved scope files"
          getKey={getKey}
          renderItem={renderScopeRow}
        />
      )}
    </div>
  );
});

const TodoDeliveredBox = memo(function TodoDeliveredBox({
  todo,
  deliveredFiles,
  totalRequired,
  deliveredCount,
  onRemoveDeliveredFile,
}: {
  todo: Todo;
  deliveredFiles: TodoDeliveredFile[];
  totalRequired: number;
  deliveredCount: number;
  onRemoveDeliveredFile: (todo: Todo, file: string) => void;
}) {
  const [query, setQuery] = useState('');
  const trimmed = query.trim().toLowerCase();

  const filtered = useMemo(() => {
    if (!trimmed) return deliveredFiles;
    return deliveredFiles.filter((entry) => entry.file.toLowerCase().includes(trimmed));
  }, [deliveredFiles, trimmed]);

  const getKey = useCallback((entry: TodoDeliveredFile) => entry.file, []);

  const renderDeliveredRow = useCallback(
    (entry: TodoDeliveredFile) => (
      <span
        className="todop-vrow delivered"
        title={`${entry.file} (${entry.lineCount} code lines) — click × to revoke delivery`}
      >
        <Check className="ic" style={{ width: 10, height: 10, flexShrink: 0 }} aria-hidden="true" />
        <span className="todop-vrow-text">{entry.file}</span>
        <span className="todop-vrow-meta">{entry.lineCount}L</span>
        {!todo.done ? (
          <button
            type="button"
            className="todop-vrow-x"
            aria-label={`Revoke delivered file ${entry.file}`}
            onClick={() => onRemoveDeliveredFile(todo, entry.file)}
          >
            <X className="ic" style={{ width: 10, height: 10 }} aria-hidden="true" />
          </button>
        ) : null}
      </span>
    ),
    [onRemoveDeliveredFile, todo],
  );

  const countLabel =
    totalRequired > 0
      ? trimmed
        ? `${filtered.length}/${deliveredFiles.length} · ${deliveredCount}/${totalRequired}`
        : `${deliveredCount}/${totalRequired}`
      : trimmed
        ? `${filtered.length}/${deliveredFiles.length}`
        : String(deliveredFiles.length);

  return (
    <div className="todop-scope-box delivered">
      <div className="todop-scope-head">
        <span className="todop-scope-label" style={{ fontVariantNumeric: 'tabular-nums' }}>
          Delivered ({countLabel})
        </span>
        {deliveredFiles.length >= SEARCH_SHOW_THRESHOLD ? (
          <div className="todop-vsearch">
            <Search className="ic" style={{ width: 11, height: 11, color: 'var(--faint)', flexShrink: 0 }} aria-hidden="true" />
            <input
              type="text"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Filter…"
              aria-label="Filter delivered files"
            />
            {query ? (
              <button
                type="button"
                className="todop-vsearch-clear"
                aria-label="Clear filter"
                onClick={() => setQuery('')}
              >
                <X className="ic" style={{ width: 10, height: 10 }} aria-hidden="true" />
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
      {filtered.length === 0 ? (
        <span style={{ fontSize: 10.5, color: 'var(--faint)', padding: '4px 2px' }}>
          No delivered files match &ldquo;{query.trim()}&rdquo;.
        </span>
      ) : (
        <VirtualWindowList
          items={filtered}
          itemHeight={WINDOW_ROW_HEIGHT}
          gap={WINDOW_ROW_GAP}
          maxHeight={WINDOW_MAX_HEIGHT}
          overscan={5}
          windowThreshold={12}
          className="todop-vlist panel-scroll"
          ariaLabel="Delivered files"
          getKey={getKey}
          renderItem={renderDeliveredRow}
        />
      )}
    </div>
  );
});

const TodoRowItem = memo(function TodoRowItem({
  todo,
  confirmDelete,
  onToggleDone,
  onStartEdit,
  onRemove,
  onOpenForceModal,
  onDisableForceLock,
  onRemoveScopeFile,
  onRemoveDeliveredFile,
  onOpenContractModal,
}: {
  todo: Todo;
  confirmDelete: boolean;
  onToggleDone: (todo: Todo, done: boolean) => void;
  onStartEdit: (todo: Todo) => void;
  onRemove: (todoId: string) => void;
  onOpenForceModal: (todo: Todo) => void;
  onDisableForceLock: (todo: Todo) => void;
  onRemoveScopeFile: (todo: Todo, file: string) => void;
  onRemoveDeliveredFile: (todo: Todo, file: string) => void;
  onOpenContractModal: (todo: Todo) => void;
}) {
  const todoContracts = useMemo(() => getTodoContracts(todo), [todo]);
  const isForced = !todo.done && Boolean(todo.forceLock?.active && todo.forceLock.expectedFile);
  const scopeFiles = todo.forceLock?.scopeFiles ?? [];
  const deliveredFiles = todo.deliveredFiles ?? [];
  const deliveryRequirements = useMemo(() => getTodoDeliveryRequirements(todo), [todo]);
  const deliveryProgress = useMemo(
    () => evaluateTodoDeliveryProgress(deliveryRequirements, deliveredFiles),
    [deliveryRequirements, deliveredFiles],
  );
  const deliveredExpectedSet = useMemo(() => {
    const set = new Set<string>(deliveryProgress.deliveredExpectedFiles);
    for (const entry of deliveryProgress.deliveredRequirements) {
      set.add(entry.delivered.file);
    }
    return set;
  }, [deliveryProgress.deliveredExpectedFiles, deliveryProgress.deliveredRequirements]);
  const isUserOrigin = todo.createdBy === 'user';

  return (
    <li className="todop-row">
      <button
        type="button"
        className={cx('todop-cb', todo.done ? 'done' : undefined)}
        aria-label={todo.done ? `Reopen: ${todo.text}` : `Complete: ${todo.text}`}
        aria-pressed={todo.done}
        onClick={() => onToggleDone(todo, !todo.done)}
      >
        <Check className="ic" style={{ width: 12, height: 12 }} aria-hidden="true" />
      </button>
      <div style={{ minWidth: 0, flex: 1 }}>
        <button
          type="button"
          className="todop-text"
          onClick={() => onStartEdit(todo)}
          style={{
            display: 'block',
            width: '100%',
            fontSize: 12.5,
            color: todo.done ? 'var(--faint)' : 'rgb(var(--c-ink))',
            textDecoration: todo.done ? 'line-through' : undefined,
          }}
        >
          {todo.text}
        </button>
        {todo.notes ? (
          <p style={{ margin: '2px 0 0', fontSize: 11.5, lineHeight: 1.5, color: 'var(--muted)', overflowWrap: 'break-word' }}>
            {todo.notes}
          </p>
        ) : null}

        <div className="todop-meta">
          <span className={cx('todop-badge', isUserOrigin ? 'user' : undefined)}>
            {isUserOrigin ? 'User' : 'Agent'}
          </span>
          {deliveryRequirements.length > 0 ? (
            <span
              className={cx(
                'todop-badge',
                deliveryProgress.allDelivered ? 'delivered' : 'delivery-pending',
              )}
              style={{ fontVariantNumeric: 'tabular-nums' }}
              title="Required files delivered to this todo via agent__todo_delivery"
            >
              <Check className="ic" style={{ width: 11, height: 11, flexShrink: 0 }} aria-hidden="true" />
              Delivered {deliveryProgress.deliveredCount}/{deliveryProgress.totalRequired}
            </span>
          ) : null}
          {todoContracts.length === 1 ? (
            <button
              type="button"
              className="todop-badge contract"
              title="Hidden contract (click to edit, add more, or remove)"
              onClick={() => onOpenContractModal(todo)}
            >
              <FileText className="ic" style={{ width: 11, height: 11, flexShrink: 0 }} aria-hidden="true" />
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                Contract: {formatContractSpecSummary(todoContracts[0])}
              </span>
            </button>
          ) : todoContracts.length > 1 ? (
            <TodoContractsBox
              todo={todo}
              contracts={todoContracts}
              deliveredExpectedSet={deliveredExpectedSet}
              onEditContracts={onOpenContractModal}
            />
          ) : null}
          {isForced ? (
            <span className="todop-badge forced">
              <Lock className="ic" style={{ width: 11, height: 11, flexShrink: 0 }} aria-hidden="true" />
              FORCED: {todo.forceLock!.expectedFile}
            </span>
          ) : null}
          {isForced && scopeFiles.length > 0 ? (
            <TodoScopeBox
              todo={todo}
              scopeFiles={scopeFiles}
              deliveredExpectedSet={deliveredExpectedSet}
              onRemoveScopeFile={onRemoveScopeFile}
            />
          ) : null}
          {deliveredFiles.length > 0 ? (
            <TodoDeliveredBox
              todo={todo}
              deliveredFiles={deliveredFiles}
              totalRequired={deliveryProgress.totalRequired}
              deliveredCount={deliveryProgress.deliveredCount}
              onRemoveDeliveredFile={onRemoveDeliveredFile}
            />
          ) : null}
          {todo.lastSubmission ? (
            <span className="todop-badge">
              Last: {todo.lastSubmission.files && todo.lastSubmission.files.length > 1 ? `${todo.lastSubmission.files.length} files` : todo.lastSubmission.file} ({todo.lastSubmission.lineCount} code · {todo.lastSubmission.verdict})
            </span>
          ) : null}
        </div>

        {!todo.done ? (
          <div className="todop-controls">
            <button
              type="button"
              role="switch"
              aria-checked={isForced}
              className={cx('todop-switch', isForced ? 'on' : undefined)}
              onClick={() => {
                if (isForced) onDisableForceLock(todo);
                else onOpenForceModal(todo);
              }}
            >
              <span className="todop-switch-track" aria-hidden="true">
                <span className="todop-switch-thumb" />
              </span>
              Force this Todo
            </button>
            <button
              type="button"
              className="todop-chip"
              style={{ fontSize: 11, padding: '2px 8px' }}
              onClick={() => onOpenContractModal(todo)}
            >
              <ShieldCheck className="ic" style={{ width: 11, height: 11 }} aria-hidden="true" />
              {todoContracts.length > 1
                ? `Edit Contracts (${todoContracts.length})`
                : todoContracts.length === 1
                  ? 'Edit Contract'
                  : '+ Hidden Contract'}
            </button>
          </div>
        ) : null}
      </div>
      <span
        className="todop-dot"
        style={{ background: `rgb(var(--c-todo-${todo.priority}))`, marginTop: 6 }}
        aria-label={`${todo.priority} priority`}
      />
      <button
        type="button"
        className={cx('todop-act', confirmDelete ? 'danger' : undefined)}
        aria-label="Delete todo"
        onClick={() => onRemove(todo.id)}
      >
        <Trash2 className="ic" style={{ width: 15, height: 15 }} aria-hidden="true" />
      </button>
    </li>
  );
});

const ForceTodoModal = memo(function ForceTodoModal({
  todo,
  sessionId,
  onClose,
  onSaved,
  onErrorNotice,
}: {
  todo: Todo;
  sessionId: string | undefined;
  onClose: () => void;
  onSaved: (fresh: Todo) => void;
  onErrorNotice: (detail: string) => void;
}) {
  const modalContracts = useMemo(() => getTodoContracts(todo), [todo]);
  const [fileInput, setFileInput] = useState(
    () => todo.forceLock?.expectedFile ?? modalContracts[0]?.expectedFile ?? '',
  );
  const [includeContractScope, setIncludeContractScope] = useState(() => modalContracts.length > 1);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const submit = async () => {
    if (!sessionId) return;
    const baseScopeSet = new Set(todo.forceLock?.scopeFiles ?? []);
    const baseScope = [...baseScopeSet];
    if (includeContractScope && modalContracts.length > 1) {
      for (const entry of modalContracts) {
        if (!baseScopeSet.has(entry.expectedFile)) {
          baseScopeSet.add(entry.expectedFile);
          baseScope.push(entry.expectedFile);
        }
      }
    }
    let normalized: TodoForceLock | null;
    try {
      normalized = normalizeTodoForceLock({
        active: true,
        expectedFile: fileInput,
        scopeFiles: baseScope,
      });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Enter a valid target file name.');
      return;
    }
    if (!normalized) {
      setError('Target file name is required.');
      return;
    }
    setError(null);
    setSaving(true);
    try {
      const fresh = await patchTodoApi(sessionId, todo.id, { forceLock: normalized });
      onSaved(fresh);
      onClose();
    } catch (cause) {
      const detail = cause instanceof Error ? cause.message : 'Failed to activate Force lock.';
      setError(detail);
      onErrorNotice(detail);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open
      onClose={() => {
        if (!saving) onClose();
      }}
      title="Force this Todo"
      description={`Todo: ${todo.text}`}
      footer={
        <>
          <button type="button" className="btn ghost sm" onClick={onClose} disabled={saving}>
            Cancel
          </button>
          <button
            type="button"
            className="btn danger sm"
            onClick={() => void submit()}
            disabled={saving || !fileInput.trim()}
          >
            {saving ? <Loader2 className="ic spin" aria-hidden="true" /> : <Lock className="ic" aria-hidden="true" />}
            Activate Force Lock
          </button>
        </>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <p style={{ margin: 0, fontSize: 12.5, lineHeight: 1.5, color: 'var(--muted)' }}>
          Enter the exact target file name or relative path. Immediately upon activation (real-time on the server),
          ALL edit, write, delete, rename, move, and patch tools targeting any other file will be rejected;
          shell tools (shell_run, shell_background, shell_wait) require explicit user Accept/Decline approval.
          Read tools remain usable as normal.
        </p>
        <div>
          <label
            htmlFor="force-todo-file-input"
            style={{ display: 'block', fontSize: 11.5, fontWeight: 500, color: 'rgb(var(--c-ink))', marginBottom: 4 }}
          >
            Desired File Name / Path *
          </label>
          <input
            id="force-todo-file-input"
            type="text"
            value={fileInput}
            onChange={(event) => {
              setFileInput(event.target.value);
              if (error) setError(null);
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                void submit();
              }
            }}
            placeholder="e.g. living_entity.rs or src/entity/living_entity.rs"
            className="field"
            style={{ width: '100%', fontSize: 13, fontFamily: 'var(--f-mono)' }}
          />
        </div>
        {modalContracts.length > 1 ? (
          <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'rgb(var(--c-ink))', cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={includeContractScope}
              onChange={(event) => setIncludeContractScope(event.target.checked)}
            />
            Include all {modalContracts.length} contracted files in Force Lock write scope
          </label>
        ) : null}
        {error ? (
          <p role="alert" style={{ margin: 0, fontSize: 12, color: 'rgb(var(--c-danger))' }}>
            {error}
          </p>
        ) : null}
      </div>
    </Modal>
  );
});

/**
 * Isolated modal component so editing/adding manual contracts on a todo with
 * hundreds of contracts and 1,000+ scope files never re-renders TodoPanel.
 */
const TodoContractModal = memo(function TodoContractModal({
  todo,
  sessionId,
  onClose,
  onSaved,
  onErrorNotice,
}: {
  todo: Todo;
  sessionId: string | undefined;
  onClose: () => void;
  onSaved: (fresh: Todo) => void;
  onErrorNotice: (detail: string) => void;
}) {
  const existingContractsCount = useMemo(() => getTodoContracts(todo).length, [todo]);
  const [drafts, setDrafts] = useState<TodoContractDraft[]>(() =>
    contractsToDrafts(todo.contracts, todo.contract),
  );
  const [syncForceScope, setSyncForceScope] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  // O(N + M) set-based scope diff (replaces O(N * M) nested matchesExpectedFile loop).
  const scopeFilesToImport = useMemo(() => {
    if (!todo.forceLock?.active) return undefined;
    const candidates = [todo.forceLock.expectedFile, ...(todo.forceLock.scopeFiles ?? [])];
    if (candidates.length === 0) return undefined;

    const expectedPaths = new Set<string>();
    const expectedBasenames = new Set<string>();
    for (const draft of drafts) {
      const norm = normalizeFilePathForMatch(draft.expectedFile);
      if (!norm) continue;
      if (norm.includes('/')) expectedPaths.add(norm);
      else expectedBasenames.add(norm);
    }

    const out: string[] = [];
    for (const file of candidates) {
      const norm = normalizeFilePathForMatch(file);
      if (!norm) continue;
      if (expectedBasenames.has(extractFileBasename(norm)) || expectedPaths.has(norm)) continue;
      let matched = false;
      if (expectedPaths.size > 0) {
        let slashIdx = norm.indexOf('/');
        while (slashIdx >= 0) {
          if (expectedPaths.has(norm.slice(slashIdx + 1))) {
            matched = true;
            break;
          }
          slashIdx = norm.indexOf('/', slashIdx + 1);
        }
      }
      if (!matched) out.push(file);
    }
    return out;
  }, [todo.forceLock, drafts]);

  const handleDraftsChange = useCallback((next: TodoContractDraft[]) => {
    setDrafts(next);
    setError((prev) => (prev ? null : prev));
  }, []);

  const save = async () => {
    if (!sessionId) return;
    const parsed = parseContractDrafts(drafts);
    if (!parsed.ok) {
      setError(parsed.error);
      return;
    }
    let nextForceLock: TodoForceLock | undefined;
    if (syncForceScope && todo.forceLock?.active && todo.forceLock.expectedFile) {
      const mergedSet = new Set(todo.forceLock.scopeFiles ?? []);
      const mergedScope = [...mergedSet];
      for (const entry of parsed.contracts) {
        if (!mergedSet.has(entry.expectedFile)) {
          mergedSet.add(entry.expectedFile);
          mergedScope.push(entry.expectedFile);
        }
      }
      nextForceLock =
        normalizeTodoForceLock({
          active: true,
          expectedFile: todo.forceLock.expectedFile,
          scopeFiles: mergedScope,
        }) ?? undefined;
    }
    setError(null);
    setSaving(true);
    try {
      const fresh = await patchTodoApi(sessionId, todo.id, {
        contracts: parsed.contracts,
        ...(nextForceLock ? { forceLock: nextForceLock } : {}),
      });
      onSaved(fresh);
      onClose();
    } catch (cause) {
      const detail = cause instanceof Error ? cause.message : 'Failed to save contracts.';
      setError(detail);
      onErrorNotice(detail);
    } finally {
      setSaving(false);
    }
  };

  const removeAll = async () => {
    if (!sessionId) return;
    setError(null);
    setSaving(true);
    try {
      const fresh = await patchTodoApi(sessionId, todo.id, { contracts: null, contract: null });
      onSaved(fresh);
      onClose();
    } catch (cause) {
      const detail = cause instanceof Error ? cause.message : 'Failed to remove contracts.';
      setError(detail);
      onErrorNotice(detail);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open
      onClose={() => {
        if (!saving) onClose();
      }}
      title={existingContractsCount > 0 ? 'Edit Hidden Contracts' : 'Attach Hidden Contracts'}
      description={`${todo.createdBy === 'user' ? 'User' : 'Agent'} todo: ${todo.text}`}
      footer={
        <>
          {existingContractsCount > 0 ? (
            <button
              type="button"
              className="btn danger sm"
              style={{ marginRight: 'auto' }}
              onClick={() => void removeAll()}
              disabled={saving}
            >
              Remove All
            </button>
          ) : null}
          <button type="button" className="btn ghost sm" onClick={onClose} disabled={saving}>
            Cancel
          </button>
          <button
            type="button"
            className="btn primary sm"
            onClick={() => void save()}
            disabled={saving}
          >
            {saving ? <Loader2 className="ic spin" aria-hidden="true" /> : <Check className="ic" aria-hidden="true" />}
            Save {drafts.length > 1 ? `Contracts (${drafts.length})` : 'Contract'}
          </button>
        </>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <p style={{ margin: 0, fontSize: 12.5, lineHeight: 1.5, color: 'var(--muted)' }}>
          Unwritten contract(s) enforced in real time on the server. Add one or many files — the model must deliver
          and pass every contracted file before this todo can complete. Use Bulk Add or From Scope to contract many files at once.
        </p>
        <TodoContractListEditor
          drafts={drafts}
          onChange={handleDraftsChange}
          idPrefix="modal-todo-contract"
          error={error}
          scopeFilesToImport={scopeFilesToImport}
        />
        {todo.forceLock?.active ? (
          <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'rgb(var(--c-ink))', cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={syncForceScope}
              onChange={(event) => setSyncForceScope(event.target.checked)}
            />
            Also add contracted files into this todo&apos;s Force Lock write scope
          </label>
        ) : null}
      </div>
    </Modal>
  );
});

export function TodoPanel({ open, onClose }: TodoPanelProps) {
  const conversation = useStore((state) => state.activeConversation());
  const setConversationTodos = useStore((state) => state.setConversationTodos);
  const showNotice = useStore((state) => state.showNotice);

  const [loading, setLoading] = useState(false);
  const [draft, setDraft] = useState('');
  const [draftPriority, setDraftPriority] = useState<Todo['priority']>('medium');
  const [draftNotes, setDraftNotes] = useState('');
  const [notesOpen, setNotesOpen] = useState(false);
  const [draftKind, setDraftKind] = useState<DraftTodoKind>('ordinary');
  const [draftContracts, setDraftContracts] = useState<TodoContractDraft[]>([{ ...EMPTY_CONTRACT_DRAFT }]);
  const [draftForceOnCreate, setDraftForceOnCreate] = useState(false);
  const [draftError, setDraftError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editText, setEditText] = useState('');
  const [editPriority, setEditPriority] = useState<Todo['priority']>('medium');
  const [editNotes, setEditNotes] = useState('');

  const [filter, setFilter] = useState<FilterMode>('all');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [forceBannerOpen, setForceBannerOpen] = useState(false);

  const [forceModalTodo, setForceModalTodo] = useState<Todo | null>(null);
  const [contractModalTodo, setContractModalTodo] = useState<Todo | null>(null);

  const rootRef = useRef<HTMLElement>(null);
  const importInputRef = useRef<HTMLInputElement>(null);

  const sessionId = conversation?.id;
  const allTodos = useMemo(() => conversation?.todos ?? [], [conversation?.todos]);
  const allTodosRef = useRef(allTodos);
  allTodosRef.current = allTodos;

  // Swept todos (end-of-turn cleanup) stay in todos.json but leave the panel.
  const todos = useMemo(() => allTodos.filter((todo) => !todo.sweptAt), [allTodos]);
  const activeForcedTodos = useMemo(
    () => todos.filter((todo) => !todo.done && todo.forceLock?.active && todo.forceLock.expectedFile),
    [todos],
  );
  const doneCount = useMemo(() => todos.filter((todo) => todo.done).length, [todos]);
  const openCount = todos.length - doneCount;
  const percent = todos.length ? Math.round((doneCount / todos.length) * 100) : 0;
  const visible = useMemo(
    () =>
      todos.filter((todo) =>
        filter === 'all' ? true : filter === 'open' ? !todo.done : todo.done,
      ),
    [todos, filter],
  );

  const replaceTodoInStore = useCallback(
    (fresh: Todo) => {
      if (!sessionId) return;
      setConversationTodos(
        sessionId,
        allTodosRef.current.map((entry) => (entry.id === fresh.id ? fresh : entry)),
      );
    },
    [sessionId, setConversationTodos],
  );

  const notifyUpdateError = useCallback(
    (detail: string) => {
      showNotice('todo.updateFailed', undefined, { detail });
    },
    [showNotice],
  );

  const handleExportTodos = async () => {
    if (!sessionId) return;
    try {
      const bundle = await exportTodosApi(sessionId);
      downloadJson(`todos-${sessionId}.json`, bundle);
    } catch (cause) {
      showNotice('todo.updateFailed', undefined, cause instanceof Error ? { detail: cause.message } : undefined);
    }
  };

  const handleImportTodos = async (file: File) => {
    if (!sessionId) return;
    try {
      const parsed = JSON.parse(await file.text()) as unknown;
      const next = await importTodosApi(sessionId, parsed, 'merge');
      setConversationTodos(sessionId, next);
    } catch (cause) {
      showNotice('todo.addFailed', undefined, cause instanceof Error ? { detail: cause.message } : undefined);
    }
  };

  useEffect(() => {
    if (!open || !sessionId) return;
    let cancelled = false;
    setLoading(true);
    fetchTodos(sessionId)
      .then((fresh) => {
        if (!cancelled) setConversationTodos(sessionId, fresh);
      })
      .catch((cause) => {
        if (!cancelled) {
          showNotice('todo.loadFailed', undefined, cause instanceof Error ? { detail: cause.message } : undefined);
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, sessionId, setConversationTodos, showNotice]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (forceModalTodo || contractModalTodo) return;
      const target = event.target as Element | null;
      if (!target) return;
      if (rootRef.current?.contains(target)) return;
      if (target.closest('[data-plus-item], [role="dialog"], .modal, .modal-backdrop')) return;
      onClose();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [open, onClose, forceModalTodo, contractModalTodo]);

  const toggleDone = useCallback(
    (todo: Todo, done: boolean) => {
      if (!sessionId) return;
      void (async () => {
        try {
          const fresh = await patchTodoApi(sessionId, todo.id, { done });
          replaceTodoInStore(fresh);
        } catch (cause) {
          showNotice('todo.updateFailed', undefined, cause instanceof Error ? { detail: cause.message } : undefined);
        }
      })();
    },
    [sessionId, replaceTodoInStore, showNotice],
  );

  const startEdit = useCallback((todo: Todo) => {
    setEditingId(todo.id);
    setEditText(todo.text);
    setEditPriority(todo.priority);
    setEditNotes(todo.notes ?? '');
  }, []);

  const confirmDeleteRef = useRef(confirmDeleteId);
  confirmDeleteRef.current = confirmDeleteId;

  const remove = useCallback(
    (todoId: string) => {
      if (!sessionId) return;
      if (confirmDeleteRef.current !== todoId) {
        setConfirmDeleteId(todoId);
        return;
      }
      setConfirmDeleteId(null);
      void (async () => {
        try {
          await deleteTodoApi(sessionId, todoId);
          setConversationTodos(
            sessionId,
            allTodosRef.current.filter((entry) => entry.id !== todoId),
          );
        } catch (cause) {
          showNotice('todo.deleteFailed', undefined, cause instanceof Error ? { detail: cause.message } : undefined);
        }
      })();
    },
    [sessionId, setConversationTodos, showNotice],
  );

  const openForceModal = useCallback((todo: Todo) => {
    setForceModalTodo(todo);
  }, []);

  const disableForceLock = useCallback(
    (todo: Todo) => {
      if (!sessionId) return;
      void (async () => {
        try {
          const fresh = await patchTodoApi(sessionId, todo.id, { forceLock: null });
          replaceTodoInStore(fresh);
        } catch (cause) {
          showNotice('todo.updateFailed', undefined, cause instanceof Error ? { detail: cause.message } : undefined);
        }
      })();
    },
    [sessionId, replaceTodoInStore, showNotice],
  );

  // User-side removal of one approved scope file (agent additions go through the gate, not here).
  const removeScopeFile = useCallback(
    (todo: Todo, file: string) => {
      if (!sessionId || !todo.forceLock) return;
      void (async () => {
        try {
          const fresh = await patchTodoApi(sessionId, todo.id, {
            forceLock: {
              active: true,
              expectedFile: todo.forceLock!.expectedFile,
              scopeFiles: (todo.forceLock!.scopeFiles ?? []).filter((entry) => entry !== file),
            },
          });
          replaceTodoInStore(fresh);
        } catch (cause) {
          showNotice('todo.updateFailed', undefined, cause instanceof Error ? { detail: cause.message } : undefined);
        }
      })();
    },
    [sessionId, replaceTodoInStore, showNotice],
  );

  const removeDeliveredFile = useCallback(
    (todo: Todo, file: string) => {
      if (!sessionId || !todo.deliveredFiles) return;
      void (async () => {
        try {
          const remaining = todo.deliveredFiles!.filter((entry) => entry.file !== file);
          const fresh = await patchTodoApi(sessionId, todo.id, {
            deliveredFiles: remaining.length > 0 ? remaining : null,
          });
          replaceTodoInStore(fresh);
        } catch (cause) {
          showNotice('todo.updateFailed', undefined, cause instanceof Error ? { detail: cause.message } : undefined);
        }
      })();
    },
    [sessionId, replaceTodoInStore, showNotice],
  );

  const openContractModal = useCallback((todo: Todo) => {
    setContractModalTodo(todo);
  }, []);

  const closeForceModal = useCallback(() => setForceModalTodo(null), []);
  const closeContractModal = useCallback(() => setContractModalTodo(null), []);

  const handleDraftContractsChange = useCallback((next: TodoContractDraft[]) => {
    setDraftContracts(next);
    setDraftError((prev) => (prev ? null : prev));
  }, []);

  if (!open) return null;

  const add = async () => {
    const text = draft.trim();
    if (!sessionId || !text) return;

    let contracts: TodoContract[] | undefined;
    let forceLock: TodoForceLock | undefined;
    if (draftKind === 'contracted') {
      const parsed = parseContractDrafts(draftContracts);
      if (!parsed.ok) {
        setDraftError(parsed.error);
        return;
      }
      contracts = parsed.contracts;
      if (draftForceOnCreate) {
        forceLock = {
          active: true,
          expectedFile: contracts[0].expectedFile,
          scopeFiles: contracts.slice(1).map((entry) => entry.expectedFile),
        };
      }
    }

    setDraftError(null);
    setAdding(true);
    try {
      const todo = await createTodoApi(sessionId, {
        text,
        priority: draftPriority,
        notes: draftNotes.trim() || undefined,
        contracts,
        forceLock,
      });
      setConversationTodos(sessionId, [...allTodosRef.current, todo]);
      setDraft('');
      setDraftNotes('');
      setDraftPriority('medium');
      setDraftKind('ordinary');
      setDraftContracts([{ ...EMPTY_CONTRACT_DRAFT }]);
      setDraftForceOnCreate(false);
      if (filter === 'done') setFilter('all');
    } catch (cause) {
      const detail = cause instanceof Error ? cause.message : undefined;
      setDraftError(detail ?? 'Could not create todo.');
      showNotice('todo.addFailed', undefined, detail ? { detail } : undefined);
    } finally {
      setAdding(false);
    }
  };

  const saveEdit = async () => {
    if (!sessionId || !editingId) return;
    const text = editText.trim();
    if (!text) return;
    try {
      const fresh = await patchTodoApi(sessionId, editingId, {
        text,
        priority: editPriority,
        notes: editNotes.trim() || undefined,
      });
      replaceTodoInStore(fresh);
      setEditingId(null);
    } catch (cause) {
      showNotice('todo.updateFailed', undefined, cause instanceof Error ? { detail: cause.message } : undefined);
    }
  };

  return (
    <>
      <aside
        ref={rootRef}
        aria-label="Todos"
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
        <header style={{ flexShrink: 0, display: 'flex', alignItems: 'center', gap: 8, padding: '14px 16px 0' }}>
          <ListTodo className="ic" style={{ width: 20, height: 20, color: 'rgb(var(--c-accent))' }} aria-hidden="true" />
          <div style={{ minWidth: 0, flex: 1 }}>
            <h2 style={{ margin: 0, fontSize: 15, fontWeight: 600, lineHeight: 1.2, color: 'rgb(var(--c-ink))' }}>Todos</h2>
            <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>
              {sessionId
                ? todos.length
                  ? `${doneCount} of ${todos.length} done`
                  : 'Nothing planned yet'
                : 'Open a chat first'}
            </div>
          </div>
          {loading ? <Loader2 className="ic spin" style={{ color: 'var(--faint)' }} aria-hidden="true" /> : null}
          {sessionId ? (
            <>
              <button type="button" className="ib sm" title="Import todos.json" aria-label="Import todos" onClick={() => importInputRef.current?.click()}>
                <Upload className="ic" aria-hidden="true" />
              </button>
              <button type="button" className="ib sm" title="Export todos.json" aria-label="Export todos" onClick={() => void handleExportTodos()}>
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
                  if (file) void handleImportTodos(file);
                }}
              />
            </>
          ) : null}
          <button type="button" className="ib" aria-label="Close todos panel" onClick={onClose}>
            <X className="ic" aria-hidden="true" />
          </button>
        </header>

        <div style={{ flexShrink: 0, padding: '12px 16px 0' }}>
          <div className="todop-bar" role="progressbar" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100}>
            <div style={{ width: `${percent}%` }} />
          </div>
        </div>

        {activeForcedTodos.length > 0 ? (
          <div className="todop-force">
            <button
              type="button"
              className="todop-force-head"
              aria-expanded={forceBannerOpen}
              onClick={() => setForceBannerOpen((value) => !value)}
            >
              <Lock className="ic" style={{ width: 13, height: 13 }} aria-hidden="true" />
              <span style={{ whiteSpace: 'nowrap' }}>Live Force Lock</span>
              <span className="todop-force-count">{activeForcedTodos.length}</span>
              <span className="todop-force-sub">write/edit restricted</span>
              <ChevronDown className="ic chev" aria-hidden="true" />
            </button>
            {forceBannerOpen ? (
              <div className="todop-force-list thin-scroll">
                {activeForcedTodos.map((forced) => (
                  <div key={forced.id} className="todop-force-row" style={{ flexWrap: 'wrap' }}>
                    <code style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'rgb(var(--c-ink))' }}>
                      {forced.forceLock!.expectedFile}
                    </code>
                    <button
                      type="button"
                      className="btn ghost xs"
                      onClick={() => disableForceLock(forced)}
                    >
                      <LockOpen className="ic" style={{ width: 12, height: 12 }} aria-hidden="true" />
                      Unlock
                    </button>
                    {(forced.forceLock!.scopeFiles ?? []).length > 0 ? (
                      <TodoScopeBox
                        todo={forced}
                        scopeFiles={forced.forceLock!.scopeFiles ?? []}
                        label="Scope"
                        onRemoveScopeFile={removeScopeFile}
                      />
                    ) : null}
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}

        {/* Full User Todo Creation Form (Ordinary or Contracted) */}
        <div
          className="thin-scroll"
          style={{
            flexShrink: 0,
            maxHeight: '42vh',
            overflowY: 'auto',
            overscrollBehavior: 'contain',
            margin: '10px 16px 0',
            padding: 10,
            borderRadius: 'var(--r-md)',
            border: '1px solid rgb(var(--c-line))',
            background: 'rgb(var(--c-elev) / 0.35)',
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
          }}
        >
          <div style={{ display: 'flex', gap: 8 }}>
            <input
              value={draft}
              onChange={(event) => {
                setDraft(event.target.value);
                if (draftError) setDraftError(null);
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey && draftKind === 'ordinary') {
                  event.preventDefault();
                  void add();
                }
              }}
              placeholder={draftKind === 'contracted' ? 'Contracted todo title (e.g. Port LivingEntity.java)' : 'Add a todo and press Enter'}
              aria-label="New todo text"
              className="field"
              style={{ flex: 1, fontSize: 12.5 }}
            />
            <button type="button" className="btn primary sm" onClick={() => void add()} disabled={!sessionId || adding || !draft.trim()}>
              {adding ? <Loader2 className="ic spin" aria-hidden="true" /> : <Plus className="ic" aria-hidden="true" />}
              Add
            </button>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
            {renderPriorityChips(draftPriority, setDraftPriority)}
            <span style={{ flex: 1 }} />
            <button
              type="button"
              className={cx('todop-chip', draftKind === 'ordinary' ? 'on' : undefined)}
              aria-pressed={draftKind === 'ordinary'}
              onClick={() => {
                setDraftKind('ordinary');
                setDraftError(null);
              }}
            >
              Ordinary
            </button>
            <button
              type="button"
              className={cx('todop-chip', draftKind === 'contracted' ? 'on' : undefined)}
              aria-pressed={draftKind === 'contracted'}
              onClick={() => {
                setDraftKind('contracted');
                setDraftError(null);
              }}
            >
              <ShieldCheck className="ic" style={{ width: 12, height: 12 }} aria-hidden="true" />
              Contracted
            </button>
            <button
              type="button"
              className={cx('todop-chip', notesOpen ? 'on' : undefined)}
              aria-pressed={notesOpen}
              onClick={() => setNotesOpen((value) => !value)}
            >
              <Pencil className="ic" style={{ width: 12, height: 12 }} aria-hidden="true" />
              Note
            </button>
          </div>

          {notesOpen ? (
            <textarea
              value={draftNotes}
              onChange={(event) => setDraftNotes(event.target.value)}
              placeholder="Todo details / acceptance notes (visible to model)"
              aria-label="New todo notes"
              rows={2}
              className="field"
              style={{ width: '100%', fontSize: 12, resize: 'vertical' }}
            />
          ) : null}

          {draftKind === 'contracted' ? (
            <div
              style={{
                padding: 8,
                borderRadius: 'var(--r-md)',
                border: '1px solid rgb(var(--c-warn) / 0.35)',
                background: 'rgb(var(--c-warn) / 0.06)',
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
              }}
            >
              <div style={{ fontSize: 11, color: 'rgb(var(--c-warn))', fontWeight: 500 }}>
                Hidden Contract(s) — add 1 or many files; model is NOT told until it tries to complete lazily; user Accept/Decline required.
              </div>
              <TodoContractListEditor
                drafts={draftContracts}
                onChange={handleDraftContractsChange}
                idPrefix="new-todo-contract"
                error={draftError}
                compact
              />
              <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11.5, color: 'rgb(var(--c-ink))', cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={draftForceOnCreate}
                  onChange={(event) => setDraftForceOnCreate(event.target.checked)}
                />
                {draftContracts.length > 1
                  ? 'Activate "Force this Todo" write lock immediately on all contracted files'
                  : 'Activate "Force this Todo" write lock immediately on this file'}
              </label>
            </div>
          ) : draftError ? (
            <p role="alert" style={{ margin: 0, fontSize: 11.5, color: 'rgb(var(--c-danger))' }}>
              {draftError}
            </p>
          ) : null}
        </div>

        <div style={{ flexShrink: 0, padding: '10px 16px 4px' }}>
          <div className="todop-seg" role="tablist">
            {(['all', 'open', 'done'] as FilterMode[]).map((mode) => (
              <button
                key={mode}
                type="button"
                role="tab"
                aria-selected={filter === mode}
                className={filter === mode ? 'on' : undefined}
                onClick={() => setFilter(mode)}
              >
                {mode === 'all' ? 'All' : mode === 'open' ? 'Open' : 'Done'}
                {' '}
                <span style={{ opacity: 0.6 }}>{mode === 'all' ? todos.length : mode === 'open' ? openCount : doneCount}</span>
              </button>
            ))}
          </div>
        </div>

        <div className="panel-scroll" style={{ minHeight: 0, flex: 1, overflowY: 'auto', overscrollBehavior: 'contain', padding: '4px 12px 16px 16px' }}>
          {!sessionId ? (
            <p className="todop-empty" style={{ padding: '28px 8px', fontSize: 12.5 }}>
              Todos belong to a conversation — open or start a chat first.
            </p>
          ) : visible.length === 0 ? (
            <div className="todop-empty">
              <Sparkles className="ic" style={{ width: 24, height: 24, color: 'var(--faint)' }} aria-hidden="true" />
              <div style={{ fontWeight: 500, color: 'rgb(var(--c-ink))', marginTop: 6 }}>
                {filter === 'done' ? 'Nothing finished yet' : 'Start your first todo'}
              </div>
              <div style={{ fontSize: 12, marginTop: 2 }}>
                {filter === 'done'
                  ? 'Completed todos will show up here.'
                  : 'Create an ordinary or contracted todo above, or let the agent add them.'}
              </div>
            </div>
          ) : (
            <ul style={{ margin: 0, padding: 0, listStyle: 'none' }}>
              {visible.map((todo) => {
                if (editingId === todo.id) {
                  return (
                    <li key={todo.id} style={{ borderBottom: '1px solid rgb(var(--c-line) / 0.6)', padding: '10px 4px' }}>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                        <input
                          value={editText}
                          onChange={(event) => setEditText(event.target.value)}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter' && !event.shiftKey) {
                              event.preventDefault();
                              void saveEdit();
                            }
                            if (event.key === 'Escape') setEditingId(null);
                          }}
                          aria-label="Todo text"
                          className="field"
                          style={{ fontSize: 12.5 }}
                        />
                        <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
                          {renderPriorityChips(editPriority, setEditPriority)}
                          <span style={{ flex: 1 }} />
                          <button type="button" className="btn ghost sm" onClick={() => setEditingId(null)}>
                            Cancel
                          </button>
                          <button
                            type="button"
                            className="btn primary sm"
                            onClick={() => void saveEdit()}
                            disabled={!editText.trim()}
                          >
                            <Check className="ic" aria-hidden="true" />
                            Save
                          </button>
                        </div>
                        <textarea
                          value={editNotes}
                          onChange={(event) => setEditNotes(event.target.value)}
                          placeholder="Notes (optional)"
                          aria-label="Todo notes"
                          rows={2}
                          className="field"
                          style={{ fontSize: 11.5, resize: 'vertical' }}
                        />
                      </div>
                    </li>
                  );
                }

                return (
                  <TodoRowItem
                    key={todo.id}
                    todo={todo}
                    confirmDelete={confirmDeleteId === todo.id}
                    onToggleDone={toggleDone}
                    onStartEdit={startEdit}
                    onRemove={remove}
                    onOpenForceModal={openForceModal}
                    onDisableForceLock={disableForceLock}
                    onRemoveScopeFile={removeScopeFile}
                    onRemoveDeliveredFile={removeDeliveredFile}
                    onOpenContractModal={openContractModal}
                  />
                );
              })}
            </ul>
          )}
          {confirmDeleteId && visible.some((todo) => todo.id === confirmDeleteId) ? (
            <p style={{ margin: '8px 4px 0', fontSize: 10.5, color: 'rgb(var(--c-warn))' }}>Click the trash again to confirm.</p>
          ) : null}
        </div>
      </aside>

      {forceModalTodo ? (
        <ForceTodoModal
          key={forceModalTodo.id}
          todo={forceModalTodo}
          sessionId={sessionId}
          onClose={closeForceModal}
          onSaved={replaceTodoInStore}
          onErrorNotice={notifyUpdateError}
        />
      ) : null}

      {contractModalTodo ? (
        <TodoContractModal
          key={contractModalTodo.id}
          todo={contractModalTodo}
          sessionId={sessionId}
          onClose={closeContractModal}
          onSaved={replaceTodoInStore}
          onErrorNotice={notifyUpdateError}
        />
      ) : null}
    </>
  );
}
