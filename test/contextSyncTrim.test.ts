import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

const PREV_HOME = process.env.MORIKO_HOME;
const TEMP_HOME = mkdtempSync(path.join(tmpdir(), 'moriko-ctx-test-'));
process.env.MORIKO_HOME = TEMP_HOME;

test.after(async () => {
  try {
    const storeMod = await import('../server/conversationStore.js');
    await storeMod.flushConversationWrites();
  } catch {
  }
  if (PREV_HOME === undefined) delete process.env.MORIKO_HOME;
  else process.env.MORIKO_HOME = PREV_HOME;
  rmSync(TEMP_HOME, { recursive: true, force: true });
});

import {
  allCoveredTurnIds,
  contextPlan,
  reasoningFootprint,
  stripReasoning,
  wireMessages,
  wireUserContent,
} from '../shared/contextPlan.js';
import { createContextMeter } from '../server/mcp/contextMeter.js';
import type { StreamEvent } from '../server/contracts.js';

test('wireMessages and wireUserContent never emit content: null or empty array parts', () => {
  const frozenToolTurn = wireMessages({
    content: '',
    reasoning: '',
    segments: [
      { id: 'r1', type: 'reasoning', text: 'Output is frozen, must call harness_choice.', status: 'done' },
      {
        id: 't1',
        type: 'tool',
        toolCallId: 'call_freeze_1',
        serverName: 'Workspace',
        toolName: 'harness_choice',
        args: '{"choice":"continue"}',
        summary: 'Choice recorded.',
        ok: true,
      },
    ],
  });
  assert.equal(frozenToolTurn.length, 2);
  assert.equal(frozenToolTurn[0]?.role, 'assistant');
  assert.equal(frozenToolTurn[0]?.content, '');
  assert.equal(frozenToolTurn[0]?.reasoning_content, 'Output is frozen, must call harness_choice.');
  assert.ok(Array.isArray(frozenToolTurn[0]?.tool_calls));

  const reasoningOnlyTurn = wireMessages({
    content: '',
    reasoning: 'Thinking interrupted before text',
    segments: [{ id: 'r2', type: 'reasoning', text: 'Thinking interrupted before text', status: 'done' }],
  });
  assert.equal(reasoningOnlyTurn.length, 1);
  assert.equal(reasoningOnlyTurn[0]?.content, '');

  const missingDataUserContent = wireUserContent({
    content: '',
    attachments: [{ name: 'missing.png', mime: 'image/png' }],
  });
  assert.equal(missingDataUserContent, '');
});

test('stripReasoning and reasoningFootprint operate strictly on active uncovered turns after compaction', () => {
  const compaction = {
    summary: 'Checkpoint summary',
    coveredTurnIds: ['u1', 'a1'],
    trigger: 'manual',
    createdAt: 1000,
    checkpoints: [
      {
        id: 'cp-1',
        index: 1,
        summary: 'Checkpoint summary',
        coveredTurnIds: ['u1', 'a1'],
        createdAt: 1000,
      },
    ],
  };
  const turns = [
    { id: 'u1', role: 'user' as const, content: 'old question' },
    {
      id: 'a1',
      role: 'assistant' as const,
      content: 'old answer',
      reasoning: 'old covered reasoning should remain intact for archive',
      segments: [
        { id: 's0', type: 'reasoning' as const, text: 'old covered reasoning', status: 'done' as const },
        { id: 's1', type: 'text' as const, text: 'old answer' },
      ],
    },
    { id: 'cp-note', role: 'assistant' as const, kind: 'compaction', content: 'Checkpoint summary' },
    { id: 'u2', role: 'user' as const, content: 'new question' },
    {
      id: 'a2',
      role: 'assistant' as const,
      content: 'new answer',
      reasoning: 'active reasoning tokens here',
      segments: [
        { id: 's2', type: 'reasoning' as const, text: 'active reasoning tokens here', status: 'done' as const },
        { id: 's3', type: 'text' as const, text: 'new answer' },
      ],
    },
  ];

  const beforeFootprint = reasoningFootprint({ turns, compaction });
  assert.equal(beforeFootprint.turns, 1);
  assert.ok(beforeFootprint.tokens > 0);

  const covered = allCoveredTurnIds(compaction);
  const { turns: stripped, trimmed } = stripReasoning(turns, covered);
  assert.equal(trimmed, 1);
  assert.equal(stripped[1]?.reasoning, 'old covered reasoning should remain intact for archive');
  assert.equal(stripped[1]?.segments?.some((s) => s.type === 'reasoning'), true);
  assert.equal(stripped[4]?.reasoning, '');
  assert.equal(stripped[4]?.segments?.some((s) => s.type === 'reasoning'), false);

  const afterFootprint = reasoningFootprint({ turns: stripped, compaction });
  assert.deepEqual(afterFootprint, { turns: 0, tokens: 0 });
});

test('ContextMeter streams real-time live estimates in Round 0 and mid-round around provider usage', () => {
  const meter = createContextMeter({
    systemInstruction: 'You are helpful.',
    toolDefsChars: 4000,
    messages: [{ role: 'user', content: 'Hello world' }],
    replayReasoning: true,
    contextLimit: 100_000,
  });

  const emitted: StreamEvent[] = [];
  const collect = (ev: StreamEvent) => emitted.push(ev);

  // Round 0 start: emits server baseline immediately before provider usage arrives.
  meter.flush(collect);
  assert.equal(emitted.length, 1);
  const ev0 = emitted[0]!;
  assert.equal(ev0.type, 'context_live');
  assert.equal(ev0.contextLimit, 100_000);
  assert.equal(ev0.toolsTokens, 1000);
  assert.ok(ev0.totalTokens > 1000);

  // Mid-Round 0 streaming: increments reasoning/output tokens immediately on flush.
  meter.addReasoningChars(400);
  meter.addOutputChars(200);
  meter.flush(collect);
  const ev1 = emitted[1]!;
  assert.equal(ev1.type, 'context_live');
  assert.equal(ev1.reasoningTokens, 100);
  assert.ok(ev1.outputTokens >= 50);

  // End of Round 0: provider usage locks authoritative buckets cleanly.
  meter.recordUsage({ promptTokens: 2000, completionTokens: 200, reasoningTokens: 120 });
  meter.flush(collect);
  const ev2 = emitted[2]!;
  assert.equal(ev2.type, 'context_live');
  assert.equal(ev2.totalTokens, 2200);
  assert.equal(ev2.reasoningTokens, 120);

  // Round 1 starts with reasoning dropped & tool output appended: updates live immediately.
  // Tool outputs belong in the Output bucket — Tool definitions stays strictly at tool catalog size.
  meter.advanceRound({ keepReasoning: false });
  meter.addToolOutputChars(800);
  meter.addOutputChars(120);
  meter.flush(collect);
  const ev3 = emitted[3]!;
  assert.equal(ev3.type, 'context_live');
  // Tool definitions unchanged; Output grew by +200 (800 / 4 tool output) + 30 (120 / 4 assistant text) = +230;
  // Round 0's 120 non-replayed reasoning dropped.
  assert.equal(ev3.toolsTokens, ev2.toolsTokens);
  assert.equal(ev3.reasoningTokens, 0);
  assert.equal(ev3.outputTokens, ev2.outputTokens + 230);

  // Adding tool definitions (catalog) grows ONLY toolsTokens, never outputTokens.
  meter.addToolDefsChars(400);
  meter.flush(collect);
  const ev4 = emitted[4]!;
  assert.equal(ev4.type, 'context_live');
  assert.equal(ev4.toolsTokens, ev3.toolsTokens + 100);
  assert.equal(ev4.outputTokens, ev3.outputTokens);
});

test('Token buckets strictly separate tool definitions from tool calls and tool outputs (Output bucket)', async () => {
  const { measureMessageWeights, priceFrame } = await import('../shared/contextAccounting.js');
  const { computeServerLiveContext } = await import('../server/contextCalculator.js');

  const toolCallMsg = {
    role: 'assistant' as const,
    content: '',
    tool_calls: [
      {
        function: {
          name: 'agent__write',
          arguments: JSON.stringify({ path: 'src/big.rs', content: 'pub fn x() {}\n'.repeat(200) }),
        },
      },
    ],
  };
  const toolResultMsg = {
    role: 'tool' as const,
    content: 'Written src/big.rs (200 lines)\n'.repeat(100),
  };

  // Both assistant tool_calls and role='tool' outputs route strictly to output, never tools.
  const callWeights = measureMessageWeights(toolCallMsg);
  assert.equal(callWeights.tools, 0);
  assert.ok(callWeights.output > 2000);
  const resultWeights = measureMessageWeights(toolResultMsg);
  assert.equal(resultWeights.tools, 0);
  assert.ok(resultWeights.output > 2000);

  const callPrice = priceFrame(toolCallMsg);
  assert.equal(callPrice.tools, 0);
  assert.ok(callPrice.output > 500);
  const resultPrice = priceFrame(toolResultMsg);
  assert.equal(resultPrice.tools, 0);
  assert.ok(resultPrice.output > 500);

  // End-to-end ContextMeter round lifecycle: tool catalog stays fixed while streaming tool calls,
  // completion tool calls, and tool outputs all land inside Output.
  const meter = createContextMeter({
    systemInstruction: 'System.',
    toolDefsChars: 4000, // 1,000 tokens of tool catalog definitions
    messages: [{ role: 'user', content: 'Write code' }],
    contextLimit: 100_000,
  });
  const baseSnap = meter.snapshotBuckets();
  assert.equal(baseSnap.toolsTokens, 1000);
  assert.equal(baseSnap.outputTokens, 0);

  // Streaming tool call (mute output: zero assistant prose) goes into Output, NOT Tool definitions.
  meter.addStreamingToolChars(1200);
  const midSnap = meter.snapshotBuckets();
  assert.equal(midSnap.toolsTokens, 1000);
  assert.equal(midSnap.outputTokens, 300);

  // Provider usage arrives with 0 prose, 300 completion tokens (tool call) + 100 reasoning tokens.
  meter.recordUsage({ promptTokens: 1200, completionTokens: 400, reasoningTokens: 100 });
  const afterUsage = meter.snapshotBuckets();
  assert.equal(afterUsage.outputTokens, 300);
  assert.equal(afterUsage.reasoningTokens, 100);
  assert.ok(afterUsage.toolsTokens > 0 && afterUsage.toolsTokens <= 1200);

  // Advance round + sanitize completion tool calls + add 4,000 chars of tool result output.
  meter.advanceRound({ keepReasoning: false });
  meter.addCompletionToolChars(1200);
  meter.addToolOutputChars(4000);
  const afterTools = meter.snapshotBuckets();
  assert.equal(afterTools.toolsTokens, afterUsage.toolsTokens);
  assert.equal(afterTools.outputTokens, afterUsage.outputTokens + 1000);

  // Server live context recomputation on a conversation full of heavy tool outputs:
  // toolsTokens equals ONLY toolDefsChars (400 / 4 = 100), while outputTokens carries all tool outputs!
  const live = await computeServerLiveContext(
    {
      id: 'conv-bucket-sep',
      title: 'Bucket Separation',
      createdAt: 1000,
      updatedAt: 2000,
      rev: 1,
      providerId: 'openai',
      model: 'gpt-4o-mini',
      settings: { systemInstruction: 'Short', agentMode: false, useMcp: false },
      turns: [
        { id: 'u1', role: 'user', content: 'Do work' },
        {
          id: 'a1',
          role: 'assistant',
          content: '',
          segments: [
            {
              id: 't1',
              type: 'tool',
              toolCallId: 'call_1',
              serverName: 'Workspace',
              toolName: 'read_file',
              args: '{"path":"huge.rs"}',
              summary: 'fn line() {}\n'.repeat(1000),
              ok: true,
            },
          ],
        },
      ],
    },
    {
      toolDefsCharsOverride: 400,
      systemInstructionOverride: 'Short',
      contextLimitOverride: 100_000,
    },
  );
  assert.equal(live.buckets.toolsTokens, 100);
  assert.ok(live.buckets.outputTokens > 3000, `Expected tool outputs in Output bucket, got ${live.buckets.outputTokens}`);
});

test('server trimConversationReasoning + computeServerLiveContext drop tokens after trim and compaction and resist stale sync', async () => {
  const storeMod = await import('../server/conversationStore.js');
  const calcMod = await import('../server/contextCalculator.js');

  const heavyToolResult = 'tool output '.repeat(1200); // ~14,400 chars (~3,600 tokens)
  const heavyReasoning = 'deep reasoning '.repeat(800); // ~12,000 chars (~3,000 tokens)

  const initial = {
    id: 'conv-trim-test',
    title: 'Trim & Compaction Sync',
    createdAt: 1_000,
    updatedAt: 2_000,
    rev: 5,
    providerId: 'deepseek',
    model: 'deepseek-reasoner',
    settings: {
      systemInstruction: 'Be concise.',
      thinkingLevel: 'high',
      agentMode: false,
      useMcp: false,
    },
    turns: [
      { id: 'u1', role: 'user', content: 'Run tool one' },
      {
        id: 'a1',
        role: 'assistant',
        content: 'Tool finished.',
        reasoning: heavyReasoning,
        segments: [
          { id: 'seg-r1', type: 'reasoning', text: heavyReasoning, status: 'done' },
          {
            id: 'seg-t1',
            type: 'tool',
            toolCallId: 'c1',
            serverName: 'Workspace',
            toolName: 'read_file',
            args: '{"path":"a.ts"}',
            summary: heavyToolResult,
            ok: true,
          },
          { id: 'seg-txt1', type: 'text', text: 'Tool finished.' },
        ],
      },
      { id: 'u2', role: 'user', content: 'Next step' },
      {
        id: 'a2',
        role: 'assistant',
        content: 'Second answer',
        reasoning: 'active reasoning block '.repeat(200),
        segments: [
          { id: 'seg-r2', type: 'reasoning', text: 'active reasoning block '.repeat(200), status: 'done' },
          { id: 'seg-txt2', type: 'text', text: 'Second answer' },
        ],
      },
    ],
    liveContext: {
      promptTokens: 8000,
      completionTokens: 1000,
      addedTokens: 0,
      liveContextTokens: 9000,
      contextLimit: 128_000,
      ratio: 9000 / 128_000,
      buckets: {
        systemTokens: 100,
        toolsTokens: 4000,
        inputTokens: 400,
        outputTokens: 500,
        reasoningTokens: 4000,
        totalTokens: 9000,
      },
      at: Date.now() + 5000,
    },
  };

  storeMod.syncStoredConversations([initial], []);

  // 1) Compact u1 + a1 -> liveContext recomputed by server must drop heavy compacted tool & reasoning!
  const compacted = storeMod.patchConversationConfig(initial.id, {
    hasCompaction: true,
    compaction: {
      summary: 'Checkpoint summary: u1/a1 done.',
      coveredTurnIds: ['u1', 'a1'],
      trigger: 'manual',
      createdAt: 3_000,
    },
  });
  assert.ok(compacted);
  const postCompactLive = await calcMod.computeServerLiveContext(compacted, {
    toolDefsCharsOverride: 400,
    systemInstructionOverride: 'Be concise.',
    contextLimitOverride: 128_000,
  });
  storeMod.replaceStoredLiveContext(initial.id, postCompactLive as unknown as Record<string, unknown>, true);
  // Tools must ONLY hold toolDefs (400 chars = 100 tokens), NOT the compacted 3,600-token tool output from a1!
  assert.equal(postCompactLive.buckets.toolsTokens, 100);
  assert.ok(postCompactLive.buckets.reasoningTokens > 0);
  assert.ok(postCompactLive.liveContextTokens < 4000);

  // 2) Trim reasoning on active checkpoint (a2) -> must NOT touch covered turn a1, and server reasoningTokens drops to 0.
  const trimmed = storeMod.trimConversationReasoning(initial.id);
  assert.ok(trimmed);
  assert.equal(trimmed.trimmed, 1);
  const storedAfterTrim = storeMod.getStoredConversation(initial.id)!;
  const postTrimLive = await calcMod.computeServerLiveContext(storedAfterTrim, {
    toolDefsCharsOverride: 400,
    systemInstructionOverride: 'Be concise.',
    contextLimitOverride: 128_000,
  });
  const replaced = storeMod.replaceStoredLiveContext(
    initial.id,
    postTrimLive as unknown as Record<string, unknown>,
    true,
  );
  assert.ok(replaced);
  assert.equal(postTrimLive.buckets.reasoningTokens, 0);
  assert.ok(postTrimLive.liveContextTokens < postCompactLive.liveContextTokens);

  // 3) Stale client sync with older updatedAt must NOT bring trimmed reasoning back!
  storeMod.syncStoredConversations([{ ...initial, rev: 99, updatedAt: 2_000 }], []);
  const afterStaleSync = storeMod.getStoredConversation(initial.id)!;
  const turns = afterStaleSync.turns as Array<{ id: string; reasoning?: string }>;
  assert.equal(turns.find((t) => t.id === 'a2')?.reasoning, '');
  assert.equal(turns.find((t) => t.id === 'a1')?.reasoning, heavyReasoning);

  const plan = contextPlan({
    turns: turns as Parameters<typeof contextPlan>[0]['turns'],
    compaction: afterStaleSync.compaction as Parameters<typeof contextPlan>[0]['compaction'],
  });
  assert.ok(plan.hasSummary);
  assert.ok(plan.messages.every((m) => typeof m.content === 'string' && !m.reasoning_content));
});

test('turnMirror records full error detail and contextLimit on context_live immediately', async () => {
  const { applyMirrorEvent, createMirrorTurn } = await import('../server/turnMirror.js');
  const turn = createMirrorTurn({
    id: 't-mirror',
    createdAt: 1234,
    providerId: 'deepseek',
    model: 'deepseek-reasoner',
  });

  applyMirrorEvent(turn, {
    type: 'context_live',
    systemTokens: 100,
    toolsTokens: 200,
    inputTokens: 50,
    outputTokens: 25,
    reasoningTokens: 75,
    totalTokens: 450,
    contextLimit: 128_000,
  });
  assert.equal(turn.liveContext?.contextLimit, 128_000);
  assert.equal(turn.liveContext?.liveContextTokens, 450);

  applyMirrorEvent(turn, {
    type: 'error',
    message: 'The content field is a required field.',
    detail: '{"error":{"code":"invalid_parameter_error"}}',
  });
  assert.equal(turn.terminal, true);
  assert.match(turn.error ?? '', /The content field is a required field/);
  assert.match(turn.error ?? '', /invalid_parameter_error/);
});
