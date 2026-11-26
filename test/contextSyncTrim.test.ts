import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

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
  meter.advanceRound({ keepReasoning: false });
  meter.addToolChars(800);
  meter.addOutputChars(120);
  meter.flush(collect);
  const ev3 = emitted[3]!;
  assert.equal(ev3.type, 'context_live');
  // Tools grew by +200 (800 / 4), Round 0's 120 non-replayed reasoning dropped, Round 1 output +30.
  assert.equal(ev3.toolsTokens, ev2.toolsTokens + 200);
  assert.equal(ev3.reasoningTokens, 0);
  assert.equal(ev3.outputTokens, ev2.outputTokens + 30);
});

test('server trimConversationReasoning + computeServerLiveContext drop tokens after trim and compaction and resist stale sync', async () => {
  const prevHome = process.env.MORIKO_HOME;
  const tempHome = mkdtempSync(path.join(tmpdir(), 'moriko-ctx-test-'));
  process.env.MORIKO_HOME = tempHome;
  try {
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
  } finally {
    if (prevHome === undefined) delete process.env.MORIKO_HOME;
    else process.env.MORIKO_HOME = prevHome;
    rmSync(tempHome, { recursive: true, force: true });
  }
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
