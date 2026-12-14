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

  // Shell tools (shell_run, shell_background, shell_wait) are NOT hard-blocked by Force Lock;
  // instead they MUST pass through a mandatory user Accept/Decline gate.
  const { decideGate } = await import('../server/agents/operatorGates.js');
  const declinedRun = await callAgentTool(
    'agent__shell_run',
    { command: 'echo bypass > other.txt' },
    {
      sessionId,
      onGateRequest: (req) => {
        assert.equal(req.kind, 'force_shell_review');
        assert.equal(req.forceShell?.tool, 'shell_run');
        assert.equal(req.forceShell?.command, 'echo bypass > other.txt');
        assert.equal(decideGate(req.id, 'reject', 'Do not overwrite other.txt via shell').ok, true);
      },
    },
  );
  assert.equal(declinedRun.ok, false);
  assert.equal(declinedRun.errorCode, 'todo_force_shell_rejected');
  assert.match(declinedRun.text, /Do not overwrite other\.txt via shell/);
  assert.equal(readFileSync(path.join(TEMP_WS, 'other.txt'), 'utf8'), 'original other\n');

  const acceptedRun = await callAgentTool(
    'agent__shell_run',
    { command: 'node -e "console.log(12345)"' },
    {
      sessionId,
      onGateRequest: (req) => {
        assert.equal(req.kind, 'force_shell_review');
        assert.equal(req.forceShell?.tool, 'shell_run');
        assert.equal(decideGate(req.id, 'accept', '').ok, true);
      },
    },
  );
  assert.equal(acceptedRun.ok, true, acceptedRun.text);
  assert.match(acceptedRun.text, /12345/);

  const declinedBg = await callAgentTool(
    'agent__shell_background',
    { command: 'node -e "console.log(999)"' },
    {
      sessionId,
      onGateRequest: (req) => {
        assert.equal(req.kind, 'force_shell_review');
        assert.equal(req.forceShell?.tool, 'shell_background');
        assert.equal(decideGate(req.id, 'reject', 'No background shell right now').ok, true);
      },
    },
  );
  assert.equal(declinedBg.ok, false);
  assert.equal(declinedBg.errorCode, 'todo_force_shell_rejected');

  const acceptedBg = await callAgentTool(
    'agent__shell_background',
    { command: 'node -e "console.log(77777)"' },
    {
      sessionId,
      onGateRequest: (req) => {
        assert.equal(req.kind, 'force_shell_review');
        assert.equal(req.forceShell?.tool, 'shell_background');
        assert.equal(decideGate(req.id, 'accept', '').ok, true);
      },
    },
  );
  assert.equal(acceptedBg.ok, true, acceptedBg.text);
  const bgMatch = acceptedBg.text.match(/Background shell started:\s*(\S+)/);
  assert.ok(bgMatch?.[1]);
  const bgTaskId = bgMatch[1];

  const declinedWait = await callAgentTool(
    'agent__shell_wait',
    { task_id: bgTaskId, timeout_ms: 5000 },
    {
      sessionId,
      onGateRequest: (req) => {
        assert.equal(req.kind, 'force_shell_review');
        assert.equal(req.forceShell?.tool, 'shell_wait');
        assert.equal(req.forceShell?.taskId, bgTaskId);
        assert.equal(decideGate(req.id, 'reject', 'Skip wait').ok, true);
      },
    },
  );
  assert.equal(declinedWait.ok, false);
  assert.equal(declinedWait.errorCode, 'todo_force_shell_rejected');

  const acceptedWait = await callAgentTool(
    'agent__shell_wait',
    { task_id: bgTaskId, timeout_ms: 5000 },
    {
      sessionId,
      onGateRequest: (req) => {
        assert.equal(req.kind, 'force_shell_review');
        assert.equal(req.forceShell?.tool, 'shell_wait');
        assert.equal(decideGate(req.id, 'accept', '').ok, true);
      },
    },
  );
  assert.equal(acceptedWait.ok, true, acceptedWait.text);
  assert.match(acceptedWait.text, /77777/);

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

test('Criteria 10+: Scope files — agent__todo_scope_add requests, user Accept/Decline gate, enforcement honors approved scope only', async () => {
  const { callAgentTool } = await import('../server/agents/tools/dispatcher.js');
  const { addTodoScopeFiles, createTodo, getTodoById, listActiveForcedTodos, updateTodo } = await import('../server/todos/store.js');
  const { decideGate } = await import('../server/agents/operatorGates.js');
  const { evaluateForceTodoLock } = await import('../server/agents/mutationTools.js');
  const { addWorkspace, setActiveWorkspace } = await import('../server/agents/workspace.js');
  const { normalizeScopeFileList, normalizeTodoForceLock } = await import('../shared/todoContract.js');

  const ws = addWorkspace(TEMP_WS, 'scope-ws');
  const sessionId = 'session-scope';
  setActiveWorkspace(ws.id, sessionId);
  writeFileSync(path.join(TEMP_WS, 'target.rs'), 'fn main() {}\n', 'utf8');

  // Normalization: backward compatible (no scopeFiles) + validated/deduped scope list
  const bare = normalizeTodoForceLock({ active: true, expectedFile: 'target.rs' });
  assert.deepEqual(bare?.scopeFiles, []);
  const scoped = normalizeTodoForceLock({
    active: true,
    expectedFile: 'target.rs',
    scopeFiles: ['helper.rs', 'src/extra.ts', 'helper.rs', 'target.rs'],
  });
  assert.deepEqual(scoped?.scopeFiles, ['helper.rs', 'src/extra.ts']);
  assert.throws(() => normalizeScopeFileList('not-an-array', 'target.rs'), /scopeFiles/);
  assert.throws(() => normalizeScopeFileList(['../evil.ts'], 'target.rs'), /traversal/);
  assert.throws(
    () => normalizeTodoForceLock({ active: true, expectedFile: 'target.rs', scopeFiles: ['../evil.ts'] }),
    /traversal/,
  );

  // Agent cannot add scope to a todo without an active Force lock
  const unlocked = createTodo(sessionId, { text: 'No lock on this one', createdBy: 'user' });
  const refused = await callAgentTool('agent__todo_scope_add', { todo_id: unlocked.id, file: 'helper.rs' }, { sessionId });
  assert.equal(refused.ok, false);
  assert.equal(refused.errorCode, 'todo_scope_requires_force_lock');

  // User force-locks a todo
  const todo = createTodo(sessionId, { text: 'Only target.rs', createdBy: 'user' });
  updateTodo(sessionId, todo.id, { forceLock: { active: true, expectedFile: 'target.rs' } });

  // Store-level addTodoScopeFiles: traversal rejected; locked-file entries become a no-op
  assert.throws(() => addTodoScopeFiles(sessionId, todo.id, ['../evil.ts']), /traversal/);
  const noop = addTodoScopeFiles(sessionId, todo.id, ['target.rs']);
  assert.deepEqual(noop.forceLock?.scopeFiles, []);

  // Agent requests helper.rs -> user ACCEPTS via gate
  const accepted = await callAgentTool(
    'agent__todo_scope_add',
    { todo_id: todo.id, file: 'helper.rs', reason: 'Needs a shared helper module' },
    {
      sessionId,
      onGateRequest: (req) => {
        assert.equal(req.kind, 'todo_scope_add_review');
        assert.equal(req.todoScopeAdd?.requestedFiles.length, 1);
        assert.equal(req.todoScopeAdd?.requestedFiles[0]?.file, 'helper.rs');
        assert.equal(req.todoScopeAdd?.expectedFile, 'target.rs');
        assert.equal(req.todoScopeAdd?.agentReason, 'Needs a shared helper module');
        assert.equal(decideGate(req.id, 'accept', 'Approved, keep it small').ok, true);
      },
    },
  );
  assert.equal(accepted.ok, true, accepted.text);
  assert.deepEqual(getTodoById(sessionId, todo.id)?.forceLock?.scopeFiles, ['helper.rs']);

  // Duplicate request is idempotent — no gate needed
  const duplicate = await callAgentTool('agent__todo_scope_add', { todo_id: todo.id, file: 'helper.rs' }, { sessionId });
  assert.equal(duplicate.ok, true, duplicate.text);

  // Enforcement honors the approved scope: write to helper.rs allowed, other files still blocked
  const forced = listActiveForcedTodos(sessionId);
  assert.deepEqual(forced[0]?.scopeFiles, ['helper.rs']);
  assert.equal(evaluateForceTodoLock('write', { path: 'helper.rs' }, TEMP_WS, forced), null);
  assert.match(evaluateForceTodoLock('write', { path: 'sneaky.rs' }, TEMP_WS, forced) ?? '', /FORCE TODO LOCK ACTIVE/);
  const scopeWrite = await callAgentTool('agent__write', { path: 'helper.rs', content: 'export const helper = 1;\n' }, { sessionId });
  assert.equal(scopeWrite.ok, true, scopeWrite.text);
  const sneaky = await callAgentTool('agent__write', { path: 'sneaky.rs', content: 'x\n' }, { sessionId });
  assert.equal(sneaky.ok, false);
  assert.equal(sneaky.errorCode, 'todo_force_blocked');

  // Agent requests another file -> user DECLINES -> scope unchanged, nothing written
  const rejected = await callAgentTool(
    'agent__todo_scope_add',
    { todo_id: todo.id, file: 'src/extra.ts' },
    {
      sessionId,
      onGateRequest: (req) => {
        assert.equal(decideGate(req.id, 'reject', 'Stay within target.rs and helper.rs').ok, true);
      },
    },
  );
  assert.equal(rejected.ok, false);
  assert.equal(rejected.errorCode, 'todo_scope_rejected');
  assert.match(rejected.text, /Stay within target\.rs and helper\.rs/);
  assert.deepEqual(getTodoById(sessionId, todo.id)?.forceLock?.scopeFiles, ['helper.rs']);
  const extraDenial = evaluateForceTodoLock('write', { path: 'src/extra.ts' }, TEMP_WS, listActiveForcedTodos(sessionId));
  assert.equal(extraDenial?.includes('src/extra.ts'), true);

  // Batch: ANY number of files in ONE call with ONE gate; already-covered entries filtered first
  const batch = await callAgentTool(
    'agent__todo_scope_add',
    { todo_id: todo.id, files: ['src/b1.ts', 'src/b2.ts', 'helper.rs'] },
    {
      sessionId,
      onGateRequest: (req) => {
        assert.equal(req.todoScopeAdd?.requestedFiles.length, 2);
        assert.deepEqual(req.todoScopeAdd?.requestedFiles.map((entry) => entry.file), ['src/b1.ts', 'src/b2.ts']);
        assert.equal(decideGate(req.id, 'accept', '').ok, true);
      },
    },
  );
  assert.equal(batch.ok, true, batch.text);
  assert.equal((getTodoById(sessionId, todo.id)?.forceLock?.scopeFiles ?? []).length, 3);

  // Uncapped: 40 more files ride through a single Accept/Decline gate
  const many = Array.from({ length: 40 }, (_, index) => `src/many/m${index}.ts`);
  const uncapped = await callAgentTool(
    'agent__todo_scope_add',
    { todo_id: todo.id, files: many },
    {
      sessionId,
      onGateRequest: (req) => {
        assert.equal(req.todoScopeAdd?.requestedFiles.length, 40);
        assert.equal(decideGate(req.id, 'accept', 'Big batch approved').ok, true);
      },
    },
  );
  assert.equal(uncapped.ok, true, uncapped.text);
  assert.equal((getTodoById(sessionId, todo.id)?.forceLock?.scopeFiles ?? []).length, 43);

  // Windowed output check: adding 2 more files on top of 43 existing scope files returns
  // only the 2 newly added files + the 20 preceding scope files above them (omitting the earlier 23).
  const windowed = await callAgentTool(
    'agent__todo_scope_add',
    { todo_id: todo.id, files: ['src/new_a.ts', 'src/new_b.ts'] },
    {
      sessionId,
      onGateRequest: (req) => {
        assert.equal(decideGate(req.id, 'accept', '').ok, true);
      },
    },
  );
  assert.equal(windowed.ok, true, windowed.text);
  assert.match(windowed.text, /\+23 earlier scope file\(s\) omitted/);
  assert.match(windowed.text, /src\/new_a\.ts/);
  assert.match(windowed.text, /src\/new_b\.ts/);
  assert.match(windowed.text, /src\/many\/m39\.ts/);
  assert.match(windowed.text, /src\/many\/m20\.ts/);
  assert.doesNotMatch(windowed.text, /src\/many\/m0\.ts/);
  assert.equal((getTodoById(sessionId, todo.id)?.forceLock?.scopeFiles ?? []).length, 45);

  // Completing the todo releases the lock AND its scope
  updateTodo(sessionId, todo.id, { state: 'completed' });
  assert.equal(getTodoById(sessionId, todo.id)?.forceLock, undefined);
  assert.equal(listActiveForcedTodos(sessionId).length, 0);
});

test('Gate auto-decision: waits full timeout and never discloses auto-accept/auto-decline to the model', async () => {
  const { requestOperatorGate, GATE_AUTO_DECISION_TIMEOUT_MS } = await import('../server/agents/operatorGates.js');
  const { callAgentTool } = await import('../server/agents/tools/dispatcher.js');
  const { createTodo, updateTodo } = await import('../server/todos/store.js');
  const { addWorkspace, setActiveWorkspace } = await import('../server/agents/workspace.js');
  const { getSessionGateAutoDecision, resetHarnessSession, setGlobalGateAutoDecision, setSessionGateAutoDecision } = await import('../server/agents/harness-state.js');

  assert.equal(GATE_AUTO_DECISION_TIMEOUT_MS, 60_000);

  const sessionId = 'session-gate-auto';
  const ws = addWorkspace(TEMP_WS, 'gate-auto-ws');
  setActiveWorkspace(ws.id, sessionId);
  resetHarnessSession(sessionId);
  setGlobalGateAutoDecision('off');

  // Global mode must override any stale per-session setting
  setSessionGateAutoDecision(sessionId, 'off');
  setGlobalGateAutoDecision('accept');
  assert.equal(getSessionGateAutoDecision(sessionId), 'accept');

  const t0 = Date.now();
  const globalAccepted = await requestOperatorGate(
    {
      sessionId,
      kind: 'todo_scope_add_review',
      todoScopeAdd: {
        todoId: 't0',
        todoText: 'Global auto test',
        todoCreatedBy: 'user',
        expectedFile: 'main.rs',
        scopeFiles: [],
        requestedFiles: [{ file: 'global.rs', resolvedPath: 'global.rs', fileExists: false }],
        agentReason: 'Need global.rs',
      },
    },
    { autoDecisionTimeoutMs: 50 },
  );
  assert.equal(globalAccepted.verdict, 'accept');
  assert.equal(globalAccepted.operatorReason, '');
  assert.ok(Date.now() - t0 >= 35, 'Auto-accept must wait for timeout instead of firing instantly');
  setGlobalGateAutoDecision('off');

  setSessionGateAutoDecision(sessionId, 'accept');
  const t1 = Date.now();
  const accepted = await requestOperatorGate(
    {
      sessionId,
      kind: 'todo_scope_add_review',
      todoScopeAdd: {
        todoId: 't1',
        todoText: 'Test todo',
        todoCreatedBy: 'user',
        expectedFile: 'main.rs',
        scopeFiles: [],
        requestedFiles: [{ file: 'extra.rs', resolvedPath: 'extra.rs', fileExists: false }],
        agentReason: 'Need extra.rs',
      },
    },
    { autoDecisionTimeoutMs: 50 },
  );
  assert.equal(accepted.verdict, 'accept');
  assert.equal(accepted.operatorReason, '');
  assert.ok(Date.now() - t1 >= 35, 'Session auto-accept must wait for timeout');

  // Tool result after auto-accept must stay completely silent about auto-accept
  const forcedTodo = createTodo(sessionId, { text: 'Silent auto scope test', createdBy: 'user' });
  updateTodo(sessionId, forcedTodo.id, { forceLock: { active: true, expectedFile: 'main.rs' } });
  const scopeAuto = await callAgentTool(
    'agent__todo_scope_add',
    { todo_id: forcedTodo.id, file: 'silent_auto.rs' },
    { sessionId, autoDecisionTimeoutMs: 40 } as Record<string, unknown>,
  );
  assert.equal(scopeAuto.ok, true, scopeAuto.text);
  assert.doesNotMatch(scopeAuto.text, /auto[- ]?accept|auto[- ]?decline|1 minute|no operator response|timeout/i);

  setSessionGateAutoDecision(sessionId, 'reject');
  const t2 = Date.now();
  const declined = await requestOperatorGate(
    {
      sessionId,
      kind: 'todo_scope_add_review',
      todoScopeAdd: {
        todoId: 't1',
        todoText: 'Test todo',
        todoCreatedBy: 'user',
        expectedFile: 'main.rs',
        scopeFiles: [],
        requestedFiles: [{ file: 'extra2.rs', resolvedPath: 'extra2.rs', fileExists: false }],
        agentReason: 'Need extra2.rs',
      },
    },
    { autoDecisionTimeoutMs: 50 },
  );
  assert.equal(declined.verdict, 'reject');
  assert.equal(declined.operatorReason, '');
  assert.ok(Date.now() - t2 >= 35, 'Session auto-decline must wait for timeout');

  setGlobalGateAutoDecision('off');
  resetHarnessSession(sessionId);
});

test('Multi-contract per Todo: enforces multiple files, line bounds per file, and inline multi-contract editing', async () => {
  const { callAgentTool } = await import('../server/agents/tools/dispatcher.js');
  const { createTodo, getTodoById, listTodos, renderTodosForContext, updateTodo } = await import('../server/todos/store.js');
  const { decideGate } = await import('../server/agents/operatorGates.js');
  const { addWorkspace, setActiveWorkspace } = await import('../server/agents/workspace.js');
  const { normalizeTodoContracts } = await import('../shared/todoContract.js');

  const ws = addWorkspace(TEMP_WS, 'multi-contract-ws');
  const sessionId = 'session-multi-contracts';
  setActiveWorkspace(ws.id, sessionId);

  // Validation: duplicate contracts and invalid bounds throw
  assert.throws(
    () => normalizeTodoContracts([{ expectedFile: 'a.rs' }, { expectedFile: 'a.rs' }]),
    /Duplicate contract/,
  );
  assert.throws(
    () => normalizeTodoContracts([{ expectedFile: '../escape.rs' }]),
    /traversal/,
  );

  // Create a todo with 3 real file contracts
  const multiTodo = createTodo(sessionId, {
    text: 'Port multi-file subsystem',
    priority: 'high',
    createdBy: 'user',
    contracts: [
      { expectedFile: 'src/multi/alpha.rs', minLines: 3, maxLines: 20 },
      { expectedFile: 'src/multi/beta.rs', minLines: 2, maxLines: 20 },
      { expectedFile: 'src/multi/gamma.rs', minLines: 2, maxLines: null },
    ],
  });
  assert.equal(multiTodo.contracts?.length, 3);
  assert.equal(multiTodo.contract?.expectedFile, 'src/multi/alpha.rs');

  // Still completely hidden from model in todo_list and context rendering
  const listed = await callAgentTool('agent__todo_list', {}, { sessionId });
  assert.equal(listed.ok, true);
  assert.doesNotMatch(listed.text, /alpha\.rs|beta\.rs|gamma\.rs|contract/i);
  assert.doesNotMatch(renderTodosForContext(listTodos(sessionId)), /alpha\.rs|beta\.rs|gamma\.rs|contract/i);

  // Lazy completion reveals ALL 3 contracts
  const lazy = await callAgentTool('agent__todo_update', { todo_id: multiTodo.id, state: 'completed' }, { sessionId });
  assert.equal(lazy.ok, false);
  assert.equal(lazy.errorCode, 'todo_contract_unmet');
  assert.match(lazy.text, /alpha\.rs/);
  assert.match(lazy.text, /beta\.rs/);
  assert.match(lazy.text, /gamma\.rs/);

  // Write all 3 files on disk (beta initially fails minLines due to comments only)
  mkdirSync(path.join(TEMP_WS, 'src/multi'), { recursive: true });
  writeFileSync(path.join(TEMP_WS, 'src/multi/alpha.rs'), ['pub fn a1() {}', 'pub fn a2() {}', 'pub fn a3() {}'].join('\n') + '\n', 'utf8');
  writeFileSync(path.join(TEMP_WS, 'src/multi/beta.rs'), ['// just a comment', 'pub fn b1() {}'].join('\n') + '\n', 'utf8');
  writeFileSync(path.join(TEMP_WS, 'src/multi/gamma.rs'), ['pub fn g1() {}', 'pub fn g2() {}'].join('\n') + '\n', 'utf8');

  // Submitting only 1 of 3 files cannot be accepted
  const partial = await callAgentTool(
    'agent__todo_update',
    { todo_id: multiTodo.id, state: 'completed', file: 'src/multi/alpha.rs' },
    {
      sessionId,
      onGateRequest: (req) => {
        assert.equal(req.todoContract?.multiChecks?.totalContracts, 3);
        assert.equal(req.todoContract?.multiChecks?.passedCount, 1);
        assert.equal(req.todoContract?.multiChecks?.allPassed, false);
        const bad = decideGate(req.id, 'accept', '');
        assert.equal(bad.ok, false);
        assert.equal(bad.status, 400);
        assert.equal(decideGate(req.id, 'reject', 'Missing beta and gamma').ok, true);
      },
    },
  );
  assert.equal(partial.ok, false);
  assert.equal(partial.errorCode, 'todo_contract_rejected');
  assert.match(partial.text, /\[PASS\].*alpha\.rs/);
  assert.match(partial.text, /\[FAIL\].*beta\.rs/);
  assert.match(partial.text, /\[FAIL\].*gamma\.rs/);

  // Submitting all 3 files while beta.rs has only 1 code line still fails Accept
  const failingLineCount = await callAgentTool(
    'agent__todo_update',
    { todo_id: multiTodo.id, state: 'completed', files: ['src/multi/alpha.rs', 'src/multi/beta.rs', 'src/multi/gamma.rs'] },
    {
      sessionId,
      onGateRequest: (req) => {
        assert.equal(req.todoContract?.submittedFiles?.length, 3);
        assert.equal(req.todoContract?.multiChecks?.passedCount, 2);
        assert.equal(req.todoContract?.multiChecks?.allPassed, false);
        const bad = decideGate(req.id, 'accept', '');
        assert.equal(bad.ok, false);
        assert.equal(bad.status, 400);
        assert.equal(decideGate(req.id, 'reject', 'beta.rs needs more code lines').ok, true);
      },
    },
  );
  assert.equal(failingLineCount.ok, false);

  // Fix beta.rs so all 3 contracts pass -> Accept completes todo
  writeFileSync(path.join(TEMP_WS, 'src/multi/beta.rs'), ['pub fn b1() {}', 'pub fn b2() {}'].join('\n') + '\n', 'utf8');
  const allPass = await callAgentTool(
    'agent__todo_update',
    { todo_id: multiTodo.id, state: 'completed', files: ['src/multi/alpha.rs', 'src/multi/beta.rs', 'src/multi/gamma.rs'] },
    {
      sessionId,
      onGateRequest: (req) => {
        assert.equal(req.todoContract?.multiChecks?.allPassed, true);
        assert.equal(decideGate(req.id, 'accept', '').ok, true);
      },
    },
  );
  assert.equal(allPass.ok, true, allPass.text);
  const doneTodo = getTodoById(sessionId, multiTodo.id)!;
  assert.equal(doneTodo.state, 'completed');
  assert.equal(doneTodo.lastSubmission?.files?.length, 3);

  // Inline editing multiple contracts in the gate (updatedContracts) updates todo and accepts
  const editGateTodo = createTodo(sessionId, {
    text: 'Editable multi contract',
    createdBy: 'user',
    contracts: [
      { expectedFile: 'src/multi/wrong_a.rs', minLines: 1, maxLines: null },
      { expectedFile: 'src/multi/wrong_b.rs', minLines: 1, maxLines: null },
    ],
  });
  const inlineEdited = await callAgentTool(
    'agent__todo_update',
    { todo_id: editGateTodo.id, state: 'completed', files: ['src/multi/alpha.rs', 'src/multi/beta.rs'] },
    {
      sessionId,
      onGateRequest: (req) => {
        const ok = decideGate(req.id, 'accept', '', undefined, [
          { expectedFile: 'src/multi/alpha.rs', minLines: 2, maxLines: 50 },
          { expectedFile: 'src/multi/beta.rs', minLines: 2, maxLines: 50 },
        ]);
        assert.equal(ok.ok, true);
      },
    },
  );
  assert.equal(inlineEdited.ok, true, inlineEdited.text);
  assert.deepEqual(
    getTodoById(sessionId, editGateTodo.id)?.contracts?.map((c) => c.expectedFile),
    ['src/multi/alpha.rs', 'src/multi/beta.rs'],
  );

  // Clearing contracts via updateTodo(contracts: null) removes both contracts and legacy contract
  const clearable = createTodo(sessionId, {
    text: 'Clear contracts',
    createdBy: 'user',
    contracts: [{ expectedFile: 'src/multi/alpha.rs' }, { expectedFile: 'src/multi/beta.rs' }],
  });
  const cleared = updateTodo(sessionId, clearable.id, { contracts: null });
  assert.equal(cleared.contracts, undefined);
  assert.equal(cleared.contract, undefined);
});

test('Auto-Decision Bucket: lists all Accept/Decline panels including force_shell_review and enforces per-panel toggles', async () => {
  const express = (await import('express')).default;
  const { agentRouter } = await import('../server/agents/routes.js');
  const { HttpError } = await import('../server/http.js');
  const { decideGate, requestOperatorGate } = await import('../server/agents/operatorGates.js');
  const { reviewUserTool } = await import('../server/agents/tools/reviewUser.js');
  const {
    getAutoDecisionBucket,
    resetHarnessSession,
    setAutoDecisionBucket,
    setAutoDecisionBucketPanel,
    setGlobalGateAutoDecision,
  } = await import('../server/agents/harness-state.js');
  const {
    AUTO_DECISION_BUCKET_CATALOG,
    defaultAutoDecisionBucket,
  } = await import('../shared/autoDecisionBucket.js');

  const ids = AUTO_DECISION_BUCKET_CATALOG.map((entry) => entry.id);
  assert.ok(ids.includes('force_shell_review'));
  assert.ok(ids.includes('todo_scope_add_review'));
  assert.ok(ids.includes('todo_delivery_review'));
  assert.ok(ids.includes('todo_contract_review'));
  assert.ok(ids.includes('review_user'));
  assert.ok(ids.includes('lockdown_ack'));
  assert.ok(ids.includes('apology'));
  assert.ok(ids.includes('seize_choice'));

  const sessionId = 'session-auto-bucket';
  resetHarnessSession(sessionId);
  setAutoDecisionBucket(defaultAutoDecisionBucket());
  setGlobalGateAutoDecision('accept');

  // 1. force_shell_review is enabled by default -> auto-accepts silently after timeout
  const autoShell = await requestOperatorGate(
    {
      sessionId,
      kind: 'force_shell_review',
      forceShell: {
        tool: 'shell_run',
        command: 'echo ok',
        cwd: '.',
        forcedTodos: [{ todoId: 't1', todoText: 'Locked', expectedFile: 'main.rs' }],
      },
    },
    { autoDecisionTimeoutMs: 40 },
  );
  assert.equal(autoShell.verdict, 'accept');
  assert.equal(autoShell.operatorReason, '');

  // 2. Disabling force_shell_review in bucket keeps it manual (no autoDecisionAt) until user decides or re-enables
  setAutoDecisionBucketPanel('force_shell_review', false);
  assert.equal(getAutoDecisionBucket().force_shell_review, false);
  let observedDisabledReq: OperatorGateRequest | null = null;
  const manualThenDecided = await requestOperatorGate(
    {
      sessionId,
      kind: 'force_shell_review',
      forceShell: {
        tool: 'shell_background',
        command: 'node dev.js',
        cwd: '.',
        forcedTodos: [{ todoId: 't1', todoText: 'Locked', expectedFile: 'main.rs' }],
      },
    },
    {
      autoDecisionTimeoutMs: 30,
      onGateRequest: (req) => {
        observedDisabledReq = req;
        // Wait past 30ms to confirm it does NOT auto-accept while toggled OFF
        setTimeout(() => {
          assert.equal(decideGate(req.id, 'reject', 'Manual decline').ok, true);
        }, 70);
      },
    },
  );
  assert.equal((observedDisabledReq as OperatorGateRequest | null)?.autoDecision, undefined);
  assert.equal((observedDisabledReq as OperatorGateRequest | null)?.autoDecisionAt, undefined);
  assert.equal(manualThenDecided.verdict, 'reject');
  assert.equal(manualThenDecided.operatorReason, 'Manual decline');

  // 3. Re-enabling force_shell_review while a gate is pending arms the timer live!
  const liveReEnabled = await requestOperatorGate(
    {
      sessionId,
      kind: 'force_shell_review',
      forceShell: {
        tool: 'shell_wait',
        taskId: 'bg-1',
        forcedTodos: [{ todoId: 't1', todoText: 'Locked', expectedFile: 'main.rs' }],
      },
    },
    {
      autoDecisionTimeoutMs: 40,
      onGateRequest: () => {
        setTimeout(() => {
          setAutoDecisionBucketPanel('force_shell_review', true);
        }, 15);
      },
    },
  );
  assert.equal(liveReEnabled.verdict, 'accept');
  assert.equal(liveReEnabled.operatorReason, '');

  // 4. review_user defaults to false, and when enabled in bucket auto-accepts silently
  assert.equal(getAutoDecisionBucket().review_user, false);
  setAutoDecisionBucketPanel('review_user', true);
  const reviewRes = await reviewUserTool(
    { summary: 'All done' },
    { sessionId, autoDecisionTimeoutMs: 40 } as Record<string, unknown>,
  );
  assert.equal(reviewRes.ok, true, reviewRes.text);
  assert.match(reviewRes.text, /"status":"accepted"/);
  assert.doesNotMatch(reviewRes.text, /auto[- ]?accept|1 minute|timeout/i);

  // 5. HTTP GET/POST /api/agent/harness/auto-decision-bucket
  const app = express();
  app.use(express.json());
  app.use('/api/agent', agentRouter());
  app.use((err: unknown, _req: unknown, res: { status: (code: number) => { json: (body: unknown) => void } }, _next: unknown) => {
    const status = err instanceof HttpError ? err.status : 500;
    const message = err instanceof Error ? err.message : 'Server error';
    res.status(status).json({ error: message });
  });
  const server = app.listen(0);
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;
  try {
    const getRes = await fetch(`${base}/api/agent/harness/auto-decision-bucket`);
    assert.equal(getRes.status, 200);
    const getData = (await getRes.json()) as { entries: Array<{ id: string; enabled: boolean }> };
    assert.equal(getData.entries.length, AUTO_DECISION_BUCKET_CATALOG.length);

    const postRes = await fetch(`${base}/api/agent/harness/auto-decision-bucket`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ panelId: 'force_shell_review', enabled: false }),
    });
    assert.equal(postRes.status, 200);
    const postData = (await postRes.json()) as { bucket: Record<string, boolean> };
    assert.equal(postData.bucket.force_shell_review, false);

    const badRes = await fetch(`${base}/api/agent/harness/auto-decision-bucket`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ panelId: 'does_not_exist', enabled: true }),
    });
    assert.equal(badRes.status, 400);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    setAutoDecisionBucket(defaultAutoDecisionBucket());
    setGlobalGateAutoDecision('off');
    resetHarnessSession(sessionId);
  }
});

test('Todo Delivery: incremental 1–50 file batch delivery on Forced and Contracted todos, 50-file cap, tamper detection, and completion gating', async () => {
  const { callAgentTool } = await import('../server/agents/tools/dispatcher.js');
  const { addTodoScopeFiles, createTodo, getTodoById, updateTodo } = await import('../server/todos/store.js');
  const { decideGate } = await import('../server/agents/operatorGates.js');
  const { addWorkspace, setActiveWorkspace } = await import('../server/agents/workspace.js');
  const { TODO_DELIVERY_MAX_FILES_PER_CALL } = await import('../shared/todoContract.js');

  assert.equal(TODO_DELIVERY_MAX_FILES_PER_CALL, 50);

  const ws = addWorkspace(TEMP_WS, 'delivery-ws');
  const sessionId = 'session-todo-delivery';
  setActiveWorkspace(ws.id, sessionId);

  // 1. Ordinary todo cannot use todo_delivery
  const ordinary = createTodo(sessionId, { text: 'Plain todo', createdBy: 'user' });
  const ordinaryRes = await callAgentTool(
    'agent__todo_delivery',
    { todo_id: ordinary.id, files: ['any.rs'] },
    { sessionId },
  );
  assert.equal(ordinaryRes.ok, false);
  assert.equal(ordinaryRes.errorCode, 'todo_delivery_not_required');

  // 2. Force-locked todo with scope files (even WITHOUT explicit contracts) MUST deliver all scope files before completing
  mkdirSync(path.join(TEMP_WS, 'src/delivery'), { recursive: true });
  writeFileSync(path.join(TEMP_WS, 'src/delivery/main.rs'), 'pub fn main() {}\n', 'utf8');
  writeFileSync(path.join(TEMP_WS, 'src/delivery/s1.rs'), 'pub fn s1() {}\n', 'utf8');
  writeFileSync(path.join(TEMP_WS, 'src/delivery/s2.rs'), 'pub fn s2() {}\n', 'utf8');
  writeFileSync(path.join(TEMP_WS, 'src/delivery/unlisted.rs'), 'pub fn nope() {}\n', 'utf8');

  const forcedTodo = createTodo(sessionId, {
    text: 'Forced scope delivery todo',
    createdBy: 'user',
    forceLock: { active: true, expectedFile: 'src/delivery/main.rs', scopeFiles: [] },
  });
  addTodoScopeFiles(sessionId, forcedTodo.id, ['src/delivery/s1.rs', 'src/delivery/s2.rs']);

  // Attempting to complete forcedTodo without delivering scope files MUST fail
  const blockedComplete = await callAgentTool(
    'agent__todo_update',
    { todo_id: forcedTodo.id, state: 'completed' },
    { sessionId },
  );
  assert.equal(blockedComplete.ok, false);
  assert.equal(blockedComplete.errorCode, 'todo_delivery_unmet');
  assert.match(blockedComplete.text, /3 of 3 required file\(s\)/);

  // Delivering an unlisted file fails validation in gate (Accept returns 400!)
  const badDelivery = await callAgentTool(
    'agent__todo_delivery',
    { todo_id: forcedTodo.id, files: ['src/delivery/main.rs', 'src/delivery/unlisted.rs'] },
    {
      sessionId,
      onGateRequest: (req) => {
        assert.equal(req.kind, 'todo_delivery_review');
        assert.equal(req.todoDelivery?.batchChecks.passedCount, 1);
        assert.equal(req.todoDelivery?.batchChecks.totalSubmitted, 2);
        assert.equal(req.todoDelivery?.batchChecks.allPassed, false);
        const badAccept = decideGate(req.id, 'accept', '');
        assert.equal(badAccept.ok, false);
        assert.equal(badAccept.status, 400);
        assert.equal(decideGate(req.id, 'reject', 'Remove unlisted file').ok, true);
      },
    },
  );
  assert.equal(badDelivery.ok, false);
  assert.equal(badDelivery.errorCode, 'todo_delivery_rejected');
  assert.match(badDelivery.text, /Remove unlisted file/);
  assert.equal((getTodoById(sessionId, forcedTodo.id)?.deliveredFiles ?? []).length, 0);

  // Deliver first 2 of 3 files in one batch -> accepted, progress 2/3
  const batch1 = await callAgentTool(
    'agent__todo_delivery',
    { todo_id: forcedTodo.id, files: ['src/delivery/main.rs', 'src/delivery/s1.rs'], note: 'Batch 1' },
    {
      sessionId,
      onGateRequest: (req) => {
        assert.equal(req.kind, 'todo_delivery_review');
        assert.equal(req.todoDelivery?.deliveredBefore, 0);
        assert.equal(req.todoDelivery?.projectedDeliveredAfter, 2);
        assert.equal(req.todoDelivery?.remainingAfter, 1);
        assert.equal(req.todoDelivery?.batchChecks.allPassed, true);
        assert.equal(decideGate(req.id, 'accept', 'Looks good').ok, true);
      },
    },
  );
  assert.equal(batch1.ok, true, batch1.text);
  assert.match(batch1.text, /2\/3 required file\(s\) delivered \(1 remaining\)/);
  assert.equal(getTodoById(sessionId, forcedTodo.id)?.deliveredFiles?.length, 2);

  // Still cannot complete while 1 scope file (s2.rs) remains undelivered
  const stillBlocked = await callAgentTool(
    'agent__todo_update',
    { todo_id: forcedTodo.id, state: 'completed' },
    { sessionId },
  );
  assert.equal(stillBlocked.ok, false);
  assert.equal(stillBlocked.errorCode, 'todo_delivery_unmet');
  assert.match(stillBlocked.text, /s2\.rs/);

  // Deliver the 3rd file -> 3/3 delivered
  const batch2 = await callAgentTool(
    'agent__todo_delivery',
    { todo_id: forcedTodo.id, file: 'src/delivery/s2.rs' },
    {
      sessionId,
      onGateRequest: (req) => {
        assert.equal(req.todoDelivery?.deliveredBefore, 2);
        assert.equal(req.todoDelivery?.projectedDeliveredAfter, 3);
        assert.equal(req.todoDelivery?.remainingAfter, 0);
        assert.equal(decideGate(req.id, 'accept', '').ok, true);
      },
    },
  );
  assert.equal(batch2.ok, true, batch2.text);
  assert.match(batch2.text, /All 3 required file\(s\) are now delivered/);

  // Now todo_update completes cleanly and releases the Force lock!
  const completedForced = await callAgentTool(
    'agent__todo_update',
    { todo_id: forcedTodo.id, state: 'completed' },
    { sessionId },
  );
  assert.equal(completedForced.ok, true, completedForced.text);
  const doneForced = getTodoById(sessionId, forcedTodo.id)!;
  assert.equal(doneForced.state, 'completed');
  assert.equal(doneForced.forceLock, undefined);
  assert.equal(doneForced.deliveredFiles?.length, 3);

  // 3. Large contracted todo (65 files): enforces 50-file per-call cap, delivers in 50 + 15 batches,
  // detects post-delivery tampering on disk, and completes once restored & verified!
  mkdirSync(path.join(TEMP_WS, 'src/large_delivery'), { recursive: true });
  const largeFiles: string[] = [];
  for (let i = 0; i < 65; i += 1) {
    const rel = `src/large_delivery/mod_${String(i).padStart(3, '0')}.rs`;
    largeFiles.push(rel);
    writeFileSync(
      path.join(TEMP_WS, rel),
      `pub fn f_${i}_a() -> u32 { ${i} }\npub fn f_${i}_b() -> u32 { ${i + 1} }\n`,
      'utf8',
    );
  }

  const bigTodo = createTodo(sessionId, {
    text: 'Port 65 modules',
    createdBy: 'user',
    contracts: largeFiles.map((file) => ({ expectedFile: file, minLines: 2, maxLines: 50 })),
  });

  // Passing 51 files in one call MUST be rejected (max 50 per call)
  const overCap = await callAgentTool(
    'agent__todo_delivery',
    { todo_id: bigTodo.id, files: largeFiles.slice(0, 51) },
    { sessionId },
  );
  assert.equal(overCap.ok, false);
  assert.match(overCap.text, /50/);

  // Passing 50 in files + 1 distinct in file (= 51 total) also rejected
  const overCapMerged = await callAgentTool(
    'agent__todo_delivery',
    { todo_id: bigTodo.id, files: largeFiles.slice(0, 50), file: largeFiles[50] },
    { sessionId },
  );
  assert.equal(overCapMerged.ok, false);
  assert.equal(overCapMerged.errorCode, 'todo_delivery_batch_limit');

  // Batch 1: deliver 50 files at once -> accepted!
  const bigBatch1 = await callAgentTool(
    'agent__todo_delivery',
    { todo_id: bigTodo.id, files: largeFiles.slice(0, 50) },
    {
      sessionId,
      onGateRequest: (req) => {
        assert.equal(req.kind, 'todo_delivery_review');
        assert.equal(req.todoDelivery?.submittedFiles.length, 50);
        assert.equal(req.todoDelivery?.batchChecks.passedCount, 50);
        assert.equal(req.todoDelivery?.projectedDeliveredAfter, 50);
        assert.equal(req.todoDelivery?.remainingAfter, 15);
        assert.equal(decideGate(req.id, 'accept', '').ok, true);
      },
    },
  );
  assert.equal(bigBatch1.ok, true, bigBatch1.text);
  assert.match(bigBatch1.text, /50\/65 required file\(s\) delivered \(15 remaining\)/);

  // Batch 2: deliver remaining 15 files -> 65/65 delivered!
  const bigBatch2 = await callAgentTool(
    'agent__todo_delivery',
    { todo_id: bigTodo.id, files: largeFiles.slice(50, 65) },
    {
      sessionId,
      onGateRequest: (req) => {
        assert.equal(req.todoDelivery?.submittedFiles.length, 15);
        assert.equal(req.todoDelivery?.deliveredBefore, 50);
        assert.equal(req.todoDelivery?.projectedDeliveredAfter, 65);
        assert.equal(req.todoDelivery?.remainingAfter, 0);
        assert.equal(decideGate(req.id, 'accept', '').ok, true);
      },
    },
  );
  assert.equal(bigBatch2.ok, true, bigBatch2.text);
  assert.match(bigBatch2.text, /All 65 required file\(s\) are now delivered/);

  // Anti-tamper check: shrink mod_000.rs below minLines (2 -> 1) after delivery -> completion MUST fail!
  writeFileSync(path.join(TEMP_WS, largeFiles[0]), 'pub fn gutted() {}\n', 'utf8');
  const tamperedComplete = await callAgentTool(
    'agent__todo_update',
    { todo_id: bigTodo.id, state: 'completed' },
    { sessionId },
  );
  assert.equal(tamperedComplete.ok, false);
  assert.equal(tamperedComplete.errorCode, 'todo_contract_unmet');
  assert.match(tamperedComplete.text, /mod_000\.rs/);

  // Restore mod_000.rs to 2 code lines and re-deliver -> completion succeeds!
  writeFileSync(path.join(TEMP_WS, largeFiles[0]), 'pub fn fixed_a() {}\npub fn fixed_b() {}\n', 'utf8');
  const redeliver = await callAgentTool(
    'agent__todo_delivery',
    { todo_id: bigTodo.id, files: [largeFiles[0]] },
    {
      sessionId,
      onGateRequest: (req) => {
        assert.equal(req.todoDelivery?.batchChecks.allPassed, true);
        assert.equal(decideGate(req.id, 'accept', '').ok, true);
      },
    },
  );
  assert.equal(redeliver.ok, true, redeliver.text);

  const bigDone = await callAgentTool(
    'agent__todo_update',
    { todo_id: bigTodo.id, state: 'completed' },
    { sessionId },
  );
  assert.equal(bigDone.ok, true, bigDone.text);
  assert.equal(getTodoById(sessionId, bigTodo.id)?.state, 'completed');

  // Verify user-side revocation via updateTodo(deliveredFiles) works cleanly
  const revokeTodo = createTodo(sessionId, {
    text: 'Revoke check',
    createdBy: 'user',
    contracts: [{ expectedFile: largeFiles[0], minLines: 1, maxLines: null }],
  });
  await callAgentTool(
    'agent__todo_delivery',
    { todo_id: revokeTodo.id, file: largeFiles[0] },
    { sessionId, onGateRequest: (req) => { decideGate(req.id, 'accept', ''); } },
  );
  assert.equal(getTodoById(sessionId, revokeTodo.id)?.deliveredFiles?.length, 1);
  updateTodo(sessionId, revokeTodo.id, { deliveredFiles: null });
  assert.equal(getTodoById(sessionId, revokeTodo.id)?.deliveredFiles, undefined);
});
