import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

const TEMP_HOME = mkdtempSync(path.join(tmpdir(), 'moriko-live-tools-'));
process.env.MORIKO_HOME = TEMP_HOME;

test.after(() => {
  rmSync(TEMP_HOME, { recursive: true, force: true });
});

test('ToolBuildTracker emits normalized names immediately across parallel slots and name updates', async () => {
  const { ToolBuildTracker } = await import('../server/adapters/toolCallProgress.js');
  const tracker = new ToolBuildTracker();
  const emitted: Array<{
    type: string;
    count: number;
    bytes: number;
    tools: Array<{ index?: number; name: string; bytes: number; target?: string }>;
  }> = [];
  const onEvent = (ev: unknown) => {
    const rec = ev as { type: string; count: number; bytes: number; tools: Array<{ index?: number; name: string; bytes: number; target?: string }> };
    if (rec.type === 'tool_building') emitted.push(rec);
  };

  // Simulate Anthropic content_block_start for slot 0 and slot 1 back-to-back within 120ms,
  // followed by input_json_delta with empty name strings.
  tracker.ingest(0, 'agent__harness_choice', '');
  tracker.maybeEmit(onEvent, true);
  assert.equal(emitted.length, 1);
  assert.deepEqual(
    emitted[0]?.tools.map((t) => t.name),
    ['harness_choice'],
  );

  tracker.ingest(1, 'agent__read_file', '');
  tracker.maybeEmit(onEvent);
  assert.equal(emitted.length, 2, 'new parallel slot must emit immediately without waiting 120ms');
  assert.deepEqual(
    emitted[1]?.tools.map((t) => t.name),
    ['harness_choice', 'read_file'],
  );

  // Subsequent arg fragment within 120ms uses empty name string without losing slot names.
  tracker.ingest(1, '', '{"path":"src/components/Thread.tsx"}');
  tracker.maybeEmit(onEvent, true);
  assert.equal(emitted.length, 3);
  assert.equal(emitted[2]?.tools[1]?.name, 'read_file');
  assert.equal(emitted[2]?.tools[1]?.target, 'src/components/Thread.tsx');
  assert.ok((emitted[2]?.tools[1]?.bytes ?? 0) > 0);
});

test('executeCalls emits tool_call before tool_result for duplicate choice, journal replays, and unstreamed aborts', async () => {
  const loopMod = await import('../server/mcp/loop.js');
  const journalMod = await import('../server/agents/journal.js');

  const prepared = await loopMod.prepareTools(
    { useMcp: false, agentMode: true, terminalMode: 'off' },
    () => [],
  );

  // 1) Replayed agent call via job journal
  const run1 = 'run_prev_1';
  const run2 = 'run_curr_2';
  journalMod.jobStore.start({
    runId: run1,
    sessionId: 'conv-replay',
    providerId: 'openai',
    model: 'gpt-test',
    agentMode: true,
  });
  journalMod.withRun(run1, undefined, () => {
    journalMod.jobStore.recordCall({
      callId: 'call_old',
      wireName: 'agent__read_file',
      rawArgs: '{"path":"README.md"}',
      ok: true,
      text: 'cached readme output',
      durationMs: 12,
    });
  });
  journalMod.jobStore.end(run1, 'completed');

  journalMod.jobStore.start({
    runId: run2,
    sessionId: 'conv-replay',
    providerId: 'openai',
    model: 'gpt-test',
    agentMode: true,
  });

  const replayStreamed: Array<{ type: string; toolCallId?: string; toolName?: string }> = [];
  const replayExecuted = await journalMod.withRun(run2, run1, () =>
    loopMod.executeCalls(
      [
        {
          id: 'call_replay_1',
          wireName: 'agent__read_file',
          rawArgs: '{"path":"README.md"}',
        },
      ],
      prepared.byName,
      undefined,
      (ev) => replayStreamed.push({ type: ev.type, toolCallId: ev.toolCallId, toolName: ev.toolName }),
      'conv-replay',
    ),
  );
  journalMod.jobStore.end(run2, 'completed');

  assert.equal(replayStreamed[0]?.type, 'tool_call');
  assert.equal(replayStreamed[0]?.toolCallId, 'call_replay_1');
  assert.equal(replayStreamed[0]?.toolName, 'read_file');
  assert.equal(replayStreamed[1]?.type, 'tool_result');
  assert.equal(replayStreamed[1]?.toolCallId, 'call_replay_1');
  assert.equal(replayExecuted.events.filter((e) => e.type === 'tool_call').length, 1);
  assert.equal(replayExecuted.events.filter((e) => e.type === 'tool_result').length, 1);

  // 2) Duplicate agent__harness_choice in a single response
  const choicePrepared = await loopMod.prepareTools(
    {
      useMcp: false,
      agentMode: true,
      terminalMode: 'off',
      trust: { frozen: true, level: 2, strikes: 1 },
    },
    () => [],
  );
  const dupStreamed: Array<{ type: string; toolCallId?: string; ok?: boolean }> = [];
  await loopMod.executeCalls(
    [
      {
        id: 'choice_1',
        wireName: 'agent__harness_choice',
        rawArgs: '{"choice":"continue"}',
      },
      {
        id: 'choice_2',
        wireName: 'agent__harness_choice',
        rawArgs: '{"choice":"continue"}',
      },
    ],
    choicePrepared.byName,
    undefined,
    (ev) => dupStreamed.push({ type: ev.type, toolCallId: ev.toolCallId, ok: ev.ok }),
    'conv-dup',
  );
  const dupSecondCallIdx = dupStreamed.findIndex((e) => e.type === 'tool_call' && e.toolCallId === 'choice_2');
  const dupSecondResultIdx = dupStreamed.findIndex((e) => e.type === 'tool_result' && e.toolCallId === 'choice_2');
  assert.ok(dupSecondCallIdx >= 0, 'duplicate choice must still emit tool_call live');
  assert.ok(dupSecondResultIdx > dupSecondCallIdx, 'duplicate choice tool_result must follow its tool_call');

  // 3) Pre-aborted signal leaves unstreamed aborted calls without __streamed: true on tool_call
  const abortController = new AbortController();
  abortController.abort();
  const abortedStreamed: Array<{ type: string }> = [];
  const abortedExecuted = await loopMod.executeCalls(
    [
      {
        id: 'aborted_1',
        wireName: 'agent__read_file',
        rawArgs: '{"path":"a.ts"}',
      },
    ],
    prepared.byName,
    abortController.signal,
    (ev) => abortedStreamed.push({ type: ev.type }),
    'conv-abort',
  );
  assert.equal(abortedStreamed.length, 0);
  const abortedCallEv = abortedExecuted.events.find((e) => e.type === 'tool_call');
  assert.ok(abortedCallEv);
  assert.equal(abortedCallEv.__streamed, undefined);
});

test('startTurnMirror flushes tool_call and tool_result immediately without waiting flushIntervalMs', async () => {
  const storeMod = await import('../server/conversationStore.js');
  const { startTurnMirror } = await import('../server/turnMirror.js');

  const convId = 'conv-mirror-instant';
  storeMod.syncStoredConversations(
    [
      {
        id: convId,
        title: 'Mirror test',
        createdAt: 1000,
        updatedAt: 1000,
        rev: 1,
        providerId: 'openai',
        model: 'gpt-test',
        turns: [
          { id: 'u1', role: 'user', content: 'hi', createdAt: 1000 },
          { id: 'a1', role: 'assistant', content: '', createdAt: 1001, segments: [] },
        ],
      },
    ],
    [],
  );

  const mirror = startTurnMirror({
    conversationId: convId,
    turnId: 'a1',
    model: 'gpt-test',
    providerId: 'openai',
    flushIntervalMs: 60_000,
  });
  assert.ok(mirror);

  mirror.apply({
    type: 'tool_call',
    toolCallId: 'call_instant_1',
    serverName: 'Workspace',
    toolName: 'harness_choice',
    args: '{"choice":"continue"}',
  });

  const afterCall = storeMod.getStoredConversation(convId);
  const a1AfterCall = (afterCall?.turns as Array<{ id: string; segments?: Array<{ type: string; toolCallId?: string; summary?: string }> }>)
    .find((t) => t.id === 'a1');
  assert.equal(a1AfterCall?.segments?.length, 1);
  assert.equal(a1AfterCall?.segments?.[0]?.toolCallId, 'call_instant_1');
  assert.equal(a1AfterCall?.segments?.[0]?.summary, undefined);

  mirror.apply({
    type: 'tool_result',
    toolCallId: 'call_instant_1',
    serverName: 'Workspace',
    toolName: 'harness_choice',
    ok: true,
    summary: 'Recorded choice.',
  });

  const afterResult = storeMod.getStoredConversation(convId);
  const a1AfterResult = (afterResult?.turns as Array<{ id: string; segments?: Array<{ type: string; toolCallId?: string; summary?: string; ok?: boolean }> }>)
    .find((t) => t.id === 'a1');
  assert.equal(a1AfterResult?.segments?.[0]?.summary, 'Recorded choice.');
  assert.equal(a1AfterResult?.segments?.[0]?.ok, true);
});

test('keepLocalFullBody with preferServerLive adopts richer server mirror progress even when local.updatedAt is newer', async () => {
  const { keepLocalFullBody } = await import('../src/store/syncMerge.js');
  const baseSettings = {
    systemPrompt: '',
    useMcp: false,
    agentMode: true,
    terminalMode: 'off' as const,
  };
  const local = {
    id: 'c1',
    title: 'Test',
    createdAt: 1000,
    updatedAt: 5000,
    rev: 4,
    providerId: 'openai',
    model: 'gpt-test',
    settings: baseSettings,
    turns: [
      { id: 'u1', role: 'user' as const, content: 'go', createdAt: 1000 },
      {
        id: 'a1',
        role: 'assistant' as const,
        content: '',
        createdAt: 1001,
        segments: [
          { id: 's1', type: 'tool' as const, toolCallId: 'tc1', serverName: 'Workspace', toolName: 'read_file', summary: 'done', ok: true },
          { id: 's2', type: 'tool' as const, toolCallId: 'tc2', serverName: 'Workspace', toolName: 'harness_choice' },
        ],
      },
    ],
  };
  const fetched = {
    ...local,
    updatedAt: 4000,
    rev: 2,
    turns: [
      local.turns[0],
      {
        ...local.turns[1],
        segments: [
          local.turns[1].segments![0],
          { ...local.turns[1].segments![1], summary: 'Step 2 complete', ok: true },
          { id: 's3', type: 'tool' as const, toolCallId: 'tc3', serverName: 'Workspace', toolName: 'harness_choice', summary: 'Step 3 complete', ok: true },
        ],
      },
    ],
  };

  assert.equal(keepLocalFullBody(local, fetched, false), true);
  assert.equal(keepLocalFullBody(local, fetched, true), false);
});
