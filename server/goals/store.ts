import { closeSync, existsSync, ftruncateSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

import { chatDirFor } from '../conversationStore.js';
import { appDataDir, detachedGoalsDir } from '../paths.js';
import { cleanText, safeSession } from '../textUtil.js';

export type GoalStatus = 'running' | 'paused' | 'done';

export interface GoalTodo {
  id: string;
  text: string;
  done: boolean;
  subtasks?: GoalSubtask[];
  priority?: 'low' | 'medium' | 'high';
  notes?: string;
}

export interface GoalSubtask {
  id: string;
  text: string;
  done: boolean;
}

export interface Goal {
  id: string;
  title: string;
  plan: string;
  status: GoalStatus;
  todos: GoalTodo[];
  createdAt: number;
  updatedAt: number;
  loopCount: number;
  maxRounds?: number;
  injectEveryTodos?: number;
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

const MAX_TITLE = 200;
const MAX_PLAN = 8_000;
const MAX_TODO_TEXT = 300;
const MAX_TODOS = 100;
const MAX_GOALS_PER_SESSION = 20;

const LEGACY_GOALS_FILE = path.join(appDataDir, 'goals.json');

const store = new Map<string, Goal[]>();
const layouts = new Map<string, IncrementalFileLayout>();
let legacySplit = false;

function goalsFileFor(sessionId: string): string {
  const chatDir = chatDirFor(sessionId);
  if (chatDir) return path.join(chatDir, 'goals-plan.json');
  return path.join(detachedGoalsDir, `${safeSession(sessionId)}.json`);
}

function isGoal(value: unknown): value is Goal {
  const goal = value as Goal;
  return (
    typeof goal?.id === 'string' &&
    typeof goal?.title === 'string' &&
    typeof goal?.plan === 'string' &&
    (goal?.status === 'running' || goal?.status === 'paused' || goal?.status === 'done') &&
    Array.isArray(goal?.todos)
  );
}

function buildLayout(filePath: string, items: Goal[]): { layout: IncrementalFileLayout; encodedItems: string[] } {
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

function splitLegacyGoals(): void {
  if (legacySplit) return;
  legacySplit = true;
  if (!existsSync(LEGACY_GOALS_FILE)) return;
  try {
    const raw = JSON.parse(readFileSync(LEGACY_GOALS_FILE, 'utf8')) as Record<string, unknown>;
    for (const [session, value] of Object.entries(raw)) {
      if (!Array.isArray(value)) continue;
      const goals = value.filter((goal): goal is Goal => isGoal(goal));
      if (goals.length === 0) continue;
      store.set(session, goals);
      persistSession(session);
    }
    renameSync(LEGACY_GOALS_FILE, `${LEGACY_GOALS_FILE}.migrated`);
  } catch {
  }
}

function loadSession(sessionId: string): Goal[] {
  splitLegacyGoals();
  const cached = store.get(sessionId);
  if (cached) return cached;
  const goals: Goal[] = [];
  const file = goalsFileFor(sessionId);
  try {
    const rawText = readFileSync(file, 'utf8');
    const parsed: unknown = JSON.parse(rawText);
    if (Array.isArray(parsed)) {
      for (const goal of parsed) if (isGoal(goal)) goals.push(goal);
    }
    const { layout, encodedItems } = buildLayout(file, goals);
    if (rawText === `[${encodedItems.join(',')}]\n`) {
      layouts.set(sessionId, layout);
    }
  } catch {
  }
  store.set(sessionId, goals);
  return goals;
}

function persistSession(sessionId: string): void {
  try {
    const file = goalsFileFor(sessionId);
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
      writeOffset = firstDiff === 0 ? 1 : prevSlots[firstDiff - 1].startOffset + prevSlots[firstDiff - 1].byteLength;
      payloadStr = ']\n';
    } else if (firstDiff === prevSlots.length) {
      writeOffset = prevLayout.closeOffset;
      const prefixComma = firstDiff > 0 ? ',' : '';
      payloadStr = `${prefixComma}${encodedItems.slice(firstDiff).join(',')}]\n`;
    } else {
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
  } catch {
  }
}

export function exportGoalsBundle(sessionId: string): {
  kind: 'moriko-goals-export';
  version: 1;
  exportedAt: string;
  sourceSessionId: string;
  goals: Goal[];
} {
  return {
    kind: 'moriko-goals-export',
    version: 1,
    exportedAt: new Date().toISOString(),
    sourceSessionId: sessionId,
    goals: listGoals(sessionId),
  };
}

export function importGoals(
  sessionId: string,
  payload: unknown,
  mode: 'replace' | 'merge' = 'replace',
): Goal[] {
  const rawList = Array.isArray(payload)
    ? payload
    : payload && typeof payload === 'object' && Array.isArray((payload as { goals?: unknown }).goals)
      ? ((payload as { goals: unknown[] }).goals)
      : [];
  const incoming: Goal[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const raw = item as Partial<Goal>;
    const title = cleanText(raw.title, MAX_TITLE);
    if (!title) continue;
    const status: GoalStatus =
      raw.status === 'running' || raw.status === 'paused' || raw.status === 'done'
        ? raw.status
        : 'paused';
    const todos: GoalTodo[] = (Array.isArray(raw.todos) ? raw.todos : [])
      .slice(0, MAX_TODOS)
      .flatMap((t) => {
        if (!t || typeof t !== 'object') return [];
        const rt = t as Partial<GoalTodo>;
        const text = cleanText(rt.text, MAX_TODO_TEXT);
        if (!text) return [];
        const subtasks: GoalSubtask[] = (Array.isArray(rt.subtasks) ? rt.subtasks : []).flatMap((s) => {
          if (!s || typeof s !== 'object') return [];
          const rs = s as Partial<GoalSubtask>;
          const stext = cleanText(rs.text, MAX_TODO_TEXT);
          if (!stext) return [];
          return [{
            id: typeof rs.id === 'string' && rs.id ? rs.id : randomUUID().slice(0, 8),
            text: stext,
            done: Boolean(rs.done),
          }];
        });
        return [{
          id: typeof rt.id === 'string' && rt.id ? rt.id : randomUUID().slice(0, 8),
          text,
          done: Boolean(rt.done),
          ...(rt.priority === 'low' || rt.priority === 'medium' || rt.priority === 'high' ? { priority: rt.priority } : {}),
          ...(typeof rt.notes === 'string' && rt.notes.trim() ? { notes: cleanText(rt.notes, MAX_TODO_TEXT) } : {}),
          ...(subtasks.length > 0 ? { subtasks } : {}),
        }];
      });
    const now = Date.now();
    incoming.push({
      id: typeof raw.id === 'string' && raw.id ? raw.id : randomUUID(),
      title,
      plan: cleanText(raw.plan, MAX_PLAN),
      status,
      todos,
      createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : now,
      updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : now,
      loopCount: typeof raw.loopCount === 'number' && Number.isFinite(raw.loopCount) ? Math.max(0, Math.trunc(raw.loopCount)) : 0,
      ...(typeof raw.maxRounds === 'number' && Number.isFinite(raw.maxRounds) ? { maxRounds: Math.max(0, Math.trunc(raw.maxRounds)) } : {}),
      ...(typeof raw.injectEveryTodos === 'number' && Number.isFinite(raw.injectEveryTodos) ? { injectEveryTodos: Math.max(1, Math.trunc(raw.injectEveryTodos)) } : {}),
    });
  }
  const existing = mode === 'merge' ? loadSession(sessionId) : [];
  const byId = new Map<string, Goal>();
  for (const g of existing) byId.set(g.id, g);
  for (const g of incoming) byId.set(g.id, g);
  const merged = [...byId.values()].slice(0, MAX_GOALS_PER_SESSION);
  store.set(sessionId, merged);
  persistSession(sessionId);
  return listGoals(sessionId);
}

export function listGoals(sessionId: string): Goal[] {
  return [...loadSession(sessionId)];
}

function normalizePriority(value: unknown): 'low' | 'medium' | 'high' | undefined {
  if (value === 'low' || value === 'medium' || value === 'high') return value;
  return undefined;
}

function normalizeTodoInput(entry: unknown): GoalTodo | null {
  if (typeof entry === 'string') {
    const text = cleanText(entry, MAX_TODO_TEXT);
    return text ? { id: randomUUID().slice(0, 8), text, done: false } : null;
  }
  const obj = entry as { text?: unknown; priority?: unknown; notes?: unknown };
  const text = cleanText(obj?.text, MAX_TODO_TEXT);
  if (!text) return null;
  const priority = normalizePriority(obj?.priority);
  const notes = cleanText(obj?.notes, MAX_TODO_TEXT);
  return {
    id: randomUUID().slice(0, 8),
    text,
    done: false,
    ...(priority ? { priority } : {}),
    ...(notes ? { notes } : {}),
  };
}

export function createGoal(
  sessionId: string,
  input: { title?: unknown; plan?: unknown; todos?: unknown },
): Goal {
  const goals = loadSession(sessionId);
  if (goals.length >= MAX_GOALS_PER_SESSION) {
    throw new Error(`This session already has ${MAX_GOALS_PER_SESSION} goals — finish or delete one first.`);
  }
  const title = cleanText(input.title, MAX_TITLE);
  if (!title) throw new Error('A goal needs a non-empty "title".');
  const rawTodos = Array.isArray(input.todos) ? input.todos : [];
  const now = Date.now();
  const goal: Goal = {
    id: randomUUID(),
    title,
    plan: cleanText(input.plan, MAX_PLAN),
    status: 'running',
    todos: rawTodos.slice(0, MAX_TODOS)
      .map(normalizeTodoInput)
      .filter((todo): todo is GoalTodo => todo !== null),
    createdAt: now,
    updatedAt: now,
    loopCount: 0,
  };
  store.set(sessionId, [...goals, goal]);
  persistSession(sessionId);
  return goal;
}

export interface GoalPatch {
  title?: unknown;
  plan?: unknown;
  status?: unknown;
  todos?: unknown;
  setTodoMeta?: unknown;
  addSubtask?: unknown;
  setSubtask?: unknown;
  loopCount?: unknown;
  maxRounds?: unknown;
  injectEveryTodos?: unknown;
}

const MAX_SUBTASKS_PER_TODO = 20;

export function updateGoal(sessionId: string, goalId: string, patch: GoalPatch): Goal {
  const goals = loadSession(sessionId);
  const goal = goals.find((entry) => entry.id === goalId);
  if (!goal) throw new Error(`Unknown goal id: ${goalId}`);

  if (patch.title !== undefined) {
    const title = cleanText(patch.title, MAX_TITLE);
    if (!title) throw new Error('Goal title cannot be empty.');
    goal.title = title;
  }
  if (patch.plan !== undefined) goal.plan = cleanText(patch.plan, MAX_PLAN);
  if (patch.status !== undefined) {
    if (patch.status !== 'running' && patch.status !== 'paused' && patch.status !== 'done') {
      throw new Error('Goal status must be "running", "paused" or "done".');
    }
    goal.status = patch.status;
  }
  if (Array.isArray(patch.todos)) {
    for (const entry of patch.todos as Array<{ id?: unknown; done?: unknown }>) {
      const todo = goal.todos.find((candidate) => candidate.id === entry?.id);
      if (todo && typeof entry.done === 'boolean') todo.done = entry.done;
    }
  }
  if (Array.isArray(patch.setTodoMeta)) {
    for (const entry of patch.setTodoMeta as Array<{ id?: unknown; priority?: unknown; notes?: unknown }>) {
      const todo = goal.todos.find((candidate) => candidate.id === entry?.id);
      if (!todo) continue;
      const priority = normalizePriority(entry?.priority);
      if (priority) todo.priority = priority;
      if (entry?.notes !== undefined) {
        const notes = cleanText(entry.notes, MAX_TODO_TEXT);
        todo.notes = notes || undefined;
      }
    }
  }
  if (patch.addSubtask && typeof patch.addSubtask === 'object') {
    const spec = patch.addSubtask as { todoId?: unknown; text?: unknown };
    const todo = goal.todos.find((candidate) => candidate.id === spec?.todoId);
    const text = cleanText(spec?.text, MAX_TODO_TEXT);
    if (!todo) throw new Error(`Unknown todo id for subtask: ${String(spec?.todoId)}`);
    if (!text) throw new Error('A subtask needs non-empty text.');
    if (!todo.subtasks) todo.subtasks = [];
    if (todo.subtasks.length >= MAX_SUBTASKS_PER_TODO) {
      throw new Error(`Todo "${todo.text.slice(0, 40)}" already has ${MAX_SUBTASKS_PER_TODO} subtasks.`);
    }
    todo.subtasks.push({ id: randomUUID().slice(0, 8), text, done: false });
  }
  if (Array.isArray(patch.setSubtask)) {
    for (const entry of patch.setSubtask as Array<{ id?: unknown; done?: unknown }>) {
      for (const todo of goal.todos) {
        const subtask = todo.subtasks?.find((candidate) => candidate.id === entry?.id);
        if (subtask && typeof entry.done === 'boolean') subtask.done = entry.done;
      }
    }
  }
  if (typeof patch.loopCount === 'number' && Number.isFinite(patch.loopCount)) {
    goal.loopCount = Math.max(0, Math.min(10_000, Math.trunc(patch.loopCount)));
  }
  if (patch.maxRounds !== undefined) {
    if (typeof patch.maxRounds !== 'number' || !Number.isFinite(patch.maxRounds)) {
      throw new Error('maxRounds must be a number (0 = no auto rounds).');
    }
    goal.maxRounds = Math.max(0, Math.min(10_000, Math.trunc(patch.maxRounds)));
  }
  if (patch.injectEveryTodos !== undefined) {
    if (typeof patch.injectEveryTodos !== 'number' || !Number.isFinite(patch.injectEveryTodos)) {
      throw new Error('injectEveryTodos must be a number >= 1.');
    }
    goal.injectEveryTodos = Math.max(1, Math.min(100, Math.trunc(patch.injectEveryTodos)));
  }
  goal.updatedAt = Date.now();
  persistSession(sessionId);
  try {
    const { emitPointAsync } = require('../addons/points.js') as typeof import('../addons/points.js');
    emitPointAsync('goal.change', { sessionId, goalId, status: goal.status });
  } catch {  }
  return goal;
}

export function deleteGoal(sessionId: string, goalId: string): boolean {
  const goals = loadSession(sessionId);
  const next = goals.filter((goal) => goal.id !== goalId);
  if (next.length === goals.length) return false;
  store.set(sessionId, next);
  persistSession(sessionId);
  return true;
}

export function renderGoalsForContext(goals: Goal[], options?: { onlyOpenTodos?: boolean }): string {
  return goals
    .map((goal) => {
      const visibleTodos = options?.onlyOpenTodos ? goal.todos.filter((t) => !t.done) : goal.todos;
      const todos = visibleTodos.length
        ? visibleTodos
            .map((todo) => {
              const line = `  - [${todo.done ? 'x' : ' '}] (${todo.id})${todo.priority && todo.priority !== 'medium' ? ` [${todo.priority}]` : ''} ${todo.text}`;
              const notes = todo.notes ? `\n      notes: ${todo.notes}` : '';
              const subs = todo.subtasks?.length
                ? todo.subtasks.map((sub) => `\n      · [${sub.done ? 'x' : ' '}] (${sub.id}) ${sub.text}`).join('')
                : '';
              return line + notes + subs;
            })
            .join('\n')
        : options?.onlyOpenTodos && goal.todos.length > 0
          ? `  (all ${goal.todos.length} sub-todos checked, but Goal status is still "${goal.status}" — mark status "done" via agent__goal_update once Plan is 100% delivered)`
          : '  (no todos yet)';
      return [
        `### Goal "${goal.title}" — status: ${goal.status} (id: ${goal.id})`,
        goal.plan ? `Plan:\n${goal.plan}` : '(no plan written)',
        `Todos:\n${todos}`,
      ].join('\n');
    })
    .join('\n\n');
}
