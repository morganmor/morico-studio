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
  const diskJson = JSON.parse(
    readFileSync(path.join(pathsMod.conversationDir, manifest.folders[convId], 'chat-data.json'), 'utf8'),
  ) as { turns: Array<{ id: string; segments: Array<{ toolCallId: string; summary: string }> }> };
  assert.deepEqual(diskJson.turns[1].segments.map((s) => s.toolCallId), ['c1', 'c2', 'c3', 'c4']);
  assert.equal(diskJson.turns[1].segments[3].summary, 'done 4');

  mirror.apply({ type: 'text', delta: 'All complete.' });
  mirror.apply({ type: 'done', finishReason: 'stop' });
  await storeMod.flushConversationWrites();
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
