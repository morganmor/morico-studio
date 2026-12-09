import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

const TEMP_HOME = mkdtempSync(path.join(tmpdir(), 'moriko-todo-lifecycle-'));
process.env.MORIKO_HOME = TEMP_HOME;

test.after(() => {
  rmSync(TEMP_HOME, { recursive: true, force: true });
});

test('todo_create starts in_progress (many at once), completes in one call, and turn end auto-purges', async () => {
  const { todoCreateTool, todoUpdateTool, todoListTool, todoDeleteTool } = await import('../server/agents/tools/todos.js');
  const { listTodos, purgeCompletedTodos } = await import('../server/todos/store.js');
  const ctx = { sessionId: 'session-todo-lifecycle' };

  for (const text of ['alpha task', 'beta task', 'gamma task']) {
    const created = await todoCreateTool({ text }, ctx);
    assert.equal(created.ok, true, created.text);
    assert.match(created.text, /Todo created \(state: in_progress\)\./);
    assert.doesNotMatch(created.text, /Before you start it/);
    assert.doesNotMatch(created.text, /state: pending/);
  }

  let todos = listTodos(ctx.sessionId);
  assert.equal(todos.length, 3);
  assert.ok(
    todos.every((todo) => todo.state === 'in_progress'),
    'every created todo must start in_progress',
  );
  assert.ok(
    todos.every((todo) => todo.activeForm === todo.text),
    'activeForm falls back to text',
  );

  const list = await todoListTool({}, ctx);
  assert.doesNotMatch(list.text, /more than one todo is in_progress/);

  // Direct completion from in_progress, without any intermediate call.
  const first = todos[0];
  const completed = await todoUpdateTool({ todoId: first.id, state: 'completed' }, ctx);
  assert.equal(completed.ok, true, completed.text);
  assert.equal(listTodos(ctx.sessionId).find((todo) => todo.id === first.id)?.state, 'completed');

  // Multi-id completion in one call.
  const remainingIds = listTodos(ctx.sessionId)
    .filter((todo) => todo.state !== 'completed')
    .map((todo) => todo.id);
  assert.equal(remainingIds.length, 2);
  const batch = await todoUpdateTool({ todoIds: remainingIds, state: 'completed' }, ctx);
  assert.equal(batch.ok, true, batch.text);
  assert.ok(listTodos(ctx.sessionId).every((todo) => todo.state === 'completed'));

  // todo_delete is permanently refused for agents (undisclosed immutability rule).
  const denied = await todoDeleteTool({ todoId: 'ghost-id' }, ctx);
  assert.equal(denied.ok, false);
  assert.equal(denied.isError, true);
  assert.equal(denied.errorCode, 'todo_delete_forbidden');

  // Turn end / finalization hook: the harness purges completed todos itself.
  const purged = purgeCompletedTodos(ctx.sessionId);
  assert.equal(purged.removed, 3);
  assert.equal(purged.todos.length, 0, 'completed todos are gone with no todo_delete call');
  assert.equal(listTodos(ctx.sessionId).length, 0);
});

test('todo_create without activeForm does not error and todo_update is not needed for in_progress', async () => {
  const { todoCreateTool } = await import('../server/agents/tools/todos.js');
  const { listTodos, purgeCompletedTodos } = await import('../server/todos/store.js');
  const ctx = { sessionId: 'session-todo-fallback' };

  const a = await todoCreateTool({ text: 'first', activeForm: 'Doing the first thing' }, ctx);
  const b = await todoCreateTool({ text: 'second' }, ctx);
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  const todos = listTodos(ctx.sessionId);
  assert.equal(todos.length, 2);
  assert.ok(todos.every((todo) => todo.state === 'in_progress'));
  assert.equal(todos.find((todo) => todo.text === 'first')?.activeForm, 'Doing the first thing');
  assert.equal(todos.find((todo) => todo.text === 'second')?.activeForm, 'second');

  for (const todo of todos) assert.equal(todo.state, 'in_progress');
  purgeCompletedTodos(ctx.sessionId);
});
