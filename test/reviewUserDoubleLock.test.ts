import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

const TEMP_HOME = mkdtempSync(path.join(tmpdir(), 'moriko-review-gate-'));
process.env.MORIKO_HOME = TEMP_HOME;

const { todoCreateTool, todoUpdateTool } = await import('../server/agents/tools/todos.js');
const {
  reviewUserTool,
  decideReviewUser,
  listPendingReviews,
} = await import('../server/agents/tools/reviewUser.js');
const { createTurnCompletionGate } = await import('../server/mcp/loop.js');
const streamRegistry = await import('../server/streamRegistry.js');
const {
  taskStartTool,
  listBgTasks,
  stopBgTaskAsUser,
} = await import('../server/agents/tools/bg-task.js');
const { addWorkspace, setActiveWorkspace } = await import('../server/agents/workspace.js');
const { decidePermission } = await import('../server/agents/permissions.js');

test.after(() => {
  streamRegistry._resetForTests();
  rmSync(TEMP_HOME, { recursive: true, force: true });
});

test('Double-Lock Gate blocks voluntary stop while todos are open, then requires review_user acceptance', async () => {
  const sessionId = 'session-double-lock-1';
  const gate = createTurnCompletionGate({ enabled: true, sessionId });

  const created = await todoCreateTool({ text: 'Build galaxy density check' }, { sessionId });
  assert.equal(created.ok, true);

  // Lock 1: open todo prevents voluntary stop.
  const blockedByTodo = gate.evaluateStop('stop');
  assert.ok(blockedByTodo, 'must block voluntary stop while todo is in_progress');
  assert.equal(blockedByTodo.reason, 'open_todos');
  assert.match(blockedByTodo.prompt, /TURN END BLOCKED/i);

  // Premature call to review_user while todo is still open must be refused.
  const prematureReview = await reviewUserTool({ summary: 'Done early?' }, { sessionId });
  assert.equal(prematureReview.ok, false);
  assert.equal(prematureReview.errorCode, 'open_todos_remaining');

  // Complete all todos.
  const { listTodos } = await import('../server/todos/store.js');
  const todoIds = listTodos(sessionId).map((item) => item.id);
  await todoUpdateTool({ todoIds, state: 'completed' }, { sessionId });

  // Lock 2: todos are completed, but review_user has not been accepted yet.
  const blockedByReview = gate.evaluateStop('stop');
  assert.ok(blockedByReview, 'must block voluntary stop until review_user is accepted');
  assert.equal(blockedByReview.reason, 'review_required');
  assert.match(blockedByReview.prompt, /review_user/);

  // Simulate user declining review_user with feedback.
  let requestedId = '';
  const declinedPromise = reviewUserTool(
    { summary: 'Initial galaxy build', checklist: ['Checked hero luminance'] },
    {
      sessionId,
      onReviewUserRequest: (req) => {
        requestedId = req.id;
      },
    },
  );

  await sleep(20);
  assert.ok(requestedId, 'review_user must emit a pending request');
  assert.equal(listPendingReviews(sessionId).some((req) => req.id === requestedId), true);

  const decidedDecline = decideReviewUser(requestedId, 'declined', 'Bintang di tepi masih kurang padat');
  assert.ok(decidedDecline);
  const declinedResult = await declinedPromise;
  assert.equal(declinedResult.ok, true);
  assert.match(declinedResult.text, /"status":"declined"/);
  assert.match(declinedResult.text, /Bintang di tepi masih kurang padat/);

  gate.observeFollowUp([
    {
      wireName: 'agent__review_user',
      text: declinedResult.text,
      ok: true,
    },
  ]);
  assert.equal(gate.reviewAccepted, false);
  const stillLocked = gate.evaluateStop('stop');
  assert.ok(stillLocked, 'declined review must keep turn completion locked');
  assert.equal(stillLocked.reason, 'review_required');

  // Simulate user accepting review_user on second attempt.
  let acceptedId = '';
  const acceptedPromise = reviewUserTool(
    { summary: 'Fixed edge star density' },
    {
      sessionId,
      onReviewUserRequest: (req) => {
        acceptedId = req.id;
      },
    },
  );
  await sleep(20);
  assert.ok(acceptedId);
  decideReviewUser(acceptedId, 'accepted', '');
  const acceptedResult = await acceptedPromise;
  assert.equal(acceptedResult.ok, true);
  assert.match(acceptedResult.text, /"status":"accepted"/);

  gate.observeFollowUp([
    {
      wireName: 'agent__review_user',
      text: acceptedResult.text,
      ok: true,
    },
  ]);
  assert.equal(gate.reviewAccepted, true);
  assert.equal(gate.evaluateStop('stop'), null, 'accepted review must unlock voluntary turn end');
});

test('touchStream updates lastFrameAt so SSE heartbeats keep streams alive', async () => {
  const streamId = 'stream-heartbeat-1';
  streamRegistry.createStream(
    streamId,
    {
      abortUpstream: () => undefined,
      onEnded: () => undefined,
    },
    { conversationId: 'conv-heartbeat' },
  );

  const before = streamRegistry.listLiveStreams().find((entry) => entry.id === streamId)?.lastFrameAt ?? 0;
  await sleep(25);
  streamRegistry.touchStream(streamId);
  const after = streamRegistry.listLiveStreams().find((entry) => entry.id === streamId)?.lastFrameAt ?? 0;

  assert.ok(after > before, 'touchStream must advance lastFrameAt');
  streamRegistry.finishStream(streamId);
});

test('taskStartTool background server survives per-run AbortSignal', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'moriko-bg-survive-'));
  const sessionId = 'session-bg-survive';
  let startedTaskId: string | null = null;

  try {
    const ws = addWorkspace(dir, 'temp');
    setActiveWorkspace(ws.id, sessionId);

    const scriptPath = path.join(dir, 'devserver.cjs');
    writeFileSync(scriptPath, 'setInterval(() => {}, 1000);\n', 'utf8');
    const cmd =
      process.platform === 'win32'
        ? `""${process.execPath.replace(/"/g, '""')}" "${scriptPath.replace(/"/g, '""')}""`
        : `'${process.execPath}' '${scriptPath}'`;

    const runAbort = new AbortController();
    const res = await taskStartTool(
      { command: cmd },
      {
        sessionId,
        terminalMode: 'auto',
        signal: runAbort.signal,
        onRequest: (req) => {
          decidePermission(req.id, true, false);
        },
      },
    );
    assert.equal(res.ok, true, res.text);

    const match = res.text.match(/Background task started:\s*([\w-]+)/);
    startedTaskId = match?.[1] ?? listBgTasks(sessionId)[0]?.id ?? null;
    assert.ok(startedTaskId, 'must capture started background task id');

    // Aborting the turn/run signal MUST NOT kill the background dev server!
    runAbort.abort();
    await sleep(250);

    const entry = listBgTasks(sessionId).find((item) => item.id === startedTaskId);
    assert.ok(entry, 'background task must remain registered');
    assert.equal(entry.running, true, 'background task must stay alive across run abort');
  } finally {
    if (startedTaskId) {
      await stopBgTaskAsUser(startedTaskId, sessionId).catch(() => undefined);
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
