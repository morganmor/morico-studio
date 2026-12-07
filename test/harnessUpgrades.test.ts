import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

const TEMP_HOME = mkdtempSync(path.join(tmpdir(), 'moriko-upgrades-home-'));
const TEMP_WS = mkdtempSync(path.join(tmpdir(), 'moriko-upgrades-ws-'));
process.env.MORIKO_HOME = TEMP_HOME;

test.after(() => {
  rmSync(TEMP_HOME, { recursive: true, force: true });
  rmSync(TEMP_WS, { recursive: true, force: true });
});

test('Req 1: system prompt injects compaction-runtime awareness from Checkpoint 1.0 and preserves scope on Checkpoint 2.0+', async () => {
  const { buildHarnessInjections } = await import('../server/agents/systemPrompt.js');
  const { buildCompactionSystemInjection } = await import('../shared/compactionChain.js');

  const injectionsCp1 = await buildHarnessInjections(
    {
      agentMode: true,
      autoCompact: true,
      compactThresholdRatio: 0.9,
      maxContextTokens: 128_000,
    },
    'session-compaction-awareness-1',
    [],
    'deepseek-chat',
    undefined,
    undefined,
    { context: 128_000, maxOutput: 8192 },
    { activeCheckpointNumber: 1 },
  );

  const runtimeCp1 = injectionsCp1.find((entry) => entry.id === 'compaction-runtime');
  assert.ok(runtimeCp1, 'compaction-runtime injection must be present from Checkpoint 1.0');
  assert.match(runtimeCp1.content, /ACTIVE CHECKPOINT 1\.0/);
  assert.doesNotMatch(runtimeCp1.content, /128,000|115,200|Effective context window|trigger:/i);
  assert.match(runtimeCp1.content, /Automatic context compaction is ENABLED/);
  assert.match(runtimeCp1.content, /STRICTLY FORBIDDEN from reducing scope/);

  const injectionsCp2 = await buildHarnessInjections(
    {
      agentMode: true,
      autoCompact: true,
      compactThresholdTokens: 90_000,
    },
    'session-compaction-awareness-1',
    [],
    'deepseek-chat',
    undefined,
    undefined,
    { context: 128_000, maxOutput: 8192 },
    { activeCheckpointNumber: 2 },
  );
  const runtimeCp2 = injectionsCp2.find((entry) => entry.id === 'compaction-runtime');
  assert.ok(runtimeCp2);
  assert.match(runtimeCp2.content, /ACTIVE CHECKPOINT 2\.0/);
  assert.doesNotMatch(runtimeCp2.content, /90,000|128,000|Effective context window|trigger:/i);

  const cpInj = buildCompactionSystemInjection({
    summary: 'Summary 1',
    coveredTurnIds: ['u1', 'a1'],
    trigger: 'context-limit',
    createdAt: Date.now(),
    checkpoints: [
      {
        id: 'checkpoint-1',
        index: 1,
        summary: 'Summary 1',
        coveredTurnIds: ['u1', 'a1'],
        trigger: 'context-limit',
        createdAt: Date.now(),
      },
    ],
  });
  assert.ok(cpInj);
  assert.match(cpInj.content, /2\.0 -> 3\.0/);
  assert.match(cpInj.content, /Do NOT reduce the original user scope due to context limits/);
});

test('Req 2: reasoning-recon appends clean Markdown once per completed reasoning block and skips compaction requests', async () => {
  const { createReasoningBlockEmitter } = await import('../server/reasoning.js');
  const { flushReasoningRecon, readReasoningRecon, reasoningReconFilePath } = await import(
    '../server/agents/reasoning-recon.js'
  );
  const { reasoningReconDir } = await import('../server/paths.js');

  const sid = 'session-recon-test-1';
  const expectedPath = reasoningReconFilePath(sid);
  assert.ok(expectedPath.startsWith(reasoningReconDir));

  const events: Array<{ type: string }> = [];
  const emitter = createReasoningBlockEmitter((ev) => events.push({ type: ev.type }), undefined, sid, {
    model: 'deepseek-v4',
  });

  // Push streaming deltas — must NOT write to disk until end()
  emitter.push('Step 1: inspect parser.ts\r\n');
  emitter.push('\r\n\r\nStep 2: verify AST nodes.');
  assert.equal(existsSync(expectedPath), false, 'file should not be written per token delta');

  emitter.end();
  await flushReasoningRecon(sid);

  assert.equal(existsSync(expectedPath), true, 'reasoning-recon markdown file must exist after end()');
  const afterFirst = readFileSync(expectedPath, 'utf8');
  assert.match(afterFirst, /^# Reasoning Recon — `session-recon-test-1`/);
  assert.match(afterFirst, /## Reasoning #1 · `[^`]+` · `deepseek-v4`/);
  assert.match(afterFirst, /Step 1: inspect parser\.ts\n\nStep 2: verify AST nodes\./);

  // Second reasoning block must append cleanly without rewriting prior content
  emitter.push('Block 2: run verification suite.');
  emitter.end();
  await flushReasoningRecon(sid);

  const afterSecond = readReasoningRecon(sid);
  assert.equal(afterSecond.exists, true);
  assert.ok(afterSecond.content.includes('Step 1: inspect parser.ts'), 'first block must be preserved');
  assert.ok(afterSecond.content.includes('Block 2: run verification suite.'), 'second block must be appended');
  const headingMatches = afterSecond.content.match(/^## Reasoning #\d+/gm) ?? [];
  assert.equal(headingMatches.length, 2, 'exactly two appended reasoning sections expected');

  // skipRecon must not create or append anything
  const skipSid = 'session-recon-skip';
  const skipEmitter = createReasoningBlockEmitter(() => {}, undefined, skipSid, {
    model: 'deepseek-v4',
    skipRecon: true,
  });
  skipEmitter.push('Internal compaction scratchpad reasoning');
  skipEmitter.end();
  await flushReasoningRecon(skipSid);
  assert.equal(existsSync(reasoningReconFilePath(skipSid)), false);
});

test('Req 3: live mid-run Read-Only toggle aborts active generation immediately and restricts same turn to agent__read_file only', async () => {
  const { setSessionReadOnly, isSessionReadOnly } = await import('../server/agents/harness-state.js');
  const { prepareTools, executeCalls, createTurnCompletionGate } = await import('../server/mcp/loop.js');
  const { callAgentTool } = await import('../server/agents/tools/dispatcher.js');
  const { streamOpenAiCompatible } = await import('../server/adapters/openai.js');
  const { setActiveWorkspace, addWorkspace } = await import('../server/agents/workspace.js');

  const sampleFile = path.join(TEMP_WS, 'notes.txt');
  writeFileSync(sampleFile, 'hello from read_file\n', 'utf8');
  const ws = addWorkspace(TEMP_WS, 'Upgrade Test WS');
  const sid = 'session-live-readonly-1';
  setActiveWorkspace(ws.id, sid);
  setSessionReadOnly(sid, false);

  // 1. Unit check: prepareTools, callAgentTool, executeCalls, completionGate under Read-Only
  setSessionReadOnly(sid, true);
  assert.equal(isSessionReadOnly(sid), true);

  const preparedRo = await prepareTools(
    { agentMode: true, useMcp: true, terminalMode: 'auto', webAccess: true },
    (tools) => tools.map((t) => t.wireName),
    { sessionId: sid },
  );
  assert.deepEqual(preparedRo.defs, ['agent__read_file'], 'Read-Only prepareTools must expose ONLY agent__read_file');

  const blockedWrite = await callAgentTool('write', { path: 'evil.txt', content: 'nope' }, { sessionId: sid });
  assert.equal(blockedWrite.ok, false);
  assert.match(blockedWrite.text, /READ-ONLY MODE ACTIVE/);
  assert.equal(existsSync(path.join(TEMP_WS, 'evil.txt')), false, 'write tool must not touch disk in Read-Only mode');

  const allowedRead = await callAgentTool('read_file', { path: 'notes.txt' }, { sessionId: sid });
  assert.equal(allowedRead.ok, true);
  assert.match(allowedRead.text, /hello from read_file/);

  const execBlocked = await executeCalls(
    [{ id: 'call-1', wireName: 'agent__write', rawArgs: JSON.stringify({ path: 'evil2.txt', content: 'nope' }) }],
    preparedRo.byName,
    undefined,
    undefined,
    sid,
  );
  assert.equal(execBlocked.events.some((ev) => ev.type === 'tool_result' && ev.ok === false && /READ-ONLY/.test(ev.summary)), true);
  assert.equal(existsSync(path.join(TEMP_WS, 'evil2.txt')), false);

  const gate = createTurnCompletionGate({ enabled: true, sessionId: sid });
  gate.observeFollowUp([{ wireName: 'agent__write', ok: true, text: 'ok' }]);
  assert.equal(gate.evaluateStop('stop'), null, 'completion gate must not deadlock in Read-Only mode');

  // 2. Live mid-stream test via local mock OpenAI SSE server:
  // Flip Read-Only ON while Round 1 is actively streaming before it finishes.
  setSessionReadOnly(sid, false);
  const observedToolNamesPerRound: string[][] = [];
  let round1AbortedOnServer = false;

  const mockServer = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        tools?: Array<{ function?: { name?: string } }>;
      };
      const toolNames = (body.tools ?? []).map((t) => t.function?.name ?? '');
      observedToolNamesPerRound.push(toolNames);
      const roundIdx = observedToolNamesPerRound.length;

      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });

      if (roundIdx === 1) {
        // Emit reasoning + partial text, then pause while user flips Read-Only ON mid-generation!
        res.write(
          `data: ${JSON.stringify({
            choices: [{ delta: { reasoning_content: 'Planning to edit notes.txt now.' }, finish_reason: null }],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            choices: [{ delta: { content: 'Starting edit...' }, finish_reason: null }],
          })}\n\n`,
        );
        req.on('close', () => {
          round1AbortedOnServer = true;
        });
        // Trigger user flipping Read-Only ON mid-generation!
        setTimeout(() => {
          setSessionReadOnly(sid, true);
        }, 40);
        // If it did NOT abort, this write tool call would fire at 500ms:
        const fallbackTimer = setTimeout(() => {
          if (!res.writableEnded) {
            res.write(
              `data: ${JSON.stringify({
                choices: [
                  {
                    delta: {
                      tool_calls: [
                        {
                          index: 0,
                          id: 'tc_write_1',
                          type: 'function',
                          function: { name: 'agent__write', arguments: '{"path":"must_not_exist.txt","content":"bad"}' },
                        },
                      ],
                    },
                    finish_reason: 'tool_calls',
                  },
                ],
              })}\n\n`,
            );
            res.write('data: [DONE]\n\n');
            res.end();
          }
        }, 500);
        req.on('close', () => clearTimeout(fallbackTimer));
        return;
      }

      // Round 2 (same turn, after live Read-Only switch!): respond cleanly without writes.
      res.write(
        `data: ${JSON.stringify({
          choices: [{ delta: { reasoning_content: 'Read-Only is active; only read_file is available.' }, finish_reason: null }],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          choices: [{ delta: { content: 'Acknowledged: Read-Only mode active.' }, finish_reason: 'stop' }],
        })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });

  await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
  const address = mockServer.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;

  const events: Array<{ type: string; id?: string; delta?: string }> = [];
  try {
    await streamOpenAiCompatible(
      {
        baseUrl,
        apiKey: 'test-key',
        model: 'mock-reasoner',
        providerId: 'openai',
        messages: [{ role: 'user', content: 'Edit notes.txt please.' }],
        settings: {
          agentMode: true,
          useMcp: false,
          terminalMode: 'auto',
          webAccess: false,
          thinkingLevel: 'medium',
        },
        harnessInjections: [],
        sessionId: sid,
        capability: { context: 128_000, maxOutput: 4096, reasoning: true },
        reviewGateEnabled: true,
      },
      (ev) => {
        events.push({
          type: ev.type,
          id: 'id' in ev ? (ev.id as string | undefined) : undefined,
          delta: 'delta' in ev ? (ev.delta as string | undefined) : undefined,
        });
      },
    );
  } finally {
    await new Promise<void>((resolve) => mockServer.close(() => resolve()));
  }

  assert.equal(observedToolNamesPerRound.length, 2, 'same turn must continue immediately into Round 2 after live Read-Only toggle');
  assert.ok(observedToolNamesPerRound[0]!.length > 1, 'Round 1 started with full agent toolset');
  assert.ok(observedToolNamesPerRound[0]!.includes('agent__write'), 'Round 1 initially had agent__write');
  assert.deepEqual(
    observedToolNamesPerRound[1],
    ['agent__read_file'],
    'Round 2 of the SAME turn must immediately revoke all tools except agent__read_file',
  );
  assert.equal(round1AbortedOnServer, true, 'Round 1 upstream stream must be aborted immediately mid-generation');
  assert.equal(existsSync(path.join(TEMP_WS, 'must_not_exist.txt')), false, 'no write tool may execute after Read-Only toggle');
  assert.ok(
    events.some((ev) => ev.type === 'harness_injection' && ev.id === 'read-only-mode-live'),
    'adapter must emit live Read-Only harness injection event',
  );

  // Verify reasoning blocks from BOTH Round 1 (aborted) and Round 2 were cleanly appended to reasoning-recon
  const { flushReasoningRecon, readReasoningRecon } = await import('../server/agents/reasoning-recon.js');
  await flushReasoningRecon(sid);
  const recon = readReasoningRecon(sid);
  assert.equal(recon.exists, true);
  assert.ok(recon.content.includes('Planning to edit notes.txt now.'));
  assert.ok(recon.content.includes('Read-Only is active; only read_file is available.'));
});

test('Req 4: server sync and config patch never drop a newly appended CompactionCard turn', async () => {
  const storeMod = await import('../server/conversationStore.js');

  const convId = 'conv-compaction-card-1';
  const t0 = Date.now() - 5000;
  // Seed initial conversation with 2 turns on server
  storeMod.patchConversationConfig(convId, {
    initialConversation: {
      id: convId,
      title: 'Mid-run compaction test',
      createdAt: t0,
      updatedAt: t0,
      rev: 1,
      providerId: 'openai',
      model: 'mock-model',
      settings: { autoCompact: true },
      turns: [
        { id: 'u1', role: 'user', content: 'Do big task', createdAt: t0 },
        { id: 'a1', role: 'assistant', content: 'Working...', createdAt: t0 + 10 },
      ],
    },
  });

  // Simulate PATCH /config arriving from setCompaction (bumps server rev & updatedAt WITHOUT compaction card turn yet)
  const afterConfig = storeMod.patchConversationConfig(convId, {
    hasCompaction: true,
    compaction: {
      summary: '## Primary Request\n- big task',
      coveredTurnIds: ['u1', 'a1'],
      trigger: 'context-limit',
      createdAt: t0 + 200,
      checkpoints: [
        {
          id: 'checkpoint-1',
          index: 1,
          summary: '## Primary Request\n- big task',
          coveredTurnIds: ['u1', 'a1'],
          trigger: 'context-limit',
          createdAt: t0 + 200,
        },
      ],
    },
  });
  assert.ok(afterConfig);
  assert.equal((afterConfig.turns as unknown[]).length, 2, 'PATCH /config alone still has 2 turns on server');

  // Now client flushes conversation containing the committed CompactionCard turn (noteId) with strictly newer updatedAt/rev
  const cardCreatedAt = (afterConfig.updatedAt as number) + 10;
  storeMod.syncStoredConversations(
    [
      {
        ...afterConfig,
        rev: ((afterConfig.rev as number) ?? 0) + 1,
        updatedAt: cardCreatedAt,
        turns: [
          ...(afterConfig.turns as unknown[]),
          {
            id: 'turn-cp-card-1',
            role: 'assistant',
            kind: 'compaction',
            content: '## Primary Request\n- big task\n## Current Work\n- step 1\n## Next Step\n- step 2',
            createdAt: cardCreatedAt,
            compactionMeta: {
              covered: 2,
              replacedTokens: 90_000,
              trigger: 'context-limit',
              checkpointIndex: 1,
              nextCheckpoint: 2,
            },
          },
        ],
      },
    ],
    [],
  );

  await storeMod.flushConversationWrites();
  const reloaded = storeMod.getStoredConversation(convId);
  assert.ok(reloaded);
  const turns = reloaded.turns as Array<{ id?: string; kind?: string }>;
  assert.equal(turns.length, 3);
  assert.equal(turns[2]?.id, 'turn-cp-card-1');
  assert.equal(turns[2]?.kind, 'compaction');
});

test('Auto-heal removal: write, edit_file, and overwrite preserve repeated lines and non-JS delimiters verbatim', async () => {
  const { callAgentTool } = await import('../server/agents/tools/dispatcher.js');
  const { setActiveWorkspace, addWorkspace } = await import('../server/agents/workspace.js');
  const { setSessionReadOnly } = await import('../server/agents/harness-state.js');

  assert.equal(
    existsSync(path.join(process.cwd(), 'server', 'agents', 'edit-heal.ts')),
    false,
    'defective server/agents/edit-heal.ts must be deleted',
  );

  const ws = addWorkspace(TEMP_WS, 'No Auto Heal WS');
  const sid = 'session-no-auto-heal-1';
  setActiveWorkspace(ws.id, sid);
  setSessionReadOnly(sid, false);

  // 1. Repeated statements and multi-line blocks in TS must NOT be stripped silently
  const initialTs = 'export function run(step: () => void): void {\n  step();\n}\n';
  const createTs = await callAgentTool('write', { path: 'repeat.ts', content: initialTs }, { sessionId: sid });
  assert.equal(createTs.ok, true);
  assert.equal(createTs.text.includes('auto-heal'), false);

  const repeatedTs = [
    'export function run(step: () => void): void {',
    '  step();',
    '  step();',
    '  const rows = [',
    '    [0, 0, 0],',
    '    [0, 0, 0],',
    '  ];',
    '  void rows;',
    '}',
    '',
  ].join('\n');
  const editTs = await callAgentTool(
    'edit_file',
    { path: 'repeat.ts', oldString: initialTs, newString: repeatedTs },
    { sessionId: sid },
  );
  assert.equal(editTs.ok, true);
  assert.equal(editTs.text.includes('auto-heal'), false);
  assert.equal(readFileSync(path.join(TEMP_WS, 'repeat.ts'), 'utf8'), repeatedTs);

  // 2. Rust lifetime `'a` + standalone closing braces must NOT be blanked by JS delimiter scanner
  const initialRs = "pub fn first<'a>(s: &'a str) -> &'a str {\n    s\n}\n";
  const createRs = await callAgentTool('write', { path: 'lifetimes.rs', content: initialRs }, { sessionId: sid });
  assert.equal(createRs.ok, true);

  const updatedRs = [
    "pub fn first<'a>(s: &'a str) -> &'a str {",
    '    if !s.is_empty() {',
    '        return s;',
    '    }',
    '    s',
    '}',
    '',
  ].join('\n');
  const overwriteRs = await callAgentTool(
    'overwrite',
    { path: 'lifetimes.rs', content: updatedRs },
    { sessionId: sid },
  );
  assert.equal(overwriteRs.ok, true);
  assert.equal(overwriteRs.text.includes('auto-heal'), false);
  assert.equal(readFileSync(path.join(TEMP_WS, 'lifetimes.rs'), 'utf8'), updatedRs);
});
