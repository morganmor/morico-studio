import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

const TEMP_HOME = mkdtempSync(path.join(tmpdir(), 'moriko-live-harness-home-'));
const TEMP_WS = mkdtempSync(path.join(tmpdir(), 'moriko-live-harness-ws-'));
process.env.MORIKO_HOME = TEMP_HOME;

test.after(() => {
  rmSync(TEMP_HOME, { recursive: true, force: true });
  rmSync(TEMP_WS, { recursive: true, force: true });
});

test('Live Probation & Enforcement transitions immediately affect dispatcher, output gate, and monitor mid-run', async () => {
  const { callAgentTool } = await import('../server/agents/tools/dispatcher.js');
  const { setSessionProbation, setSessionEnforcement } = await import('../server/agents/harness-state.js');
  const { createAdapterOutputGate, createLiveHarnessMonitor } = await import('../server/adapters/muteOutput.js');
  const { createContextMeter } = await import('../server/mcp/contextMeter.js');
  const { addWorkspace, setActiveWorkspace } = await import('../server/agents/workspace.js');
  type StreamEvent = import('../server/contracts.js').StreamEvent;

  const ws = addWorkspace(TEMP_WS, 'live-ws');
  const sessionId = 'session-live-probation-enforcement';
  setActiveWorkspace(ws.id, sessionId);
  writeFileSync(path.join(TEMP_WS, 'hello.txt'), 'hello live harness\n', 'utf8');

  const baseSettings = {
    systemInstruction: '',
    thinkingLevel: 'off' as const,
    temperature: 0.2,
    maxOutputTokens: null,
    topP: 1,
    structuredOutputs: false,
    useMcp: true,
    agentMode: true,
    terminalMode: 'auto' as const,
    webAccess: true,
    enforcement: { level: 0 as const, mode: 'manual' as const, message: '' },
    probation: { enabled: false },
  };

  let interrupts = 0;
  const monitor = createLiveHarnessMonitor(
    { sessionId, settings: baseSettings },
    () => {
      interrupts += 1;
    },
  );
  const events: StreamEvent[] = [];
  const meter = createContextMeter({
    systemInstruction: '',
    toolDefsChars: 0,
    messages: [],
    contextLimit: 128000,
  });
  const gate = createAdapterOutputGate(
    { sessionId, settings: baseSettings },
    (ev) => events.push(ev),
    meter,
  );

  try {
    // Initially read_file works and text flows normally
    const okRead = await callAgentTool('agent__read_file', { path: 'hello.txt' }, { sessionId });
    assert.equal(okRead.ok, true);
    gate.emitText('hello');
    assert.equal(events[0]?.type, 'text');

    // Raise Probation to Tier 2 mid-run -> immediately blocks tools at dispatcher level
    setSessionProbation(sessionId, { enabled: true, level: 2, outputFrozen: false });
    const blockedProb = await callAgentTool('agent__read_file', { path: 'hello.txt' }, { sessionId });
    assert.equal(blockedProb.ok, false);
    assert.equal(blockedProb.errorCode, 'probation_blocked');
    const probNotice = gate.pollLiveNotice();
    assert.ok(probNotice && /PROBATION TIER 2/i.test(probNotice));

    // Escalate Probation to Tier 4 mid-run -> interrupts stream and diverts text to frozen_text
    setSessionProbation(sessionId, { enabled: true, level: 4, outputFrozen: true });
    assert.equal(monitor.isFrozen(), true);
    assert.ok(interrupts >= 1);
    assert.equal(monitor.consumeInterrupt(), true);
    assert.equal(monitor.consumeCatalogueRefresh(), true);

    events.length = 0;
    gate.emitText('should be frozen');
    assert.equal(events[0]?.type, 'frozen_text');

    // Lower Probation back to OFF mid-run -> unfreezes immediately and restores tool access
    setSessionProbation(sessionId, { enabled: false, level: 1, outputFrozen: false });
    assert.equal(monitor.isFrozen(), false);
    events.length = 0;
    gate.emitText('unfrozen now');
    assert.equal(events[0]?.type, 'text');
    const restoredRead = await callAgentTool('agent__read_file', { path: 'hello.txt' }, { sessionId });
    assert.equal(restoredRead.ok, true);

    // Raise Enforcement to L2 mid-run -> blocks agent__* tools & webAccess immediately
    setSessionEnforcement(sessionId, { level: 2, mode: 'manual', message: 'Stop editing' });
    assert.equal(monitor.enforcementLevel(), 2);
    assert.equal(monitor.webAccess(), false);
    const blockedL2 = await callAgentTool('agent__read_file', { path: 'hello.txt' }, { sessionId });
    assert.equal(blockedL2.ok, false);
    assert.equal(blockedL2.errorCode, 'enforcement_blocked');

    // Raise Enforcement to L4 mid-run -> interrupts stream & requests catalogue refresh
    setSessionEnforcement(sessionId, { level: 4, mode: 'manual', message: 'Full lockdown test' });
    assert.equal(monitor.enforcementLevel3Plus(), 4);
    assert.equal(monitor.enforcementReason(), 'Full lockdown test');
    assert.equal(monitor.consumeInterrupt(), true);
    assert.equal(monitor.consumeCatalogueRefresh(), true);

    // Probation Tier 5 immediately marks monitor terminated
    setSessionProbation(sessionId, { enabled: true, level: 5, outputFrozen: true });
    assert.equal(monitor.isTerminated(), true);
  } finally {
    monitor.dispose();
  }
});

test('Session registry tracks same-workspace peer activity and isolates other workspaces', async () => {
  const {
    markSessionOpen,
    markSessionClose,
    updateSessionActivityFromEvent,
    listWorkspacePeerSessions,
    isSessionRunning,
    listSessions,
  } = await import('../server/agents/sessionRegistry.js');

  const wsA = 'ws-shared-alpha';
  const wsB = 'ws-other-beta';
  const pathA = path.join(TEMP_WS, 'alpha');
  const pathB = path.join(TEMP_WS, 'beta');

  markSessionOpen({
    sessionId: 'peer-a1',
    conversationId: 'peer-a1',
    title: 'Refactor Auth',
    workspaceId: wsA,
    workspacePath: pathA,
    workspaceLabel: 'alpha',
    providerId: 'openai',
    model: 'gpt-5',
  });
  markSessionOpen({
    sessionId: 'peer-a2',
    conversationId: 'peer-a2',
    title: 'Fix UI',
    workspaceId: wsA,
    workspacePath: pathA,
    workspaceLabel: 'alpha',
    providerId: 'anthropic',
    model: 'claude-sonnet',
  });
  markSessionOpen({
    sessionId: 'peer-b1',
    conversationId: 'peer-b1',
    title: 'Other Repo',
    workspaceId: wsB,
    workspacePath: pathB,
    workspaceLabel: 'beta',
    providerId: 'gemini',
    model: 'gemini-2.5-pro',
  });

  const toolAct = updateSessionActivityFromEvent('peer-a1', {
    type: 'tool_call',
    serverName: 'agent',
    toolName: 'agent__edit_file',
    args: JSON.stringify({ path: path.join(pathA, 'src', 'auth.ts') }),
  });
  assert.equal(toolAct.changed, true);
  assert.equal(toolAct.immediate, true);
  assert.equal(toolAct.peer?.phase, 'tool');
  assert.equal(toolAct.peer?.activeTool, 'edit_file');
  assert.equal(toolAct.peer?.activeTarget, 'src/auth.ts');
  assert.equal(toolAct.peer?.stepCount, 1);

  updateSessionActivityFromEvent('peer-a1', {
    type: 'tool_result',
    serverName: 'agent',
    toolName: 'agent__edit_file',
    ok: true,
    summary: 'ok',
    diffstat: { added: 12, removed: 3 },
  });

  // From peer-a2's perspective in wsA, only peer-a1 is returned (excludes self and wsB)
  const peersForA2 = listWorkspacePeerSessions({
    workspaceId: wsA,
    workspacePath: pathA,
    excludeConversationId: 'peer-a2',
  });
  assert.equal(peersForA2.length, 1);
  assert.equal(peersForA2[0]?.conversationId, 'peer-a1');
  assert.equal(peersForA2[0]?.diffAdded, 12);
  assert.equal(peersForA2[0]?.diffRemoved, 3);
  assert.equal(peersForA2[0]?.running, true);

  // Closing peer-a1 keeps it visible briefly in grace window as running=false,
  // while listSessions / isSessionRunning stay strictly active-only.
  markSessionClose('peer-a1');
  assert.equal(isSessionRunning('peer-a1'), false);
  assert.equal(listSessions().some((s) => s.sessionId === 'peer-a1'), false);

  const afterClose = listWorkspacePeerSessions({
    workspaceId: wsA,
    workspacePath: pathA,
    excludeConversationId: 'peer-a2',
  });
  assert.equal(afterClose.length, 1);
  assert.equal(afterClose[0]?.running, false);
  assert.equal(afterClose[0]?.phase, 'idle');

  // Cleanup remaining open test sessions
  markSessionClose('peer-a2');
  markSessionClose('peer-b1');
});
