import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

const TEMP_HOME = mkdtempSync(path.join(tmpdir(), 'moriko-mute-output-home-'));
process.env.MORIKO_HOME = TEMP_HOME;

test.after(() => {
  rmSync(TEMP_HOME, { recursive: true, force: true });
});

test('harness-state persists muteOutput and notifies listeners in real time', async () => {
  const {
    getHarnessQueueSnapshot,
    getSessionMuteOutputOverride,
    isSessionMuteOutput,
    onSessionMuteOutputChange,
    resetHarnessSession,
    setSessionMuteOutput,
  } = await import('../server/agents/harness-state.js');

  const sessionId = 'session-mute-output-state';
  resetHarnessSession(sessionId);

  assert.equal(getSessionMuteOutputOverride(sessionId), undefined);
  assert.equal(isSessionMuteOutput(sessionId), false);
  assert.equal(getHarnessQueueSnapshot(sessionId).muteOutput, false);

  const observed: boolean[] = [];
  const unsub = onSessionMuteOutputChange(sessionId, (next) => observed.push(next));

  const onSnap = setSessionMuteOutput(sessionId, true);
  assert.equal(onSnap.muteOutput, true);
  assert.equal(isSessionMuteOutput(sessionId), true);
  assert.equal(getSessionMuteOutputOverride(sessionId), true);
  assert.deepEqual(observed, [true]);

  // Idempotent call does not re-fire listeners
  setSessionMuteOutput(sessionId, true);
  assert.deepEqual(observed, [true]);

  const offSnap = setSessionMuteOutput(sessionId, false);
  assert.equal(offSnap.muteOutput, false);
  assert.equal(isSessionMuteOutput(sessionId), false);
  assert.equal(getSessionMuteOutputOverride(sessionId), false);
  assert.deepEqual(observed, [true, false]);

  unsub();
  resetHarnessSession(sessionId);
});

test('createAdapterOutputGate silently suppresses text output mid-stream and exempts compaction', async () => {
  const { createAdapterOutputGate, isStreamOutputMuted } = await import('../server/adapters/muteOutput.js');
  const { createContextMeter } = await import('../server/mcp/contextMeter.js');
  const { resetHarnessSession, setSessionMuteOutput } = await import('../server/agents/harness-state.js');
  const typeContracts = await import('../server/contracts.js');
  void typeContracts;

  const sessionId = 'session-mute-output-gate';
  resetHarnessSession(sessionId);

  const events: Array<{ type: string; delta?: string }> = [];
  const meter = createContextMeter({
    systemInstruction: '',
    systemSegments: [],
    toolDefsChars: 0,
    messages: [],
    contextLimit: 100_000,
  });

  const baseSettings = {
    systemInstruction: '',
    thinkingLevel: 'off' as const,
    temperature: 1,
    maxOutputTokens: null,
    topP: 0.95,
    structuredOutputs: false,
    useMcp: false,
    agentMode: true,
    agentWorkflow: '',
    terminalMode: 'auto' as const,
    confirmDeletes: true,
    fetchWeb: false,
    maxContextTokens: null,
    autoCompact: true,
    compactThresholdTokens: null,
    compactThresholdRatio: 0.95,
    muteOutput: false,
  };

  const gate = createAdapterOutputGate(
    { sessionId, settings: baseSettings, isCompaction: false },
    (event) => events.push(event as { type: string; delta?: string }),
    meter,
  );

  // Initially unmuted: text emits normally
  assert.equal(gate.emitText('hello '), 'hello ');
  assert.equal(events.filter((e) => e.type === 'text').length, 1);

  // Toggle ON live mid-stream: the prose leaves through the suppressed channel, so a
  // `text` event never fires — but the model's own round still keeps its words.
  setSessionMuteOutput(sessionId, true);
  assert.equal(gate.isMuted(), true);
  assert.equal(gate.emitText('secret rambling'), 'secret rambling');
  assert.equal(events.filter((e) => e.type === 'text').length, 1);
  assert.equal(events.filter((e) => e.type === 'muted_text').map((e) => e.delta).join(''), 'secret rambling');
  assert.equal(gate.sawAnyText(), true);

  // Toggle OFF live mid-stream: text resumes immediately
  setSessionMuteOutput(sessionId, false);
  assert.equal(gate.isMuted(), false);
  assert.equal(gate.emitText('world'), 'world');
  assert.equal(events.filter((e) => e.type === 'text').map((e) => e.delta).join(''), 'hello world');

  // Compaction requests are ALWAYS exempt even when session muteOutput is true
  setSessionMuteOutput(sessionId, true);
  assert.equal(isStreamOutputMuted({ sessionId, settings: { ...baseSettings, muteOutput: true }, isCompaction: true }), false);

  resetHarnessSession(sessionId);
});

test('9Router processor keeps reasoning intact while muting visible prose output silently', async () => {
  const { createNineRouterStreamProcessor } = await import('../server/adapters/nineRouter.js');
  const { createAdapterOutputGate } = await import('../server/adapters/muteOutput.js');
  const { createContextMeter } = await import('../server/mcp/contextMeter.js');
  const { createReasoningBlockEmitter } = await import('../server/reasoning.js');
  const { resetHarnessSession, setSessionMuteOutput } = await import('../server/agents/harness-state.js');

  const sessionId = 'session-mute-9router';
  resetHarnessSession(sessionId);
  setSessionMuteOutput(sessionId, true);

  const events: Array<{ type: string; delta?: string }> = [];
  const onEvent = (event: unknown) => events.push(event as { type: string; delta?: string });
  const meter = createContextMeter({
    systemInstruction: '',
    systemSegments: [],
    toolDefsChars: 0,
    messages: [],
    contextLimit: 100_000,
  });
  const reasoningBlocks = createReasoningBlockEmitter(onEvent, {}, sessionId, { skipRecon: true });
  const outputGate = createAdapterOutputGate(
    {
      sessionId,
      settings: {
        systemInstruction: '',
        thinkingLevel: 'high',
        temperature: 1,
        maxOutputTokens: null,
        topP: 0.95,
        structuredOutputs: false,
        useMcp: false,
        agentMode: true,
        agentWorkflow: '',
        terminalMode: 'auto',
        confirmDeletes: true,
        fetchWeb: false,
        maxContextTokens: null,
        autoCompact: true,
        compactThresholdTokens: null,
        compactThresholdRatio: 0.95,
        muteOutput: true,
      },
      isCompaction: false,
    },
    onEvent,
    meter,
  );

  const processor = createNineRouterStreamProcessor({
    onEvent,
    meter,
    reasoningBlocks,
    outputGate,
  });

  processor.ingestDelta({
    reasoning_content: 'Checking rotations.rs before calling grep.',
    content: 'Bukti yang menentukan, dan hasilnya mempermalukan saya...',
  });
  processor.finalizeRound({
    wantsTools: false,
    finishReason: 'stop',
    aborted: false,
    readOnlyInterrupted: false,
    violation: false,
  });

  assert.match(processor.getText(), /Bukti yang menentukan/);
  assert.match(processor.getTurnReasoning(), /Checking rotations\.rs/);
  assert.equal(events.filter((e) => e.type === 'text').length, 0);
  assert.equal(events.filter((e) => e.type === 'muted_text').length, 1);
  assert.equal(events.some((e) => e.type === 'reasoning'), true);

  resetHarnessSession(sessionId);
});

test('buildHarnessInjections injects System Prompt Mute warning and completionGate blocks EOS like Probation 4', async () => {
  const { buildHarnessInjections } = await import('../server/agents/systemPrompt.js');
  const { createTurnCompletionGate } = await import('../server/mcp/loop.js');
  const { resetHarnessSession, setSessionMuteOutput } = await import('../server/agents/harness-state.js');

  const sessionId = 'session-mute-active-prompt';
  resetHarnessSession(sessionId);
  setSessionMuteOutput(sessionId, true);

  const injections = await buildHarnessInjections(
    {
      maxOutputTokens: null,
      structuredOutputs: false,
      useMcp: false,
      agentMode: true,
      agentWorkflow: '',
      terminalMode: 'auto',
      maxContextTokens: null,
      autoCompact: true,
      compactThresholdTokens: null,
      compactThresholdRatio: 0.95,
      muteOutput: true,
    },
    sessionId,
  );

  const muteInj = injections.find((entry) => entry.id === 'mute-output');
  assert.ok(muteInj, 'Expected mute-output injection when Mute Output is active');
  assert.equal(muteInj.title, 'System prompt · MUTE OUTPUT · ACTIVE');
  assert.match(muteInj.content, /MUTE OUTPUT — SILENT EXECUTION LOCK ACTIVE/);
  assert.match(muteInj.content, /EOS & PROSE-ONLY TURN ENDINGS ARE BLOCKED/);

  const ladderInj = injections.find((entry) => entry.id === 'ladder-reminder');
  assert.ok(ladderInj, 'Expected ladder-reminder injection when Mute Output is active');
  assert.match(ladderInj.content, /Mute output: ACTIVE/);

  // When muted, createTurnCompletionGate blocks EOS unconditionally with the HARNESS MUTE GATE warning
  const gate = createTurnCompletionGate({
    enabled: true,
    sessionId,
    isMuted: () => true,
  });
  const stopBlock = gate.evaluateStop('stop');
  assert.ok(stopBlock, 'Expected evaluateStop to block voluntary stop while muted');
  assert.match(stopBlock.prompt, /HARNESS MUTE GATE — PROSE DISCARDED & EOS BLOCKED/);

  const nonVoluntaryBlock = gate.evaluateStop('length');
  assert.ok(nonVoluntaryBlock, 'Expected evaluateStop to block even non-voluntary stop reasons while muted');
  assert.match(nonVoluntaryBlock.prompt, /HARNESS MUTE GATE — PROSE DISCARDED & EOS BLOCKED/);

  // When review_user is disabled by user while muted, gate kicks EOS with CONTINUOUS EXECUTION LOCK
  const { setSessionToolEnabled } = await import('../server/agents/harness-state.js');
  const { emitMutedEosKick } = await import('../server/adapters/muteOutput.js');
  setSessionToolEnabled(sessionId, 'agent__review_user', false);
  const continuousBlock = gate.evaluateStop('stop');
  assert.ok(continuousBlock, 'Expected evaluateStop to block EOS when review_user is disabled');
  assert.match(continuousBlock.prompt, /CONTINUOUS EXECUTION LOCK/);
  assert.match(continuousBlock.prompt, /agent__todo_create/);

  const kickEvents: Array<{ type: string; toolName?: string; ok?: boolean; summary?: string; args?: string }> = [];
  emitMutedEosKick(
    (ev) => kickEvents.push(ev as { type: string; toolName?: string; ok?: boolean; summary?: string; args?: string }),
    {
      iteration: 3,
      finishReason: 'stop',
      discardedText: 'I will write a short final answer because review_user is disabled.',
      gateReason: continuousBlock.reason,
      gatePrompt: continuousBlock.prompt,
    },
  );
  assert.equal(kickEvents.length, 2);
  assert.equal(kickEvents[0]?.type, 'tool_call');
  assert.equal(kickEvents[0]?.toolName, 'mute_eos_blocked');
  assert.equal(kickEvents[1]?.type, 'tool_result');
  assert.equal(kickEvents[1]?.toolName, 'mute_eos_blocked');
  assert.equal(kickEvents[1]?.ok, false);
  assert.match(kickEvents[1]?.summary ?? '', /CONTINUOUS EXECUTION LOCK/);

  // When active Todos and running Goals exist, EOS block includes reprimand + full panel names & descriptions
  const { createTodo } = await import('../server/todos/store.js');
  const { createGoal } = await import('../server/goals/store.js');
  createTodo(sessionId, {
    text: 'Port MobEffectValueHooks',
    priority: 'high',
    notes: 'Translate MobEffectUtil and attribute modifier hooks 1:1 from Java',
  });
  createGoal(sessionId, {
    title: 'Complete mc-world levelgen rewrite',
    plan: 'Port all levelgen settings, structure state, and registry access modules without stubs.',
    todos: [{ text: 'Port ChunkGeneratorStructureState', priority: 'high', notes: 'Include ring placement calc' }],
  });
  const openWorkBlock = gate.evaluateStop('stop');
  assert.ok(openWorkBlock);
  assert.equal(openWorkBlock.reason, 'open_todos');
  assert.match(openWorkBlock.prompt, /HARNESS REPRIMAND/);
  assert.match(openWorkBlock.prompt, /TODOS PANEL/);
  assert.match(openWorkBlock.prompt, /Port MobEffectValueHooks/);
  assert.match(openWorkBlock.prompt, /Translate MobEffectUtil and attribute modifier hooks 1:1 from Java/);
  assert.match(openWorkBlock.prompt, /GOALS PANEL/);
  assert.match(openWorkBlock.prompt, /Complete mc-world levelgen rewrite/);
  assert.match(openWorkBlock.prompt, /Port all levelgen settings, structure state, and registry access modules without stubs/);
  assert.match(openWorkBlock.prompt, /Port ChunkGeneratorStructureState/);
  assert.match(openWorkBlock.prompt, /Include ring placement calc/);

  // When unmuted, mute-output injection is absent
  setSessionMuteOutput(sessionId, false);
  const unmutedInjections = await buildHarnessInjections(
    {
      agentMode: true,
      muteOutput: false,
    },
    sessionId,
  );
  assert.equal(unmutedInjections.some((entry) => entry.id === 'mute-output'), false);

  resetHarnessSession(sessionId);
});

test('ensureUserFramedMessages enforces leading/trailing role=user and contextPlan keeps mute_eos_blocked as user reprimand', async () => {
  const { ensureUserFramedMessages } = await import('../server/deviceContext.js');
  const { wireMessages } = await import('../shared/contextPlan.js');

  const framed = ensureUserFramedMessages(
    [{ role: 'assistant', content: 'partial work' }],
    'Continue work now.',
  );
  assert.equal(framed[0]?.role, 'user');
  assert.equal(framed[framed.length - 1]?.role, 'user');
  assert.equal(framed[framed.length - 1]?.content, 'Continue work now.');

  const wired = wireMessages({
    content: '',
    segments: [
      { id: 'r1', type: 'reasoning', text: 'Let me stop now.' },
      {
        id: 'k1',
        type: 'tool',
        toolCallId: 'mute_eos_kick_1',
        serverName: 'Harness',
        toolName: 'mute_eos_blocked',
        args: '{"target":"EOS kicked"}',
        summary: '[HARNESS MUTE GATE — PROSE DISCARDED & EOS BLOCKED]',
        ok: false,
      },
      { id: 'r2', type: 'reasoning', text: 'Okay, resuming.' },
    ],
  });
  assert.equal(
    wired.some((m) => m.tool_calls?.some((c) => c.function.name.includes('mute_eos_blocked'))),
    false,
    'mute_eos_blocked must never be serialized as a fake MCP tool call',
  );
  assert.equal(
    wired.some((m) => m.role === 'user' && typeof m.content === 'string' && m.content.includes('HARNESS MUTE GATE')),
    true,
    'mute_eos_blocked summary must serialize as a user-role harness reprimand',
  );
});
