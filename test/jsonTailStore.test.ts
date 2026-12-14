import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

const TEMP_HOME = mkdtempSync(path.join(tmpdir(), 'moriko-json-tail-'));
process.env.MORIKO_HOME = TEMP_HOME;

test.after(() => {
  rmSync(TEMP_HOME, { recursive: true, force: true });
});

test('jsonTailStore appends segment batches at exact tail byte offset without altering prefix bytes', async () => {
  const { appendSegmentsToJsonTail, writeCanonicalConversationFile } = await import('../server/jsonTailStore.js');
  const filePath = path.join(TEMP_HOME, 'tail-direct.json');
  const initialRecord = {
    id: 'conv-tail-1',
    title: 'Long Agent Run',
    createdAt: 1000,
    updatedAt: 1000,
    turns: [
      { id: 'u1', role: 'user', content: 'Refactor everything', createdAt: 1000 },
      {
        id: 'a1',
        role: 'assistant',
        content: '',
        reasoning: '',
        createdAt: 1001,
        segments: [
          { type: 'tool', toolCallId: 't1', serverName: 'Workspace', toolName: 'read_file', summary: 'ok', ok: true },
        ],
      },
    ],
  };

  const cursor0 = await writeCanonicalConversationFile(filePath, initialRecord, 'a1');
  assert.ok(cursor0, 'cursor must be established for canonical active turn');
  const prefixBefore = readFileSync(filePath).subarray(0, cursor0.arrayCloseOffset);

  const batch1 = [
    { type: 'tool', toolCallId: 't2', serverName: 'Workspace', toolName: 'grep', summary: 'hits', ok: true },
    { type: 'tool', toolCallId: 't3', serverName: 'Workspace', toolName: 'edit_file', summary: 'patched', ok: true },
  ];
  const res1 = await appendSegmentsToJsonTail(cursor0, batch1);
  assert.equal(res1.ok, true);
  if (!res1.ok) return;

  const after1Raw = readFileSync(filePath);
  assert.equal(
    Buffer.compare(after1Raw.subarray(0, cursor0.arrayCloseOffset), prefixBefore),
    0,
    'prefix bytes before arrayCloseOffset must remain bit-for-bit untouched',
  );
  const parsed1 = JSON.parse(after1Raw.toString('utf8')) as { turns: Array<{ id: string; segments: Array<{ toolCallId: string }> }> };
  assert.deepEqual(parsed1.turns[1].segments.map((s) => s.toolCallId), ['t1', 't2', 't3']);

  const res2 = await appendSegmentsToJsonTail(res1.cursor, [
    { type: 'text', text: 'Done!' },
  ]);
  assert.equal(res2.ok, true);
  if (!res2.ok) return;
  const parsed2 = JSON.parse(readFileSync(filePath, 'utf8')) as { turns: Array<{ id: string; segments: Array<{ type: string }> }> };
  assert.equal(parsed2.turns[1].segments.length, 4);
  assert.equal(parsed2.turns[1].segments[3].type, 'text');

  // Corrupted or external rewrite must fail sentinel probe cleanly instead of corrupting the file.
  writeFileSync(filePath, `${readFileSync(filePath, 'utf8')}   `, 'utf8');
  const mismatch = await appendSegmentsToJsonTail(res2.cursor, [{ type: 'text', text: 'nope' }]);
  assert.equal(mismatch.ok, false);
});

test('turnMirror holds NVMe disk flush while tool_call is in-flight and appends batches via tail-seek once completed', async () => {
  const storeMod = await import('../server/conversationStore.js');
  const { startTurnMirror } = await import('../server/turnMirror.js');
  const pathsMod = await import('../server/paths.js');

  const convId = 'conv-tail-batch';
  storeMod.syncStoredConversations(
    [
      {
        id: convId,
        title: 'Batch Append Test',
        createdAt: 2000,
        updatedAt: 2000,
        rev: 1,
        providerId: 'openai',
        model: 'gpt-test',
        turns: [
          { id: 'u1', role: 'user', content: 'run 60 tools', createdAt: 2000 },
          { id: 'a1', role: 'assistant', content: '', reasoning: '', createdAt: 2001, segments: [] },
        ],
      },
    ],
    [],
  );
  await storeMod.flushConversationWrites();
  const beforeStats = storeMod.getTailCursorStats(convId);

  const mirror = startTurnMirror({
    conversationId: convId,
    turnId: 'a1',
    model: 'gpt-test',
    providerId: 'openai',
    flushIntervalMs: 25,
  });
  assert.ok(mirror);

  // Start tool #1 and wait longer than flushIntervalMs while it is still in-flight: disk write MUST be held.
  mirror.apply({ type: 'tool_call', toolCallId: 'c1', serverName: 'Workspace', toolName: 'read_file', args: '{"path":"a.ts"}' });
  await new Promise((resolve) => setTimeout(resolve, 40));
  await storeMod.flushConversationWrites();
  assert.equal(storeMod.getTailCursorStats(convId).segmentCount, 0, 'disk write must wait while tool_call is in-flight');
  assert.equal(storeMod.getTailCursorStats(convId).tailAppends, beforeStats.tailAppends, 'no tail append may fire while tool_call is in-flight');

  // Complete tool #1 -> batch #1 appends directly via tail-seek without a second full rewrite.
  mirror.apply({ type: 'tool_result', toolCallId: 'c1', serverName: 'Workspace', toolName: 'read_file', ok: true, summary: 'done 1' });
  await storeMod.flushConversationWrites();
  const afterBatch1 = storeMod.getTailCursorStats(convId);
  assert.equal(afterBatch1.hasCursor, true);
  assert.equal(afterBatch1.segmentCount, 1);
  assert.equal(afterBatch1.fullWrites, beforeStats.fullWrites);
  // Accumulate tools #2..#3 inside the window, keep #4 in-flight across the window boundary,
  // then complete #4 -> ALL THREE (#2..#4) MUST append in ONE tail-seek write without a full rewrite!
  for (let i = 2; i <= 3; i += 1) {
    mirror.apply({ type: 'tool_call', toolCallId: `c${i}`, serverName: 'Workspace', toolName: 'grep', args: '{"pattern":"x"}' });
    mirror.apply({ type: 'tool_result', toolCallId: `c${i}`, serverName: 'Workspace', toolName: 'grep', ok: true, summary: `done ${i}` });
  }
  mirror.apply({ type: 'tool_call', toolCallId: 'c4', serverName: 'Workspace', toolName: 'grep', args: '{"pattern":"x"}' });
  await new Promise((resolve) => setTimeout(resolve, 40));
  mirror.apply({ type: 'tool_result', toolCallId: 'c4', serverName: 'Workspace', toolName: 'grep', ok: true, summary: 'done 4' });
  await storeMod.flushConversationWrites();
  const afterBatch2 = storeMod.getTailCursorStats(convId);
  assert.equal(afterBatch2.segmentCount, 4);
  assert.equal(afterBatch2.fullWrites, afterBatch1.fullWrites, 'batch #2 must NOT rewrite chat-data.json from byte 0');
  assert.ok(afterBatch2.tailAppends >= 1, 'batch #2 must use tail-seek append');

  // Verify disk file is valid JSON containing all 4 completed tools.
  const manifest = JSON.parse(readFileSync(pathsMod.conversationManifestFile, 'utf8')) as { folders: Record<string, string> };
  const chatDataPath = path.join(pathsMod.conversationDir, manifest.folders[convId], 'chat-data.json');
  const preTerminalBytes = readFileSync(chatDataPath);
  const preTerminalPrefix = preTerminalBytes.subarray(0, afterBatch2.arrayCloseOffset);
  const diskJson = JSON.parse(
    preTerminalBytes.toString('utf8'),
  ) as { turns: Array<{ id: string; segments: Array<{ toolCallId: string; summary: string }> }> };
  assert.deepEqual(diskJson.turns[1].segments.map((s) => s.toolCallId), ['c1', 'c2', 'c3', 'c4']);
  assert.equal(diskJson.turns[1].segments[3].summary, 'done 4');

  mirror.apply({ type: 'text', delta: 'All complete.' });
  mirror.apply({ type: 'done', finishReason: 'stop' });
  await storeMod.flushConversationWrites();

  const postTerminalBytes = readFileSync(chatDataPath);
  assert.equal(
    Buffer.compare(postTerminalBytes.subarray(0, afterBatch2.arrayCloseOffset), preTerminalPrefix),
    0,
    'already-flushed segments and prefix bytes before arrayCloseOffset must remain bit-for-bit untouched when turn finishes',
  );
  const afterTerminalStats = storeMod.getTailCursorStats(convId);
  assert.equal(afterTerminalStats.fullWrites, afterBatch2.fullWrites, 'finishing a turn must never trigger a full rewrite');
  const postDiskJson = JSON.parse(postTerminalBytes.toString('utf8')) as {
    turns: Array<{ id: string; finishReason?: string; segments: Array<{ type: string; text?: string }> }>;
  };
  assert.equal(postDiskJson.turns[1].finishReason, 'stop');
  assert.equal(postDiskJson.turns[1].segments.length, 5);
  assert.equal(postDiskJson.turns[1].segments[4]?.text, 'All complete.');

  // Redundant post-stop client turnPatch (e.g. echoing turn with processingMs) must NOT rewrite chat-data.json.
  const tailAppendsBeforeEcho = afterTerminalStats.tailAppends;
  const storedNow = storeMod.getStoredConversation(convId)!;
  const storedTurn = (storedNow.turns as Array<Record<string, unknown>>)[1]!;
  storeMod.applyTurnPatches([
    {
      conversationId: convId,
      turnId: 'a1',
      turn: { ...storedTurn, processingMs: 1234 },
    },
  ]);
  await storeMod.flushConversationWrites();
  assert.equal(
    storeMod.getTailCursorStats(convId).tailAppends,
    tailAppendsBeforeEcho,
    'redundant post-seal client turnPatch must not rewrite chat-data.json',
  );

  // Verify per-provider-request (usage event) boundary flushes completed round immediately even with 60s interval.
  const roundConvId = 'conv-tail-per-round';
  storeMod.syncStoredConversations(
    [
      {
        id: roundConvId,
        title: 'Per Provider Request Flush',
        createdAt: 3000,
        updatedAt: 3000,
        rev: 1,
        providerId: 'openai',
        model: 'gpt-test',
        turns: [
          { id: 'u1', role: 'user', content: 'multi round', createdAt: 3000 },
          { id: 'a1', role: 'assistant', content: '', reasoning: '', createdAt: 3001, segments: [] },
        ],
      },
    ],
    [],
  );
  await storeMod.flushConversationWrites();
  const roundMirror = startTurnMirror({
    conversationId: roundConvId,
    turnId: 'a1',
    model: 'gpt-test',
    providerId: 'openai',
    flushIntervalMs: 60_000,
  })!;
  roundMirror.apply({ type: 'reasoning', delta: 'Round 1 thinking' });
  roundMirror.apply({ type: 'tool_call', toolCallId: 'r1_c1', serverName: 'Workspace', toolName: 'read_file', args: '{}' });
  roundMirror.apply({ type: 'usage', promptTokens: 100, completionTokens: 20, totalTokens: 120 });
  roundMirror.apply({ type: 'tool_result', toolCallId: 'r1_c1', serverName: 'Workspace', toolName: 'read_file', ok: true, summary: 'r1 ok' });
  await storeMod.flushConversationWrites();
  const afterRound1 = storeMod.getTailCursorStats(roundConvId);
  assert.equal(afterRound1.segmentCount, 2, 'provider request boundary (usage + tool_result) must flush round segments immediately without waiting 60s');
  assert.equal(afterRound1.fullWrites, 1);
});

test('hydrateTurnTextFromSegments recovers scalar content and reasoning after mid-run crash', async () => {
  const { hydrateTurnTextFromSegments } = await import('../server/jsonTailStore.js');
  const crashed: Record<string, unknown> = {
    id: 'conv-crash',
    turns: [
      {
        id: 'a1',
        role: 'assistant',
        content: '',
        reasoning: '',
        segments: [
          { type: 'reasoning', text: 'Plan step 1.' },
          { type: 'tool', toolName: 'read_file', summary: 'ok', ok: true },
          { type: 'text', text: 'Finished step 1.' },
        ],
      },
    ],
  };
  hydrateTurnTextFromSegments(crashed);
  const turn = (crashed.turns as Array<{ content: string; reasoning: string }>)[0];
  assert.equal(turn.reasoning, 'Plan step 1.');
  assert.equal(turn.content, 'Finished step 1.');
});

test('chunked writeCanonicalConversationFile matches canonical bytes and probeJsonTailCursorFromDisk recovers tail across escaped UTF-8 without full rewrite or duplicates', async () => {
  const {
    probeJsonTailCursorFromDisk,
    replaceLastTurnAtJsonTail,
    serializeCanonicalConversation,
    writeCanonicalConversationFile,
  } = await import('../server/jsonTailStore.js');

  const filePath = path.join(TEMP_HOME, 'chunked-stream-probe.json');
  const heavyPad = 'x'.repeat(420_000); // 4 turns * 420 KB > 1 MB chunk flush boundary
  const record = {
    id: 'conv-chunked-1',
    turns: [
      { id: 'u1', role: 'user', content: `Prompt 1 ${heavyPad}`, createdAt: 100 },
      {
        id: 'a1',
        role: 'assistant',
        content: `Answer 1 with "quotes" and \\\\ slashes ${heavyPad}`,
        createdAt: 101,
        segments: [{ type: 'text', text: 'ok' }],
      },
      { id: 'u2', role: 'user', content: `Prompt 2 🚀 Bahasa Indonesia ${heavyPad}`, createdAt: 102 },
      {
        id: 'a2',
        role: 'assistant',
        content: 'Initial partial text with \\"escaped\\" {braces} [brackets] and trailing \\\\',
        reasoning: 'Thinking about {"nested":[1,2,3]}',
        createdAt: 103,
        segments: [
          { type: 'reasoning', text: 'Thinking about {"nested":[1,2,3]}' },
          { type: 'text', text: 'Initial partial text with \\"escaped\\" {braces} [brackets] and trailing \\\\' },
        ],
      },
    ],
  };

  const writtenCursor = await writeCanonicalConversationFile(filePath, record, 'a2');
  assert.ok(writtenCursor);
  const expected = serializeCanonicalConversation(record, 'a2');
  const diskBytes = readFileSync(filePath);
  assert.equal(diskBytes.toString('utf8'), expected.json);
  assert.equal(writtenCursor.arrayCloseOffset, expected.cursorMeta?.arrayCloseOffset);
  assert.equal(writtenCursor.lastTurnStartOffset, expected.cursorMeta?.lastTurnStartOffset);

  // Cold-cursor recovery straight from disk tail (simulating server restart):
  const probed = await probeJsonTailCursorFromDisk(filePath, 'conv-chunked-1');
  assert.equal(probed.ok, true);
  if (!probed.ok) return;
  assert.equal(probed.turnId, 'a2');
  assert.equal(probed.previousTurnId, 'u2');
  assert.equal(probed.lastTurnStartOffset, writtenCursor.lastTurnStartOffset);
  assert.equal(probed.cursor?.arrayCloseOffset, writtenCursor.arrayCloseOffset);
  assert.equal(probed.cursor?.segmentCount, 2);

  // Replace ONLY the last turn `a2` at `probed.lastTurnStartOffset` — prefix bytes MUST remain untouched and no duplicate turn may appear!
  const prefixBeforeReplace = diskBytes.subarray(0, probed.lastTurnStartOffset);
  const updatedA2 = {
    id: 'a2',
    role: 'assistant',
    content: 'Final finalized answer without duplicating turn a2!',
    reasoning: 'Final reasoning',
    finishReason: 'stop',
    createdAt: 103,
    segments: [{ type: 'text', text: 'Final finalized answer without duplicating turn a2!' }],
  };
  const replaced = await replaceLastTurnAtJsonTail(
    filePath,
    'conv-chunked-1',
    probed.lastTurnStartOffset,
    updatedA2,
  );
  assert.equal(replaced.ok, true);
  const afterReplaceBytes = readFileSync(filePath);
  assert.equal(
    Buffer.compare(afterReplaceBytes.subarray(0, probed.lastTurnStartOffset), prefixBeforeReplace),
    0,
    'all 1.2+ MB of earlier turns must remain bit-for-bit untouched on disk',
  );
  const parsedAfter = JSON.parse(afterReplaceBytes.toString('utf8')) as {
    turns: Array<{ id: string; content: string }>;
  };
  assert.deepEqual(
    parsedAfter.turns.map((t) => t.id),
    ['u1', 'a1', 'u2', 'a2'],
    'turn count and order must stay exact with zero duplicate IDs',
  );
  assert.equal(parsedAfter.turns[3]?.content, 'Final finalized answer without duplicating turn a2!');
});

test('applyConversationMetaPatches and applyTurnPatches update header and tail without triggering full chat-data.json rewrites', async () => {
  const storeMod = await import('../server/conversationStore.js');
  const pathsMod = await import('../server/paths.js');

  const convId = 'conv-delta-only';
  storeMod.syncStoredConversations(
    [
      {
        id: convId,
        title: 'Original Title',
        createdAt: 5000,
        updatedAt: 5000,
        rev: 1,
        providerId: 'openai',
        model: 'gpt-test',
        turns: [
          { id: 'u1', role: 'user', content: 'First message', createdAt: 5000 },
          { id: 'a1', role: 'assistant', content: 'First reply', createdAt: 5001, segments: [{ type: 'text', text: 'First reply' }] },
        ],
      },
    ],
    [],
  );
  await storeMod.flushConversationWrites();
  const initialStats = storeMod.getTailCursorStats(convId);
  assert.equal(initialStats.fullWrites, 1);

  // 1) Metadata-only patch (title, model, rev, updatedAt) must NOT rewrite chat-data.json
  storeMod.applyConversationMetaPatches([
    {
      id: convId,
      title: 'Renamed Without Full Rewrite',
      model: 'gpt-next',
      rev: 2,
      updatedAt: 6000,
    },
  ]);
  await storeMod.flushConversationWrites();
  assert.equal(storeMod.getTailCursorStats(convId).fullWrites, 1, 'metaPatch must never rewrite chat-data.json');

  // 2) Appending user turn u2 and updating tail turn u2 via applyTurnPatches must use tail-seek only
  storeMod.applyTurnPatches([
    {
      conversationId: convId,
      turnId: 'u2',
      turn: { id: 'u2', role: 'user', content: 'Second message', createdAt: 6001 },
    },
  ]);
  await storeMod.flushConversationWrites();
  storeMod.applyTurnPatches([
    {
      conversationId: convId,
      turnId: 'u2',
      turn: { id: 'u2', role: 'user', content: 'Second message (edited at tail)', createdAt: 6001 },
    },
  ]);
  await storeMod.flushConversationWrites();

  const finalStats = storeMod.getTailCursorStats(convId);
  assert.equal(finalStats.fullWrites, 1, 'tail append + tail replace must never trigger a full chat-data.json rewrite');
  assert.ok(finalStats.tailAppends >= 2);

  const manifest = JSON.parse(readFileSync(pathsMod.conversationManifestFile, 'utf8')) as {
    folders: Record<string, string>;
  };
  const folderDir = path.join(pathsMod.conversationDir, manifest.folders[convId]!);
  const diskData = JSON.parse(readFileSync(path.join(folderDir, 'chat-data.json'), 'utf8')) as {
    turns: Array<{ id: string; content: string }>;
  };
  const diskHeader = JSON.parse(readFileSync(path.join(folderDir, 'chat-header.json'), 'utf8')) as {
    title: string;
    model: string;
    turnCount: number;
  };
  assert.deepEqual(diskData.turns.map((t) => t.id), ['u1', 'a1', 'u2']);
  assert.equal(diskData.turns[2]?.content, 'Second message (edited at tail)');
  assert.equal(diskHeader.title, 'Renamed Without Full Rewrite');
  assert.equal(diskHeader.model, 'gpt-next');
  assert.equal(diskHeader.turnCount, 3);
});

test('JobStore appends calls at tail and patches 98-byte header in-place on end() without rewriting calls body', async () => {
  const journalMod = await import('../server/agents/journal.js');
  const pathsMod = await import('../server/paths.js');

  const runId = 'job_tail_inplace_1';
  journalMod.jobStore.start({
    runId,
    sessionId: 'conv-job-1',
    providerId: 'openai',
    model: 'gpt-test',
    agentMode: true,
  });
  journalMod.withRun(runId, undefined, () => {
    journalMod.jobStore.recordCall({
      callId: 'c1',
      wireName: 'agent__read_file',
      rawArgs: '{"path":"a.ts"}',
      ok: true,
      text: 'file contents A',
      durationMs: 5,
    });
    journalMod.jobStore.recordCall({
      callId: 'c2',
      wireName: 'agent__grep',
      rawArgs: '{"pattern":"hello"}',
      ok: true,
      text: 'grep output B',
      durationMs: 9,
    });
  });
  await journalMod.flushRunJournal();

  const jobFile = path.join(pathsMod.jobsDir, `${runId}.json`);
  const midBytes = readFileSync(jobFile);
  const callsOffsetMid = midBytes.indexOf(Buffer.from(',"calls":[', 'utf8'));
  assert.ok(callsOffsetMid > 50);
  const callsBodyBeforeEnd = Buffer.from(midBytes.subarray(callsOffsetMid));

  journalMod.jobStore.end(runId, 'completed');
  await journalMod.flushRunJournal();

  const finalBytes = readFileSync(jobFile);
  assert.equal(finalBytes.length, midBytes.length, 'end() must patch fixed-width header in-place with 0 size change');
  assert.equal(
    Buffer.compare(finalBytes.subarray(callsOffsetMid), callsBodyBeforeEnd),
    0,
    'calls array bytes must remain bit-for-bit untouched when job finishes',
  );
  const parsedJob = JSON.parse(finalBytes.toString('utf8')) as {
    status: string;
    endedAt: number;
    callCount: number;
    calls: Array<{ callId: string }>;
  };
  assert.equal(parsedJob.status, 'completed');
  assert.equal(typeof parsedJob.endedAt, 'number');
  assert.equal(parsedJob.callCount, 2);
  assert.deepEqual(parsedJob.calls.map((c) => c.callId), ['c1', 'c2']);

  const summaries = journalMod.listRuns('conv-job-1');
  assert.equal(summaries[0]?.id, runId);
  assert.equal(summaries[0]?.callCount, 2);
  assert.equal(summaries[0]?.status, 'completed');

});
