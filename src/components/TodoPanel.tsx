import { useEffect, useRef, useState } from 'react';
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
  ShieldCheck,
  Sparkles,
  Trash2,
  Upload,
  X,
} from './icons';

import {
  formatContractSpecSummary,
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
import type { Todo, TodoContract, TodoForceLock } from '../types';
import { useStore } from '../store/useStore';
import {
  TodoContractFields,
  contractToDraft,
  parseContractDraft,
  type TodoContractDraft,
} from './TodoContractFields';
import { Modal, cx } from './ui';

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

const EMPTY_CONTRACT_DRAFT: TodoContractDraft = {
  expectedFile: '',
  minLines: '',
  maxLines: '',
};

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
  const [draftContract, setDraftContract] = useState<TodoContractDraft>(EMPTY_CONTRACT_DRAFT);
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

  // Force this Todo popup modal state (applies to both ordinary & contracted todos)
  const [forceModalTodo, setForceModalTodo] = useState<Todo | null>(null);
  const [forceFileInput, setForceFileInput] = useState('');
  const [forceError, setForceError] = useState<string | null>(null);
  const [forceSaving, setForceSaving] = useState(false);

  // Hidden Contract popup modal state (applies to both model-created & user-created todos)
  const [contractModalTodo, setContractModalTodo] = useState<Todo | null>(null);
  const [contractModalDraft, setContractModalDraft] = useState<TodoContractDraft>(EMPTY_CONTRACT_DRAFT);
  const [contractModalError, setContractModalError] = useState<string | null>(null);
  const [contractSaving, setContractSaving] = useState(false);

  const rootRef = useRef<HTMLElement>(null);
  const importInputRef = useRef<HTMLInputElement>(null);

  const sessionId = conversation?.id;
  // Swept todos (end-of-turn cleanup) stay in todos.json but leave the panel.
  const allTodos = conversation?.todos ?? [];
  const todos = allTodos.filter((todo) => !todo.sweptAt);
  const activeForcedTodos = todos.filter((todo) => !todo.done && todo.forceLock?.active && todo.forceLock.expectedFile);

  const replaceTodoInStore = (fresh: Todo) => {
    if (!sessionId) return;
    setConversationTodos(
      sessionId,
      allTodos.map((entry) => (entry.id === fresh.id ? fresh : entry)),
    );
  };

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

  if (!open) return null;

  const doneCount = todos.filter((todo) => todo.done).length;
  const openCount = todos.length - doneCount;
  const percent = todos.length ? Math.round((doneCount / todos.length) * 100) : 0;
  const visible = todos.filter((todo) =>
    filter === 'all' ? true : filter === 'open' ? !todo.done : todo.done,
  );

  const add = async () => {
    const text = draft.trim();
    if (!sessionId || !text) return;

    let contract: TodoContract | undefined;
    let forceLock: TodoForceLock | undefined;
    if (draftKind === 'contracted') {
      const parsed = parseContractDraft(draftContract);
      if (!parsed.ok) {
        setDraftError(parsed.error);
        return;
      }
      contract = parsed.contract;
      if (draftForceOnCreate) {
        forceLock = { active: true, expectedFile: contract.expectedFile };
      }
    }

    setDraftError(null);
    setAdding(true);
    try {
      const todo = await createTodoApi(sessionId, {
        text,
        priority: draftPriority,
        notes: draftNotes.trim() || undefined,
        contract,
        forceLock,
      });
      setConversationTodos(sessionId, [...allTodos, todo]);
      setDraft('');
      setDraftNotes('');
      setDraftPriority('medium');
      setDraftKind('ordinary');
      setDraftContract(EMPTY_CONTRACT_DRAFT);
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

  const toggleDone = async (todo: Todo, done: boolean) => {
    if (!sessionId) return;
    try {
      const fresh = await patchTodoApi(sessionId, todo.id, { done });
      replaceTodoInStore(fresh);
    } catch (cause) {
      showNotice('todo.updateFailed', undefined, cause instanceof Error ? { detail: cause.message } : undefined);
    }
  };

  const startEdit = (todo: Todo) => {
    setEditingId(todo.id);
    setEditText(todo.text);
    setEditPriority(todo.priority);
    setEditNotes(todo.notes ?? '');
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

  const remove = async (todoId: string) => {
    if (!sessionId) return;
    if (confirmDeleteId !== todoId) {
      setConfirmDeleteId(todoId);
      return;
    }
    setConfirmDeleteId(null);
    try {
      await deleteTodoApi(sessionId, todoId);
      setConversationTodos(sessionId, allTodos.filter((entry) => entry.id !== todoId));
    } catch (cause) {
      showNotice('todo.deleteFailed', undefined, cause instanceof Error ? { detail: cause.message } : undefined);
    }
  };

  const openForceModal = (todo: Todo) => {
    setForceModalTodo(todo);
    setForceFileInput(todo.forceLock?.expectedFile ?? todo.contract?.expectedFile ?? '');
    setForceError(null);
  };

  const disableForceLock = async (todo: Todo) => {
    if (!sessionId) return;
    try {
      const fresh = await patchTodoApi(sessionId, todo.id, { forceLock: null });
      replaceTodoInStore(fresh);
    } catch (cause) {
      showNotice('todo.updateFailed', undefined, cause instanceof Error ? { detail: cause.message } : undefined);
    }
  };

  const submitForceLock = async () => {
    if (!sessionId || !forceModalTodo) return;
    let normalized: TodoForceLock | null;
    try {
      normalized = normalizeTodoForceLock({ active: true, expectedFile: forceFileInput });
    } catch (error) {
      setForceError(error instanceof Error ? error.message : 'Enter a valid target file name.');
      return;
    }
    if (!normalized) {
      setForceError('Target file name is required.');
      return;
    }
    setForceError(null);
    setForceSaving(true);
    try {
      const fresh = await patchTodoApi(sessionId, forceModalTodo.id, { forceLock: normalized });
      replaceTodoInStore(fresh);
      setForceModalTodo(null);
    } catch (cause) {
      const detail = cause instanceof Error ? cause.message : 'Failed to activate Force lock.';
      setForceError(detail);
      showNotice('todo.updateFailed', undefined, { detail });
    } finally {
      setForceSaving(false);
    }
  };

  const openContractModal = (todo: Todo) => {
    setContractModalTodo(todo);
    setContractModalDraft(contractToDraft(todo.contract));
    setContractModalError(null);
  };

  const saveContractModal = async () => {
    if (!sessionId || !contractModalTodo) return;
    const parsed = parseContractDraft(contractModalDraft);
    if (!parsed.ok) {
      setContractModalError(parsed.error);
      return;
    }
    setContractModalError(null);
    setContractSaving(true);
    try {
      const fresh = await patchTodoApi(sessionId, contractModalTodo.id, { contract: parsed.contract });
      replaceTodoInStore(fresh);
      setContractModalTodo(null);
    } catch (cause) {
      const detail = cause instanceof Error ? cause.message : 'Failed to save contract.';
      setContractModalError(detail);
      showNotice('todo.updateFailed', undefined, { detail });
    } finally {
      setContractSaving(false);
    }
  };

  const removeContractModal = async () => {
    if (!sessionId || !contractModalTodo) return;
    setContractModalError(null);
    setContractSaving(true);
    try {
      const fresh = await patchTodoApi(sessionId, contractModalTodo.id, { contract: null });
      replaceTodoInStore(fresh);
      setContractModalTodo(null);
    } catch (cause) {
      const detail = cause instanceof Error ? cause.message : 'Failed to remove contract.';
      setContractModalError(detail);
      showNotice('todo.updateFailed', undefined, { detail });
    } finally {
      setContractSaving(false);
    }
  };

  const priorityChips = (
    value: Todo['priority'],
    setValue: (next: Todo['priority']) => void,
  ) =>
    PRIORITIES.map((entry) => (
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
                  <div key={forced.id} className="todop-force-row">
                    <code style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'rgb(var(--c-ink))' }}>
                      {forced.forceLock!.expectedFile}
                    </code>
                    <button
                      type="button"
                      className="btn ghost xs"
                      onClick={() => void disableForceLock(forced)}
                    >
                      <LockOpen className="ic" style={{ width: 12, height: 12 }} aria-hidden="true" />
                      Unlock
                    </button>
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
            {priorityChips(draftPriority, setDraftPriority)}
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
                Hidden Contract — model is NOT told until it tries to complete lazily; user Accept/Decline required.
              </div>
              <TodoContractFields
                draft={draftContract}
                onChange={(next) => {
                  setDraftContract(next);
                  if (draftError) setDraftError(null);
                }}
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
                Activate &quot;Force this Todo&quot; write lock immediately on this file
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

        <div className="thin-scroll" style={{ minHeight: 0, flex: 1, overflowY: 'auto', overscrollBehavior: 'contain', padding: '4px 16px 16px' }}>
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
                const editing = editingId === todo.id;
                if (editing) {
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
                          {priorityChips(editPriority, setEditPriority)}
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

                const isForced = !todo.done && Boolean(todo.forceLock?.active && todo.forceLock.expectedFile);
                const isUserOrigin = todo.createdBy === 'user';

                return (
                  <li key={todo.id} className="todop-row">
                    <button
                      type="button"
                      className={cx('todop-cb', todo.done ? 'done' : undefined)}
                      aria-label={todo.done ? `Reopen: ${todo.text}` : `Complete: ${todo.text}`}
                      aria-pressed={todo.done}
                      onClick={() => void toggleDone(todo, !todo.done)}
                    >
                      <Check className="ic" style={{ width: 12, height: 12 }} aria-hidden="true" />
                    </button>
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <button
                        type="button"
                        className="todop-text"
                        onClick={() => startEdit(todo)}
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
                        {todo.contract ? (
                          <button
                            type="button"
                            className="todop-badge contract"
                            title="Hidden contract (click to edit or remove)"
                            onClick={() => openContractModal(todo)}
                          >
                            <FileText className="ic" style={{ width: 11, height: 11, flexShrink: 0 }} aria-hidden="true" />
                            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                              Contract: {formatContractSpecSummary(todo.contract)}
                            </span>
                          </button>
                        ) : null}
                        {isForced ? (
                          <span className="todop-badge forced">
                            <Lock className="ic" style={{ width: 11, height: 11, flexShrink: 0 }} aria-hidden="true" />
                            FORCED: {todo.forceLock!.expectedFile}
                          </span>
                        ) : null}
                        {todo.lastSubmission ? (
                          <span className="todop-badge">
                            Last: {todo.lastSubmission.file} ({todo.lastSubmission.lineCount} code · {todo.lastSubmission.verdict})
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
                              if (isForced) void disableForceLock(todo);
                              else openForceModal(todo);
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
                            onClick={() => openContractModal(todo)}
                          >
                            <ShieldCheck className="ic" style={{ width: 11, height: 11 }} aria-hidden="true" />
                            {todo.contract ? 'Edit Contract' : '+ Hidden Contract'}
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
                      className={cx('todop-act', confirmDeleteId === todo.id ? 'danger' : undefined)}
                      aria-label="Delete todo"
                      onClick={() => void remove(todo.id)}
                    >
                      <Trash2 className="ic" style={{ width: 15, height: 15 }} aria-hidden="true" />
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          {confirmDeleteId && visible.some((todo) => todo.id === confirmDeleteId) ? (
            <p style={{ margin: '8px 4px 0', fontSize: 10.5, color: 'rgb(var(--c-warn))' }}>Click the trash again to confirm.</p>
          ) : null}
        </div>
      </aside>

      {/* Force this Todo Popup Form */}
      <Modal
        open={Boolean(forceModalTodo)}
        onClose={() => {
          if (!forceSaving) setForceModalTodo(null);
        }}
        title="Force this Todo"
        description={forceModalTodo ? `Todo: ${forceModalTodo.text}` : undefined}
        footer={
          <>
            <button
              type="button"
              className="btn ghost sm"
              onClick={() => setForceModalTodo(null)}
              disabled={forceSaving}
            >
              Cancel
            </button>
            <button
              type="button"
              className="btn danger sm"
              onClick={() => void submitForceLock()}
              disabled={forceSaving || !forceFileInput.trim()}
            >
              {forceSaving ? <Loader2 className="ic spin" aria-hidden="true" /> : <Lock className="ic" aria-hidden="true" />}
              Activate Force Lock
            </button>
          </>
        }
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <p style={{ margin: 0, fontSize: 12.5, lineHeight: 1.5, color: 'var(--muted)' }}>
            Enter the exact target file name or relative path. Immediately upon activation (real-time on the server),
            ALL edit, write, delete, rename, move, patch, and shell tools targeting any other file will be rejected.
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
              value={forceFileInput}
              onChange={(event) => {
                setForceFileInput(event.target.value);
                if (forceError) setForceError(null);
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  void submitForceLock();
                }
              }}
              placeholder="e.g. living_entity.rs or src/entity/living_entity.rs"
              className="field"
              style={{ width: '100%', fontSize: 13, fontFamily: 'var(--f-mono)' }}
            />
          </div>
          {forceError ? (
            <p role="alert" style={{ margin: 0, fontSize: 12, color: 'rgb(var(--c-danger))' }}>
              {forceError}
            </p>
          ) : null}
        </div>
      </Modal>

      {/* Hidden Contract Popup Form (for both model-created and user-created todos) */}
      <Modal
        open={Boolean(contractModalTodo)}
        onClose={() => {
          if (!contractSaving) setContractModalTodo(null);
        }}
        title={contractModalTodo?.contract ? 'Edit Hidden Contract' : 'Attach Hidden Contract'}
        description={contractModalTodo ? `${contractModalTodo.createdBy === 'user' ? 'User' : 'Agent'} todo: ${contractModalTodo.text}` : undefined}
        footer={
          <>
            {contractModalTodo?.contract ? (
              <button
                type="button"
                className="btn danger sm"
                style={{ marginRight: 'auto' }}
                onClick={() => void removeContractModal()}
                disabled={contractSaving}
              >
                Remove Contract
              </button>
            ) : null}
            <button
              type="button"
              className="btn ghost sm"
              onClick={() => setContractModalTodo(null)}
              disabled={contractSaving}
            >
              Cancel
            </button>
            <button
              type="button"
              className="btn primary sm"
              onClick={() => void saveContractModal()}
              disabled={contractSaving}
            >
              {contractSaving ? <Loader2 className="ic spin" aria-hidden="true" /> : <Check className="ic" aria-hidden="true" />}
              Save Contract
            </button>
          </>
        }
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <p style={{ margin: 0, fontSize: 12.5, lineHeight: 1.5, color: 'var(--muted)' }}>
            Unwritten contract enforced in real time on the server. The model is NOT told about this contract unless
            it tries to lazily mark the todo complete. When the model submits a real file on disk, an Accept/Decline
            review popup opens where you can also adjust these specs inline.
          </p>
          <TodoContractFields
            draft={contractModalDraft}
            onChange={(next) => {
              setContractModalDraft(next);
              if (contractModalError) setContractModalError(null);
            }}
            idPrefix="modal-todo-contract"
            error={contractModalError}
          />
        </div>
      </Modal>
    </>
  );
}
