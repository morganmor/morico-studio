import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { OperatorGateRequest } from '../server/agents/operatorGates.js';

const TEMP_HOME = mkdtempSync(path.join(tmpdir(), 'moriko-todo-home-'));
const TEMP_WS = mkdtempSync(path.join(tmpdir(), 'moriko-todo-ws-'));
process.env.MORIKO_HOME = TEMP_HOME;

test.after(() => {
  rmSync(TEMP_HOME, { recursive: true, force: true });
  rmSync(TEMP_WS, { recursive: true, force: true });
});

test('Criterion 1 & 6: Agent todos are immutable (no edit/overwrite/delete) and harness stays silent about it', async () => {
  const { callAgentTool } = await import('../server/agents/tools/dispatcher.js');
  const { listAgentToolDefs } = await import('../server/agents/tools/catalogue.js');
  const { agentHarnessInjection } = await import('../server/agents/systemPrompt.js');
  const { listTodos, renderTodosForContext } = await import('../server/todos/store.js');
  const { addWorkspace, setActiveWorkspace } = await import('../server/agents/workspace.js');

  const ws = addWorkspace(TEMP_WS, 'test-ws');
  const sessionId = 'session-immutability';
  setActiveWorkspace(ws.id, sessionId);
  const ctx = { sessionId };

  // Harness prompt and tool descriptions must NOT disclose immutability or hidden contracts.
  const harness = agentHarnessInjection('off', sessionId);
  assert.ok(harness);
  assert.doesNotMatch(harness.content, /todo_immutable|cannot edit.*todo|unwritten contract|hidden contract/i);
  const todoDefs = listAgentToolDefs().filter((d) => d.wireName.startsWith('agent__todo_'));
  const todoDesc = todoDefs.map((d) => d.description).join('\n');
  assert.doesNotMatch(todoDesc, /immutable|cannot be deleted|hidden contract|unwritten contract/i);

  // Agent creates ordinary todo
  const created = await callAgentTool('agent__todo_create', { text: 'Port LivingEntity.java' }, ctx);
  assert.equal(created.ok, true, created.text);
  const todo = listTodos(sessionId)[0];
  assert.ok(todo);
  assert.equal(todo.createdBy, 'agent');

  // Agent CANNOT edit text, priority, notes, or active_form
  for (const forbiddenPatch of [
    { todo_id: todo.id, text: 'Easy tiny task instead' },
    { todo_id: todo.id, priority: 'low' },
    { todo_id: todo.id, notes: 'Skipped because too big' },
    { todo_id: todo.id, active_form: 'Doing something else' },
  ]) {
    const attempt = await callAgentTool('agent__todo_update', forbiddenPatch, ctx);
    assert.equal(attempt.ok, false);
    assert.equal(attempt.errorCode, 'todo_immutable');
  }
  assert.equal(listTodos(sessionId)[0]?.text, 'Port LivingEntity.java');

  // Agent CANNOT delete todo
  const del = await callAgentTool('agent__todo_delete', { todo_id: todo.id }, ctx);
  assert.equal(del.ok, false);
  assert.equal(del.errorCode, 'todo_delete_forbidden');
  assert.equal(listTodos(sessionId).length, 1);

  // Ordinary todo CAN still be completed by agent
  const done = await callAgentTool('agent__todo_update', { todo_id: todo.id, state: 'completed' }, ctx);
  assert.equal(done.ok, true, done.text);
  assert.equal(listTodos(sessionId)[0]?.state, 'completed');

  // Completed todo CANNOT be reopened by agent
  const reopen = await callAgentTool('agent__todo_update', { todo_id: todo.id, state: 'pending' }, ctx);
  assert.equal(reopen.ok, false);
  assert.equal(reopen.errorCode, 'todo_immutable');

  // renderTodosForContext never leaks metadata
  assert.doesNotMatch(renderTodosForContext(listTodos(sessionId)), /createdBy|contract|forceLock/);
});

test('Criteria 2, 3, 4, 5, 8, 9: Hidden contracts on user & agent todos, lazy-completion reveal, and editable Accept/Decline gate', async () => {
  const { callAgentTool } = await import('../server/agents/tools/dispatcher.js');
  const { createTodo, getTodoById, listTodos, renderTodosForContext, updateTodo } = await import('../server/todos/store.js');
  const { decideGate } = await import('../server/agents/operatorGates.js');
  const { addWorkspace, setActiveWorkspace } = await import('../server/agents/workspace.js');

  const ws = addWorkspace(TEMP_WS, 'contract-ws');
  const sessionId = 'session-contracts';
  setActiveWorkspace(ws.id, sessionId);

  // 1. User creates a contracted todo directly
  const userTodo = createTodo(sessionId, {
    text: 'Implement LivingEntity port',
    priority: 'high',
    notes: 'Full port with no stubs',
    createdBy: 'user',
    contract: { expectedFile: 'src/living_entity.rs', minLines: 5, maxLines: 20 },
  });
  assert.equal(userTodo.createdBy, 'user');
  assert.equal(userTodo.contract?.expectedFile, 'src/living_entity.rs');

  // 2. Agent creates a todo, then user attaches a hidden contract mid-run
  const agentCreated = await callAgentTool('agent__todo_create', { text: 'Implement Player port' }, { sessionId });
  assert.equal(agentCreated.ok, true);
  const agentTodo = listTodos(sessionId).find((t) => t.text === 'Implement Player port')!;
  updateTodo(sessionId, agentTodo.id, {
    contract: { expectedFile: 'player.rs', minLines: 3, maxLines: 15 },
  });

  // 3. Model sees NOTHING about the hidden contracts in todo_list or context rendering
  const listed = await callAgentTool('agent__todo_list', {}, { sessionId });
  assert.equal(listed.ok, true);
  assert.doesNotMatch(listed.text, /living_entity\.rs|player\.rs|min|max|contract/i);
  const rendered = renderTodosForContext(listTodos(sessionId));
  assert.doesNotMatch(rendered, /living_entity\.rs|player\.rs|contract/i);

  // 4. Lazy completion WITHOUT file -> rejected & discloses hidden contract
  const lazyAttempt = await callAgentTool(
    'agent__todo_update',
    { todo_id: userTodo.id, state: 'completed' },
    { sessionId },
  );
  assert.equal(lazyAttempt.ok, false);
  assert.equal(lazyAttempt.errorCode, 'todo_contract_unmet');
  assert.match(lazyAttempt.text, /src\/living_entity\.rs/);
  assert.match(lazyAttempt.text, /Minimum code lines: 5/);
  assert.match(lazyAttempt.text, /Maximum code lines: 20/);
  assert.match(lazyAttempt.text, /comments, doc comments, docstrings, and blank lines are excluded/);
  assert.equal(getTodoById(sessionId, userTodo.id)?.state, 'in_progress');

  // 5. Missing file on disk -> rejected immediately
  const missingAttempt = await callAgentTool(
    'agent__todo_update',
    { todo_id: userTodo.id, state: 'completed', file: 'src/living_entity.rs' },
    { sessionId },
  );
  assert.equal(missingAttempt.ok, false);
  assert.equal(missingAttempt.errorCode, 'todo_contract_file_missing');

  // 6. Model writes a good file with a slightly different filename (src/entity_living.rs, 6 lines)
  const submittedRel = 'src/entity_living.rs';
  mkdirSync(path.join(TEMP_WS, 'src'), { recursive: true });
  writeFileSync(
    path.join(TEMP_WS, submittedRel),
    ['pub struct LivingEntity {', '  pub hp: f32,', '}', 'impl LivingEntity {', '  pub fn tick(&mut self) {}', '}'].join('\n') + '\n',
    'utf8',
  );

  // First submission: user DECLINES because filename didn't match
  let capturedGate: OperatorGateRequest | null = null;
  const declinePromise = callAgentTool(
    'agent__todo_update',
    { todo_id: userTodo.id, state: 'completed', file: submittedRel },
    {
      sessionId,
      onGateRequest: (req) => {
        capturedGate = req;
        // Accepting without matching filename must be rejected with 400 (exact contract rule!)
        const badAccept = decideGate(req.id, 'accept', '');
        assert.equal(badAccept.ok, false);
        assert.equal(badAccept.status, 400);
        // Now user declines
        const declined = decideGate(req.id, 'reject', 'Please verify filename');
        assert.equal(declined.ok, true);
      },
    },
  );
  const declineResult = await declinePromise;
  assert.ok(capturedGate);
  assert.equal((capturedGate as OperatorGateRequest).kind, 'todo_contract_review');
  assert.equal((capturedGate as OperatorGateRequest).todoContract?.checks.fileNameMatches, false);
  assert.equal((capturedGate as OperatorGateRequest).todoContract?.actualLines, 6);
  assert.equal(declineResult.ok, false);
  assert.equal(declineResult.errorCode, 'todo_contract_rejected');
  assert.match(declineResult.text, /Please verify filename/);
  assert.equal(getTodoById(sessionId, userTodo.id)?.state, 'in_progress');

  // Second submission (Criterion #8): User EDITS expected filename & line bounds inline inside Accept/Decline popup and ACCEPTS!
  const acceptPromise = callAgentTool(
    'agent__todo_update',
    { todo_id: userTodo.id, state: 'completed', file: submittedRel },
    {
      sessionId,
      onGateRequest: (req) => {
        const accepted = decideGate(req.id, 'accept', 'Filename updated and content looks great', {
          expectedFile: submittedRel,
          minLines: 4,
          maxLines: 30,
        });
        assert.equal(accepted.ok, true);
      },
    },
  );
  const acceptResult = await acceptPromise;
  assert.equal(acceptResult.ok, true, acceptResult.text);
  const updatedUserTodo = getTodoById(sessionId, userTodo.id)!;
  assert.equal(updatedUserTodo.state, 'completed');
  assert.equal(updatedUserTodo.contract?.expectedFile, submittedRel);
  assert.equal(updatedUserTodo.contract?.minLines, 4);
  assert.equal(updatedUserTodo.contract?.maxLines, 30);
  assert.equal(updatedUserTodo.lastSubmission?.verdict, 'accepted');

  // Agent-created todo with user-added hidden contract also enforces file delivery + popup review
  writeFileSync(path.join(TEMP_WS, 'src/player.rs'), 'pub struct Player;\nimpl Player {\n  pub fn id(&self) -> u32 { 1 }\n}\n', 'utf8');
  const agentAcceptResult = await callAgentTool(
    'agent__todo_update',
    { todo_id: agentTodo.id, state: 'completed', file: 'src/player.rs' },
    {
      sessionId,
      onGateRequest: (req) => {
        assert.equal(req.todoContract?.checks.allPassed, true);
        const ok = decideGate(req.id, 'accept', '');
        assert.equal(ok.ok, true);
      },
    },
  );
  assert.equal(agentAcceptResult.ok, true, agentAcceptResult.text);
  assert.equal(getTodoById(sessionId, agentTodo.id)?.state, 'completed');

  // Large files must arrive completely intact in filePreview with zero omitted lines or truncation
  const largeLines = Array.from({ length: 260 }, (_, idx) => `pub fn line_${idx + 1}() -> usize { ${idx + 1} } // ${'x'.repeat(40)}`);
  const largeContent = `${largeLines.join('\n')}\n`;
  writeFileSync(path.join(TEMP_WS, 'src/abstract_wind_charge.rs'), largeContent, 'utf8');
  const fullPreviewTodo = createTodo(sessionId, {
    text: 'Port AbstractWindCharge cleanly',
    createdBy: 'user',
    contract: { expectedFile: 'abstract_wind_charge.rs', minLines: 200, maxLines: 500 },
  });
  let receivedPreview = '';
  const largeAccept = await callAgentTool(
    'agent__todo_update',
    { todo_id: fullPreviewTodo.id, state: 'completed', file: 'src/abstract_wind_charge.rs' },
    {
      sessionId,
      onGateRequest: (req) => {
        receivedPreview = req.todoContract?.filePreview ?? '';
        const ok = decideGate(req.id, 'accept', '');
        assert.equal(ok.ok, true);
      },
    },
  );
  assert.equal(largeAccept.ok, true, largeAccept.text);
  assert.equal(receivedPreview, largeContent);
  assert.doesNotMatch(receivedPreview, /lines omitted|preview truncated/i);

  // Comment padding never counts: 130 code lines + 124 doc/comment lines + blanks fails min 200 code lines.
  const padded = [
    ...Array.from({ length: 100 }, (_, idx) => `//! essay line ${idx + 1} explaining why the port is unfinished`),
    '',
    '/*',
    ...Array.from({ length: 20 }, (_, idx) => ` * block apology ${idx + 1}`),
    ' */',
    ...Array.from({ length: 130 }, (_, idx) => `pub fn real_${idx + 1}() -> usize { ${idx + 1} }`),
    '',
    '/// trailing doc',
  ].join('\n') + '\n';
  writeFileSync(path.join(TEMP_WS, 'src/padded_wind_charge.rs'), padded, 'utf8');
  const paddedTodo = createTodo(sessionId, {
    text: 'Port padded wind charge',
    createdBy: 'user',
    contract: { expectedFile: 'padded_wind_charge.rs', minLines: 200, maxLines: 500 },
  });
  let paddedGate: OperatorGateRequest | null = null;
  const paddedResult = await callAgentTool(
    'agent__todo_update',
    { todo_id: paddedTodo.id, state: 'completed', file: 'src/padded_wind_charge.rs' },
    {
      sessionId,
      onGateRequest: (req) => {
        paddedGate = req;
        const badAccept = decideGate(req.id, 'accept', '');
        assert.equal(badAccept.ok, false);
        assert.equal(badAccept.status, 400);
        assert.equal(decideGate(req.id, 'reject', 'Comments are not code').ok, true);
      },
    },
  );
  const paddedPayload = (paddedGate as OperatorGateRequest | null)?.todoContract;
  assert.ok(paddedPayload);
  assert.equal(paddedPayload.actualLines, 130);
  assert.deepEqual(paddedPayload.lineStats, {
    codeLines: 130,
    commentLines: 123,
    blankLines: 2,
    totalLines: 255,
    language: 'rust',
  });
  assert.equal(paddedPayload.checks.minLinesOk, false);
  assert.equal(paddedResult.ok, false);
  assert.match(paddedResult.text, /130 code line\(s\); 123 comment\/doc and 2 blank line\(s\) not counted; 255 raw/);
  assert.equal(getTodoById(sessionId, paddedTodo.id)?.lastSubmission?.lineCount, 130);
});

test('Criteria 7 & 9: Real-time "Force this Todo" blocks ALL write/edit tools for other files while keeping read tools usable', async () => {
  const { callAgentTool } = await import('../server/agents/tools/dispatcher.js');
  const { createTodo, updateTodo } = await import('../server/todos/store.js');
  const { addWorkspace, setActiveWorkspace } = await import('../server/agents/workspace.js');

  const ws = addWorkspace(TEMP_WS, 'force-ws');
  const sessionId = 'session-force-lock';
  setActiveWorkspace(ws.id, sessionId);
  const ctx = { sessionId };

  // Seed files in workspace
  writeFileSync(path.join(TEMP_WS, 'other.txt'), 'original other\n', 'utf8');
  writeFileSync(path.join(TEMP_WS, 'target.rs'), 'fn old() {}\n', 'utf8');

  // Create an ordinary todo and toggle Force this Todo ON in real time
  const ordinary = createTodo(sessionId, { text: 'Work only on target.rs', createdBy: 'user' });
  updateTodo(sessionId, ordinary.id, {
    forceLock: { active: true, expectedFile: 'target.rs' },
  });

  // Read tools MUST still work on ANY file (including non-forced other.txt)
  const readOther = await callAgentTool('agent__read_file', { path: 'other.txt' }, ctx);
  assert.equal(readOther.ok, true, readOther.text);
  assert.match(readOther.text, /original other/);

  const readTarget = await callAgentTool('agent__read_file', { path: 'target.rs' }, ctx);
  assert.equal(readTarget.ok, true, readTarget.text);

  const listed = await callAgentTool('agent__list', { path: '.' }, ctx);
  assert.equal(listed.ok, true, listed.text);

  // ALL write / edit / mutation tools targeting non-forced files MUST be rejected immediately
  const blockedWrite = await callAgentTool('agent__write', { path: 'sneaky.rs', content: 'hi\n' }, ctx);
  assert.equal(blockedWrite.ok, false);
  assert.equal(blockedWrite.errorCode, 'todo_force_blocked');
  assert.equal(existsSync(path.join(TEMP_WS, 'sneaky.rs')), false);

  const blockedEdit = await callAgentTool(
    'agent__edit_file',
    { path: 'other.txt', old_string: 'original other', new_string: 'mutated' },
    ctx,
  );
  assert.equal(blockedEdit.ok, false);
  assert.equal(blockedEdit.errorCode, 'todo_force_blocked');
  assert.equal(readFileSync(path.join(TEMP_WS, 'other.txt'), 'utf8'), 'original other\n');

  const blockedOverwrite = await callAgentTool(
    'agent__overwrite',
    { path: 'other.txt', content: 'overwritten\n' },
    ctx,
  );
  assert.equal(blockedOverwrite.ok, false);
  assert.equal(blockedOverwrite.errorCode, 'todo_force_blocked');

  const blockedMulti = await callAgentTool(
    'agent__multi_edit',
    { path: 'other.txt', edits: [{ old_string: 'original', new_string: 'hack' }] },
    ctx,
  );
  assert.equal(blockedMulti.ok, false);
  assert.equal(blockedMulti.errorCode, 'todo_force_blocked');

  const blockedPatch = await callAgentTool(
    'agent__apply_patch',
    {
      patch: [
        '--- a/other.txt',
        '+++ b/other.txt',
        '@@ -1,1 +1,1 @@',
        '-original other',
        '+patched other',
      ].join('\n'),
    },
    ctx,
  );
  assert.equal(blockedPatch.ok, false);
  assert.equal(blockedPatch.errorCode, 'todo_force_blocked');

  const blockedDelete = await callAgentTool('agent__delete', { path: 'other.txt' }, ctx);
  assert.equal(blockedDelete.ok, false);
  assert.equal(blockedDelete.errorCode, 'todo_force_blocked');

  const blockedMove = await callAgentTool('agent__move', { from: 'other.txt', to: 'moved.txt' }, ctx);
  assert.equal(blockedMove.ok, false);
  assert.equal(blockedMove.errorCode, 'todo_force_blocked');

  const blockedRename = await callAgentTool('agent__rename', { path: 'other.txt', name: 'renamed.txt' }, ctx);
  assert.equal(blockedRename.ok, false);
  assert.equal(blockedRename.errorCode, 'todo_force_blocked');

  const blockedCopy = await callAgentTool('agent__copy', { from: 'target.rs', to: 'copied.rs' }, ctx);
  assert.equal(blockedCopy.ok, false);
  assert.equal(blockedCopy.errorCode, 'todo_force_blocked');

  const blockedRun = await callAgentTool('agent__run', { command: 'echo bypass > other.txt' }, ctx);
  assert.equal(blockedRun.ok, false);
  assert.equal(blockedRun.errorCode, 'todo_force_blocked');

  // Editing the FORCED target file IS allowed!
  const allowedEdit = await callAgentTool(
    'agent__edit_file',
    { path: 'target.rs', old_string: 'fn old() {}', new_string: 'fn forced_ok() {}' },
    ctx,
  );
  assert.equal(allowedEdit.ok, true, allowedEdit.text);
  assert.match(readFileSync(path.join(TEMP_WS, 'target.rs'), 'utf8'), /fn forced_ok/);

  // Toggling Force OFF lifts the lock immediately in real time
  updateTodo(sessionId, ordinary.id, { forceLock: null });
  const nowAllowed = await callAgentTool('agent__write', { path: 'after_unlock.rs', content: 'ok\n' }, ctx);
  assert.equal(nowAllowed.ok, true, nowAllowed.text);
  assert.equal(existsSync(path.join(TEMP_WS, 'after_unlock.rs')), true);
});

test('HTTP routes: user creates contracted todos, toggles Force live, and decides contract gate with inline edits', async () => {
  const express = (await import('express')).default;
  const { todosRouter } = await import('../server/todos/routes.js');
  const { agentRouter } = await import('../server/agents/routes.js');
  const { HttpError } = await import('../server/http.js');
  const { callAgentTool } = await import('../server/agents/tools/dispatcher.js');
  const { addWorkspace, setActiveWorkspace } = await import('../server/agents/workspace.js');

  const app = express();
  app.use(express.json());
  app.use('/api/todos', todosRouter());
  app.use('/api/agent', agentRouter());
  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const status = err instanceof HttpError ? err.status : 500;
    const message = err instanceof Error ? err.message : 'Server error';
    res.status(status).json({ error: message });
  });

  const server = app.listen(0);
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;
  const sessionId = 'session-http-routes';
  const ws = addWorkspace(TEMP_WS, 'http-ws');
  setActiveWorkspace(ws.id, sessionId);

  try {
    // 1. User creates a contracted todo via POST /api/todos
    const createRes = await fetch(`${base}/api/todos`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        session: sessionId,
        text: 'Deliver exact module',
        priority: 'high',
        contract: { expectedFile: 'wanted.ts', minLines: 2, maxLines: 10 },
      }),
    });
    assert.equal(createRes.status, 201);
    const created = ((await createRes.json()) as { todo: { id: string; createdBy: string } }).todo;
    assert.equal(created.createdBy, 'user');

    // 2. Invalid contract patch returns HTTP 400 (zero silent fallback)
    const badPatch = await fetch(`${base}/api/todos/${created.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        session: sessionId,
        contract: { expectedFile: 'wanted.ts', minLines: 50, maxLines: 10 },
      }),
    });
    assert.equal(badPatch.status, 400);

    // 3. User activates Force lock via PATCH /api/todos/:id in real time
    const forceRes = await fetch(`${base}/api/todos/${created.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        session: sessionId,
        forceLock: { active: true, expectedFile: 'actual_delivered.ts' },
      }),
    });
    assert.equal(forceRes.status, 200);

    // Non-matching write blocked immediately; matching write succeeds
    const blocked = await callAgentTool('agent__write', { path: 'wrong_file.ts', content: 'x\n' }, { sessionId });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.errorCode, 'todo_force_blocked');

    const written = await callAgentTool(
      'agent__write',
      { path: 'actual_delivered.ts', content: 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\n' },
      { sessionId },
    );
    assert.equal(written.ok, true, written.text);

    // 4. Model submits actual_delivered.ts -> gate opens -> HTTP accept without edit returns 400 -> HTTP accept with inline edited contract returns 200!
    const completionPromise = callAgentTool(
      'agent__todo_update',
      { todo_id: created.id, state: 'completed', file: 'actual_delivered.ts' },
      {
        sessionId,
        onGateRequest: (req) => {
          void (async () => {
            const rejected400 = await fetch(`${base}/api/agent/gates/${req.id}/decision`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ verdict: 'accept', reason: '' }),
            });
            assert.equal(rejected400.status, 400);

            const accepted200 = await fetch(`${base}/api/agent/gates/${req.id}/decision`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                verdict: 'accept',
                reason: 'Name adjusted in popup',
                updatedContract: { expectedFile: 'actual_delivered.ts', minLines: 2, maxLines: 10 },
              }),
            });
            assert.equal(accepted200.status, 200);
          })();
        },
      },
    );

    const completion = await completionPromise;
    assert.equal(completion.ok, true, completion.text);

    // 5. Completing the todo automatically released its Force lock
    const afterDoneWrite = await callAgentTool('agent__write', { path: 'free_now.ts', content: 'ok\n' }, { sessionId });
    assert.equal(afterDoneWrite.ok, true, afterDoneWrite.text);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
