import { closeSync, existsSync, ftruncateSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

import {
  matchesExpectedFile,
  normalizeFilePathForMatch,
  normalizeTodoContract,
  normalizeTodoContracts,
  normalizeTodoDeliveredFiles,
  normalizeTodoForceLock,
  normalizeScopeFileList,
  type TodoContract,
  type TodoContractSubmission,
  type TodoDeliveredFile,
  type TodoForceLock,
  type TodoOrigin,
} from '../../shared/todoContract.js';
import { chatDirFor } from '../conversationStore.js';
import { detachedTodosDir } from '../paths.js';
import { cleanText, safeSession } from '../textUtil.js';

export type TodoPriority = 'low' | 'medium' | 'high';
export type TodoState = 'pending' | 'in_progress' | 'completed';
export type { TodoContract, TodoContractSubmission, TodoDeliveredFile, TodoForceLock, TodoOrigin };

export interface Todo {
  id: string;
  text: string;
  state: TodoState;
  done: boolean;
  activeForm?: string;
  priority: TodoPriority;
  notes?: string;
  createdBy: TodoOrigin;
  contract?: TodoContract;
  contracts?: TodoContract[];
  forceLock?: TodoForceLock;
  deliveredFiles?: TodoDeliveredFile[];
  lastSubmission?: TodoContractSubmission;
  createdAt: number;
  updatedAt: number;
  sweptAt?: number;
}

interface IncrementalSlot {
  id: string;
  json: string;
  startOffset: number;
  byteLength: number;
}

interface IncrementalFileLayout {
  filePath: string;
  slots: IncrementalSlot[];
  closeOffset: number;
}

const MAX_TEXT = 300;
const MAX_NOTES = 2_000;
const MAX_ACTIVE_FORM = 200;
const MAX_TODOS = 200;

const store = new Map<string, Todo[]>();
const layouts = new Map<string, IncrementalFileLayout>();

function todosFileFor(sessionId: string): string {
  const chatDir = chatDirFor(sessionId);
  if (chatDir) return path.join(chatDir, 'todos.json');
  return path.join(detachedTodosDir, `${safeSession(sessionId)}.json`);
}

function normalizePriority(value: unknown): TodoPriority {
  if (value === 'low' || value === 'medium' || value === 'high') return value;
  return 'medium';
}

function isState(value: unknown): value is TodoState {
  return value === 'pending' || value === 'in_progress' || value === 'completed';
}

function normalizeSubmission(value: unknown): TodoContractSubmission | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const file = typeof raw.file === 'string' ? raw.file.trim() : '';
  const lineCount = typeof raw.lineCount === 'number' && Number.isFinite(raw.lineCount) ? Math.max(0, Math.trunc(raw.lineCount)) : -1;
  const verdict = raw.verdict === 'pending' || raw.verdict === 'accepted' || raw.verdict === 'rejected' ? raw.verdict : null;
  if (!file || lineCount < 0 || !verdict) return undefined;
  const submission: TodoContractSubmission = {
    file,
    lineCount,
    verdict,
    at: typeof raw.at === 'number' && Number.isFinite(raw.at) ? raw.at : Date.now(),
  };
  if (Array.isArray(raw.files)) {
    const files = raw.files
      .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === 'object' && !Array.isArray(entry))
      .map((entry) => {
        const f = typeof entry.file === 'string' ? entry.file.trim() : '';
        const lc = typeof entry.lineCount === 'number' && Number.isFinite(entry.lineCount) ? Math.max(0, Math.trunc(entry.lineCount)) : -1;
        return f && lc >= 0 ? { file: f, lineCount: lc } : null;
      })
      .filter((entry): entry is { file: string; lineCount: number } => entry !== null);
    if (files.length > 0) submission.files = files;
  }
  const reason = cleanText(raw.reason, MAX_NOTES);
  if (reason) submission.reason = reason;
  return submission;
}

function normalizeTodo(value: unknown): Todo | null {
  const raw = value as Partial<Todo> | null;
  if (!raw || typeof raw.id !== 'string' || typeof raw.text !== 'string') return null;
  const state: TodoState = isState(raw.state) ? raw.state : raw.done === true ? 'completed' : 'pending';
  const activeForm = cleanText(raw.activeForm, MAX_ACTIVE_FORM);
  const notes = cleanText(raw.notes, MAX_NOTES);
  const createdBy: TodoOrigin = raw.createdBy === 'user' ? 'user' : 'agent';
  const todo: Todo = {
    id: raw.id,
    text: raw.text,
    state,
    done: state === 'completed',
    priority: normalizePriority(raw.priority),
    createdBy,
    createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : Date.now(),
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : Date.now(),
  };
  if (activeForm) todo.activeForm = activeForm;
  if (notes) todo.notes = notes;
  if (raw.contracts !== undefined && raw.contracts !== null) {
    const contracts = normalizeTodoContracts(raw.contracts);
    if (contracts.length > 0) {
      todo.contracts = contracts;
      todo.contract = contracts[0];
    }
  } else if (raw.contract !== undefined && raw.contract !== null) {
    const contract = normalizeTodoContract(raw.contract);
    if (contract) {
      todo.contract = contract;
      todo.contracts = [contract];
    }
  }
  if (raw.forceLock !== undefined && raw.forceLock !== null && state !== 'completed') {
    const forceLock = normalizeTodoForceLock(raw.forceLock);
    if (forceLock) todo.forceLock = forceLock;
  }
  if (raw.deliveredFiles !== undefined && raw.deliveredFiles !== null) {
    try {
      const delivered = normalizeTodoDeliveredFiles(raw.deliveredFiles);
      if (delivered.length > 0) todo.deliveredFiles = delivered;
    } catch {
    }
  }
  const submission = normalizeSubmission(raw.lastSubmission);
  if (submission) todo.lastSubmission = submission;
  if (typeof raw.sweptAt === 'number') todo.sweptAt = raw.sweptAt;
  return todo;
}

function buildLayout(filePath: string, items: Todo[]): { layout: IncrementalFileLayout; encodedItems: string[] } {
  const slots: IncrementalSlot[] = [];
  const encodedItems: string[] = [];
  let offset = 1; // right after opening '['
  for (let i = 0; i < items.length; i += 1) {
    if (i > 0) offset += 1; // comma
    const json = JSON.stringify(items[i]);
    const byteLength = Buffer.byteLength(json, 'utf8');
    slots.push({ id: items[i].id, json, startOffset: offset, byteLength });
    encodedItems.push(json);
    offset += byteLength;
  }
  return {
    layout: { filePath, slots, closeOffset: offset },
    encodedItems,
  };
}

function loadSession(sessionId: string): Todo[] {
  const cached = store.get(sessionId);
  if (cached) return cached;
  const todos: Todo[] = [];
  const file = todosFileFor(sessionId);
  if (!existsSync(file)) {
    store.set(sessionId, todos);
    return todos;
  }
  let rawText: string;
  try {
    rawText = readFileSync(file, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      store.set(sessionId, todos);
      return todos;
    }
    const msg = error instanceof Error ? error.message : String(error);
    console.error(`[todos] Failed to read "${file}": ${msg}`);
    throw new Error(`Failed to read todos file "${file}": ${msg}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error(`[todos] Corrupt JSON in "${file}": ${msg}`);
    throw new Error(`Corrupt todos JSON in "${file}": ${msg}`);
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`Invalid todos file "${file}": expected a JSON array.`);
  }
  for (const entry of parsed) {
    const todo = normalizeTodo(entry);
    if (todo) todos.push(todo);
  }
  const { layout, encodedItems } = buildLayout(file, todos);
  if (rawText === `[${encodedItems.join(',')}]\n`) {
    layouts.set(sessionId, layout);
  }
  store.set(sessionId, todos);
  return todos;
}

function persistSession(sessionId: string): void {
  const file = todosFileFor(sessionId);
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    const current = store.get(sessionId) ?? [];
    const prevLayout = layouts.get(sessionId);
    const { layout: nextLayout, encodedItems } = buildLayout(file, current);

    if (!prevLayout || prevLayout.filePath !== file || !existsSync(file)) {
      const buf = Buffer.from(`[${encodedItems.join(',')}]\n`, 'utf8');
      const fd = openSync(file, 'w');
      try {
        writeSync(fd, buf, 0, buf.length, 0);
      } finally {
        closeSync(fd);
      }
      layouts.set(sessionId, nextLayout);
      return;
    }

    const prevSlots = prevLayout.slots;
    const minLen = Math.min(prevSlots.length, nextLayout.slots.length);
    let firstDiff = 0;
    while (
      firstDiff < minLen &&
      prevSlots[firstDiff].json === nextLayout.slots[firstDiff].json &&
      prevSlots[firstDiff].startOffset === nextLayout.slots[firstDiff].startOffset
    ) {
      firstDiff += 1;
    }

    if (firstDiff === prevSlots.length && firstDiff === nextLayout.slots.length) {
      return;
    }

    let writeOffset: number;
    let payloadStr: string;
    if (firstDiff === nextLayout.slots.length) {
      // Pure tail truncation (items from firstDiff..end were removed)
      writeOffset = firstDiff === 0 ? 1 : prevSlots[firstDiff - 1].startOffset + prevSlots[firstDiff - 1].byteLength;
      payloadStr = ']\n';
    } else if (firstDiff === prevSlots.length) {
      // Pure tail append (items from firstDiff..end were added)
      writeOffset = prevLayout.closeOffset;
      const prefixComma = firstDiff > 0 ? ',' : '';
      payloadStr = `${prefixComma}${encodedItems.slice(firstDiff).join(',')}]\n`;
    } else {
      // Partial suffix update starting at firstDiff's exact byte offset
      writeOffset = prevSlots[firstDiff].startOffset;
      payloadStr = `${encodedItems.slice(firstDiff).join(',')}]\n`;
    }

    const buf = Buffer.from(payloadStr, 'utf8');
    const fd = openSync(file, 'r+');
    try {
      writeSync(fd, buf, 0, buf.length, writeOffset);
      ftruncateSync(fd, writeOffset + buf.length);
    } finally {
      closeSync(fd);
    }
    layouts.set(sessionId, nextLayout);
  } catch (error) {
    layouts.delete(sessionId);
    const msg = error instanceof Error ? error.message : String(error);
    console.error(`[todos] Failed to persist "${file}": ${msg}`);
    throw new Error(`Failed to persist todos to "${file}": ${msg}`);
  }
}

export function exportTodosBundle(sessionId: string): {
  kind: 'moriko-todos-export';
  version: 1;
  exportedAt: string;
  sourceSessionId: string;
  todos: Todo[];
} {
  return {
    kind: 'moriko-todos-export',
    version: 1,
    exportedAt: new Date().toISOString(),
    sourceSessionId: sessionId,
    todos: listTodos(sessionId),
  };
}

export function importTodos(
  sessionId: string,
  payload: unknown,
  mode: 'replace' | 'merge' = 'replace',
): Todo[] {
  const rawList = Array.isArray(payload)
    ? payload
    : payload && typeof payload === 'object' && Array.isArray((payload as { todos?: unknown }).todos)
      ? ((payload as { todos: unknown[] }).todos)
      : [];
  const incoming: Todo[] = [];
  for (const item of rawList) {
    const normalized = normalizeTodo({
      ...(item && typeof item === 'object' ? (item as Record<string, unknown>) : {}),
      id:
        item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string' && (item as { id: string }).id
          ? (item as { id: string }).id
          : randomUUID().slice(0, 8),
    });
    if (normalized) incoming.push(normalized);
  }
  const existing = mode === 'merge' ? loadSession(sessionId) : [];
  const byId = new Map<string, Todo>();
  for (const t of existing) byId.set(t.id, t);
  for (const t of incoming) byId.set(t.id, t);
  const merged = [...byId.values()].slice(0, MAX_TODOS);
  store.set(sessionId, merged);
  persistSession(sessionId);
  return listTodos(sessionId);
}

const PRIORITY_ORDER: Record<TodoPriority, number> = { high: 0, medium: 1, low: 2 };
const STATE_ORDER: Record<TodoState, number> = { in_progress: 0, pending: 1, completed: 2 };

export function listTodos(sessionId: string): Todo[] {
  const todos = [...loadSession(sessionId)];
  todos.sort((a, b) => {
    const sd = STATE_ORDER[a.state] - STATE_ORDER[b.state];
    if (sd !== 0) return sd;
    const pd = PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority];
    if (pd !== 0) return pd;
    return a.createdAt - b.createdAt;
  });
  return todos;
}

export function getTodoById(sessionId: string, todoId: string): Todo | undefined {
  return loadSession(sessionId).find((entry) => entry.id === todoId);
}

export function listActiveForcedTodos(
  sessionId: string | undefined,
): Array<{ todoId: string; todoText: string; expectedFile: string; scopeFiles: string[] }> {
  if (!sessionId) return [];
  const forced: Array<{ todoId: string; todoText: string; expectedFile: string; scopeFiles: string[] }> = [];
  for (const todo of loadSession(sessionId)) {
    if (todo.sweptAt || todo.state === 'completed' || todo.done) continue;
    if (todo.forceLock?.active && todo.forceLock.expectedFile) {
      forced.push({
        todoId: todo.id,
        todoText: todo.text,
        expectedFile: todo.forceLock.expectedFile,
        scopeFiles: todo.forceLock.scopeFiles ?? [],
      });
    }
  }
  return forced;
}

export function createTodo(
  sessionId: string,
  input: {
    text?: unknown;
    priority?: unknown;
    notes?: unknown;
    activeForm?: unknown;
    createdBy?: TodoOrigin;
    contract?: unknown;
    contracts?: unknown;
    forceLock?: unknown;
  },
): Todo {
  const todos = loadSession(sessionId);
  if (todos.length >= MAX_TODOS) {
    throw new Error(`This session already has ${MAX_TODOS} todos — finish or delete some first.`);
  }
  const text = cleanText(input.text, MAX_TEXT);
  if (!text) throw new Error('A todo needs non-empty "text".');
  let contracts: TodoContract[] = [];
  if (input.contracts !== undefined) {
    contracts = normalizeTodoContracts(input.contracts);
  } else if (input.contract !== undefined) {
    const single = normalizeTodoContract(input.contract);
    if (single) contracts = [single];
  }
  const forceLock = input.forceLock !== undefined ? normalizeTodoForceLock(input.forceLock) : null;
  const now = Date.now();
  const todo: Todo = {
    id: randomUUID().slice(0, 8),
    text,
    state: 'in_progress',
    done: false,
    priority: normalizePriority(input.priority),
    createdBy: input.createdBy === 'user' ? 'user' : 'agent',
    createdAt: now,
    updatedAt: now,
  };
  const activeForm = cleanText(input.activeForm, MAX_ACTIVE_FORM) || text;
  if (activeForm) todo.activeForm = activeForm;
  const notes = cleanText(input.notes, MAX_NOTES);
  if (notes) todo.notes = notes;
  if (contracts.length > 0) {
    todo.contracts = contracts;
    todo.contract = contracts[0];
  }
  if (forceLock) todo.forceLock = forceLock;

  const prev = [...todos];
  store.set(sessionId, [...todos, todo]);
  try {
    persistSession(sessionId);
  } catch (error) {
    store.set(sessionId, prev);
    throw error;
  }
  return todo;
}

export interface TodoPatch {
  text?: unknown;
  state?: unknown;
  done?: unknown;
  activeForm?: unknown;
  priority?: unknown;
  notes?: unknown;
  contract?: unknown;
  contracts?: unknown;
  forceLock?: unknown;
  deliveredFiles?: unknown;
  lastSubmission?: TodoContractSubmission | null;
}

export function targetStateOf(todo: Todo, patch: TodoPatch): TodoState {
  if (isState(patch.state)) return patch.state;
  if (typeof patch.state === 'string' && patch.state.trim()) {
    const raw = patch.state.trim().toLowerCase();
    if (isState(raw)) return raw;
    throw new Error('state must be "pending", "in_progress" or "completed".');
  }
  if (typeof patch.done === 'boolean') return patch.done ? 'completed' : 'pending';
  return todo.state;
}

export function updateTodo(sessionId: string, todoId: string, patch: TodoPatch): Todo {
  const todos = loadSession(sessionId);
  const index = todos.findIndex((entry) => entry.id === todoId);
  if (index < 0) throw new Error(`Unknown todo id: ${todoId}`);
  const current = todos[index];
  const updated: Todo = { ...current };

  if (patch.text !== undefined) {
    const text = cleanText(patch.text, MAX_TEXT);
    if (!text) throw new Error('Todo text cannot be empty.');
    updated.text = text;
  }
  if (patch.priority !== undefined) updated.priority = normalizePriority(patch.priority);
  if (patch.notes !== undefined) {
    const notes = cleanText(patch.notes, MAX_NOTES);
    if (notes) updated.notes = notes;
    else delete updated.notes;
  }
  if (patch.contracts !== undefined) {
    const normalizedContracts = normalizeTodoContracts(patch.contracts);
    if (normalizedContracts.length > 0) {
      updated.contracts = normalizedContracts;
      updated.contract = normalizedContracts[0];
    } else {
      delete updated.contracts;
      delete updated.contract;
    }
  } else if (patch.contract !== undefined) {
    const normalizedContract = normalizeTodoContract(patch.contract);
    if (normalizedContract) {
      updated.contract = normalizedContract;
      updated.contracts = [normalizedContract];
    } else {
      delete updated.contract;
      delete updated.contracts;
    }
  }
  if (patch.forceLock !== undefined) {
    const normalizedForce = normalizeTodoForceLock(patch.forceLock);
    if (normalizedForce) updated.forceLock = normalizedForce;
    else delete updated.forceLock;
  }
  if (patch.deliveredFiles !== undefined) {
    if (patch.deliveredFiles === null) {
      delete updated.deliveredFiles;
    } else {
      const normalizedDelivered = normalizeTodoDeliveredFiles(patch.deliveredFiles);
      if (normalizedDelivered.length > 0) updated.deliveredFiles = normalizedDelivered;
      else delete updated.deliveredFiles;
    }
  }
  if (patch.lastSubmission !== undefined) {
    if (patch.lastSubmission === null) delete updated.lastSubmission;
    else updated.lastSubmission = patch.lastSubmission;
  }

  const next = targetStateOf(updated, patch);
  const activeForm = cleanText(patch.activeForm, MAX_ACTIVE_FORM);

  if (next !== updated.state) {
    if (next === 'in_progress') {
      updated.activeForm = activeForm || updated.text;
    } else if (next === 'pending') {
      if (activeForm) updated.activeForm = activeForm;
      else delete updated.activeForm;
    } else {
      delete updated.activeForm;
      // Completing a todo automatically releases its Force lock.
      delete updated.forceLock;
    }
    updated.state = next;
    updated.done = next === 'completed';
  } else if (activeForm && next === 'in_progress') {
    updated.activeForm = activeForm;
  }

  updated.updatedAt = Date.now();
  const prev = [...todos];
  const nextList = [...todos];
  nextList[index] = updated;
  store.set(sessionId, nextList);
  try {
    persistSession(sessionId);
  } catch (error) {
    store.set(sessionId, prev);
    throw error;
  }
  return updated;
}

/**
 * Add user-approved scope files to an active force lock. Accepts ANY number of files;
 * scope files extend the write allowance beyond the locked `expectedFile` and can only
 * reach this function through the operator gate in todo_scope_add (agent-side) or a
 * forceLock PATCH (user-side). Entries already covered are skipped (idempotent).
 */
export function addTodoScopeFiles(sessionId: string, todoId: string, rawFiles: string[]): Todo {
  const todos = loadSession(sessionId);
  const index = todos.findIndex((entry) => entry.id === todoId);
  if (index < 0) throw new Error(`Unknown todo id: ${todoId}`);
  const current = todos[index];
  if (current.state === 'completed' || current.done) {
    throw new Error(`Todo "${todoId}" is already completed — its Force lock is released.`);
  }
  if (!current.forceLock?.active || !current.forceLock.expectedFile) {
    throw new Error(`Todo "${todoId}" has no active Force lock — only the user can activate it.`);
  }
  const additions = normalizeScopeFileList(rawFiles, current.forceLock.expectedFile);
  const existing = current.forceLock.scopeFiles ?? [];
  const merged = [...existing];
  for (const entry of additions) {
    if (!merged.some((known) => matchesExpectedFile(entry, known))) merged.push(entry);
  }
  if (merged.length === existing.length) {
    return current; // Nothing new — idempotent no-op.
  }
  const updated: Todo = {
    ...current,
    forceLock: {
      ...current.forceLock,
      scopeFiles: merged,
    },
    updatedAt: Date.now(),
  };
  const prev = [...todos];
  const nextList = [...todos];
  nextList[index] = updated;
  store.set(sessionId, nextList);
  try {
    persistSession(sessionId);
  } catch (error) {
    store.set(sessionId, prev);
    throw error;
  }
  return updated;
}

/**
 * Record accepted delivered files onto a todo (append or update by normalized path).
 * Called after a user-approved `agent__todo_delivery` batch or `agent__todo_update` submission.
 */
export function recordTodoDeliveredFiles(
  sessionId: string,
  todoId: string,
  entries: TodoDeliveredFile[],
): Todo {
  const todos = loadSession(sessionId);
  const index = todos.findIndex((entry) => entry.id === todoId);
  if (index < 0) throw new Error(`Unknown todo id: ${todoId}`);
  const current = todos[index];
  const normalizedIncoming = normalizeTodoDeliveredFiles(entries);
  if (normalizedIncoming.length === 0) return current;

  const byFile = new Map<string, TodoDeliveredFile>();
  for (const existing of current.deliveredFiles ?? []) {
    const key = normalizeFilePathForMatch(existing.file);
    if (key) byFile.set(key, existing);
  }
  for (const item of normalizedIncoming) {
    byFile.set(item.file, item);
  }

  const updated: Todo = {
    ...current,
    deliveredFiles: [...byFile.values()],
    updatedAt: Date.now(),
  };
  const prev = [...todos];
  const nextList = [...todos];
  nextList[index] = updated;
  store.set(sessionId, nextList);
  try {
    persistSession(sessionId);
  } catch (error) {
    store.set(sessionId, prev);
    throw error;
  }
  return updated;
}

export function sweepTodos(sessionId: string): { todos: Todo[]; swept: number } {
  const todos = loadSession(sessionId);
  if (todos.length === 0 || todos.some((todo) => todo.state !== 'completed')) {
    return { todos: listTodos(sessionId), swept: 0 };
  }
  const now = Date.now();
  for (const todo of todos) {
    if (!todo.sweptAt) {
      todo.sweptAt = now;
      todo.updatedAt = now;
    }
  }
  persistSession(sessionId);
  return { todos: listTodos(sessionId), swept: todos.length };
}

export function purgeCompletedTodos(sessionId: string): { todos: Todo[]; removed: number } {
  const todos = loadSession(sessionId);
  const remaining = todos.filter((todo) => todo.state !== 'completed');
  const removed = todos.length - remaining.length;
  if (removed > 0) {
    store.set(sessionId, remaining);
    persistSession(sessionId);
  }
  return { todos: listTodos(sessionId), removed };
}

export function deleteTodo(sessionId: string, todoId: string): boolean {
  const todos = loadSession(sessionId);
  const next = todos.filter((todo) => todo.id !== todoId);
  if (next.length === todos.length) return false;
  store.set(sessionId, next);
  persistSession(sessionId);
  return true;
}

const STATE_LABEL: Record<TodoState, string> = {
  pending: ' ',
  in_progress: '~',
  completed: 'x',
};

export function renderTodosForContext(todos: Todo[], options?: { onlyOpen?: boolean }): string {
  if (todos.length === 0) return '(no standalone todos)';
  const open = todos.filter((todo) => todo.state !== 'completed');
  const done = options?.onlyOpen ? [] : todos.filter((todo) => todo.state === 'completed');
  const render = (todo: Todo) => {
    const marker = STATE_LABEL[todo.state];
    const live = todo.state === 'in_progress' && todo.activeForm ? ' — doing: ' + todo.activeForm : '';
    const line = '- [' + marker + '] (' + todo.id + ') [' + todo.priority + '] ' + todo.text + live;
    return todo.notes ? `${line}\n  notes: ${todo.notes}` : line;
  };
  const parts: string[] = [];
  if (open.length) parts.push('Open:', ...open.map(render));
  if (done.length) parts.push('Done:', ...done.map(render));
  return parts.join('\n');
}
