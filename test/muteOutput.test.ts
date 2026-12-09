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

  // Toggle ON live mid-stream: text is silently dropped and NOT returned for convo history
  setSessionMuteOutput(sessionId, true);
  assert.equal(gate.isMuted(), true);
  assert.equal(gate.emitText('secret rambling'), '');
  assert.equal(events.filter((e) => e.type === 'text').length, 1);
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

  assert.equal(processor.getText(), '');
  assert.match(processor.getTurnReasoning(), /Checking rotations\.rs/);
  assert.equal(events.filter((e) => e.type === 'text').length, 0);
  assert.equal(events.some((e) => e.type === 'reasoning'), true);

  resetHarnessSession(sessionId);
});

test('buildHarnessInjections never discloses Mute Output to the model', async () => {
  const { buildHarnessInjections } = await import('../server/agents/systemPrompt.js');
  const { resetHarnessSession, setSessionMuteOutput } = await import('../server/agents/harness-state.js');

  const sessionId = 'session-mute-silent-prompt';
  resetHarnessSession(sessionId);
  setSessionMuteOutput(sessionId, true);

  const injections = await buildHarnessInjections(
    {
      systemInstruction: '',
      thinkingLevel: 'medium',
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
    sessionId,
  );

  const combined = injections.map((entry) => `${entry.title}\n${entry.content}`).join('\n');
  assert.doesNotMatch(combined, /mute.?output|output.?muted/i);

  resetHarnessSession(sessionId);
});
