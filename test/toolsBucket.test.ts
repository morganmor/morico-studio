import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

const TEMP_HOME = mkdtempSync(path.join(tmpdir(), 'moriko-tools-bucket-home-'));
const TEMP_WS = mkdtempSync(path.join(tmpdir(), 'moriko-tools-bucket-ws-'));
process.env.MORIKO_HOME = TEMP_HOME;

test.after(() => {
  rmSync(TEMP_HOME, { recursive: true, force: true });
  rmSync(TEMP_WS, { recursive: true, force: true });
});

test('Tools Bucket toggles apply in real time across dispatcher, nested exec, system prompt, and live prepared catalogue', async () => {
  const { callAgentTool } = await import('../server/agents/tools/dispatcher.js');
  const { agentHarnessInjection } = await import('../server/agents/systemPrompt.js');
  const { setSessionToolEnabled, getDisabledTools } = await import('../server/agents/harness-state.js');
  const { prepareTools, syncToolsBucketIfChanged, executeCalls } = await import('../server/mcp/loop.js');
  const { addWorkspace, setActiveWorkspace } = await import('../server/agents/workspace.js');

  const ws = addWorkspace(TEMP_WS, 'bucket-ws');
  const sessionId = 'session-tools-bucket-live';
  setActiveWorkspace(ws.id, sessionId);
  const ctx = { sessionId };

  writeFileSync(path.join(TEMP_WS, 'sample.txt'), 'hello world\n', 'utf8');

  const settings = {
    useMcp: false,
    agentMode: true,
    terminalMode: 'auto' as const,
    webAccess: false,
  };

  // Initially all harness tools are enabled
  let prepared = await prepareTools(settings, (tools) => tools, { sessionId });
  const initialDefsJson = JSON.stringify(prepared.defs);
  assert.equal(prepared.byName.has('agent__exec'), true);
  assert.equal(prepared.byName.has('agent__vault_restore'), true);
  assert.equal(prepared.byName.has('agent__read_file'), true);

  // 1. User disables exec + vault_restore live mid-run
  setSessionToolEnabled(sessionId, 'agent__exec', false);
  setSessionToolEnabled(sessionId, 'agent__vault_restore', false);
  assert.deepEqual(getDisabledTools(sessionId), ['agent__exec', 'agent__vault_restore']);

  // Direct calls are blocked immediately
  const blockedExec = await callAgentTool('agent__exec', { code: 'text("hi")' }, ctx);
  assert.equal(blockedExec.ok, false);
  assert.equal(blockedExec.errorCode, 'tool_disabled');
  assert.match(blockedExec.text, /agent__exec/);

  const blockedRestore = await callAgentTool('agent__vault_restore', { snapshotId: 'snap1' }, ctx);
  assert.equal(blockedRestore.ok, false);
  assert.equal(blockedRestore.errorCode, 'tool_disabled');

  // executeCalls also blocks immediately even when using a previously prepared catalogue!
  const execBatch = await executeCalls(
    [{ id: 'call_1', wireName: 'agent__exec', rawArgs: JSON.stringify({ code: 'text("nope")' }) }],
    prepared.byName,
    undefined,
    undefined,
    sessionId,
    'auto',
  );
  const batchResult = execBatch.events.find((e) => e.type === 'tool_result');
  assert.ok(batchResult && batchResult.type === 'tool_result');
  assert.equal(batchResult.ok, false);
  assert.match(batchResult.summary, /TOOL DISABLED BY USER/);

  // KV-cache preservation: syncToolsBucketIfChanged and prepareTools keep the complete
  // provider tool catalogue byte-identical; blocking stays strictly at harness level.
  let emittedChars = -1;
  prepared = await syncToolsBucketIfChanged(
    prepared,
    settings,
    (tools) => tools,
    { sessionId, readOnly: false },
    (chars) => {
      emittedChars = chars;
    },
  );
  assert.equal(emittedChars, -1);
  assert.equal(JSON.stringify(prepared.defs), initialDefsJson);
  assert.equal(prepared.byName.has('agent__exec'), true);
  assert.equal(prepared.byName.has('agent__vault_restore'), true);
  assert.equal(prepared.byName.has('agent__read_file'), true);

  const freshPrepared = await prepareTools(settings, (tools) => tools, { sessionId });
  assert.equal(JSON.stringify(freshPrepared.defs), initialDefsJson);
  assert.equal(freshPrepared.byName.has('agent__exec'), true);
  assert.equal(freshPrepared.byName.has('agent__vault_restore'), true);

  // System prompt keeps the complete built-in tools list so KV-cache prefix never breaks
  const prompt = agentHarnessInjection('auto', sessionId);
  assert.ok(prompt);
  assert.match(prompt.content, /- agent__exec:/);
  assert.match(prompt.content, /- agent__vault_restore:/);
  assert.match(prompt.content, /- agent__read_file:/);

  // 2. Re-enable exec, keep write disabled -> nested tools.write() INSIDE exec is STILL blocked live!
  setSessionToolEnabled(sessionId, 'agent__exec', true);
  setSessionToolEnabled(sessionId, 'agent__write', false);

  const nestedAttempt = await callAgentTool(
    'agent__exec',
    {
      code: 'const r = await tools.write({ path: "smuggled.txt", content: "nope" }); text(JSON.stringify({ ok: r.ok, code: r.errorCode }));',
    },
    ctx,
  );
  assert.equal(nestedAttempt.ok, true, nestedAttempt.text);
  assert.match(nestedAttempt.text, /"ok":false/);
  assert.match(nestedAttempt.text, /"code":"tool_disabled"/);
  assert.equal(existsSync(path.join(TEMP_WS, 'smuggled.txt')), false);

  // 3. Re-enable write -> immediately allowed again & restored in live prepared catalogue
  setSessionToolEnabled(sessionId, 'agent__write', true);
  const nowAllowed = await callAgentTool(
    'agent__write',
    { path: 'allowed.txt', content: 'clean\n' },
    ctx,
  );
  assert.equal(nowAllowed.ok, true, nowAllowed.text);
  assert.equal(readFileSync(path.join(TEMP_WS, 'allowed.txt'), 'utf8'), 'clean\n');

  prepared = await syncToolsBucketIfChanged(prepared, settings, (tools) => tools, {
    sessionId,
    readOnly: false,
  });
  assert.equal(prepared.byName.has('agent__exec'), true);
  assert.equal(prepared.byName.has('agent__write'), true);
});

test('Tools Bucket HTTP routes list all harness tools, validate inputs strictly, and persist toggles', async () => {
  const express = (await import('express')).default;
  const { agentRouter } = await import('../server/agents/routes.js');
  const { HttpError } = await import('../server/http.js');

  const app = express();
  app.use(express.json());
  app.use('/api/agent', agentRouter());
  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const status = err instanceof HttpError ? err.status : 500;
    const message = err instanceof Error ? err.message : 'Server error';
    res.status(status).json({ error: message });
  });

  const server = app.listen(0);
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;
  const sessionId = 'session-tools-bucket-http';

  try {
    // Missing session returns 400
    const badGet = await fetch(`${base}/api/agent/tools-bucket`);
    assert.equal(badGet.status, 400);

    // Valid GET returns all harness tools with Name, Description, enabled=true
    const getRes = await fetch(`${base}/api/agent/tools-bucket?session=${encodeURIComponent(sessionId)}`);
    assert.equal(getRes.status, 200);
    const getPayload = (await getRes.json()) as {
      sessionId: string;
      disabledTools: string[];
      tools: Array<{ wireName: string; name: string; description: string; enabled: boolean }>;
    };
    assert.equal(getPayload.sessionId, sessionId);
    assert.equal(getPayload.disabledTools.length, 0);
    assert.ok(getPayload.tools.length > 30);
    const execEntry = getPayload.tools.find((t) => t.wireName === 'agent__exec');
    assert.ok(execEntry);
    assert.equal(execEntry.name, 'exec');
    assert.ok(execEntry.description.length > 10);
    assert.equal(execEntry.enabled, true);

    // None of the 9 removed tools may remain in the harness catalogue or Tools Bucket
    const removedTools = [
      'agent__layout_edit',
      'agent__backend',
      'agent__explain_error',
      'agent__scaffold',
      'agent__asset_inspect',
      'agent__adr',
      'agent__code_metrics',
      'agent__format',
      'agent__context_pack',
    ];
    for (const removed of removedTools) {
      assert.equal(
        getPayload.tools.some((t) => t.wireName === removed),
        false,
        `Removed tool "${removed}" must not appear in Tools Bucket`,
      );
    }

    // Unknown tool returns 400 (zero silent fallback)
    const badTool = await fetch(`${base}/api/agent/tools-bucket`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, wireName: 'agent__does_not_exist', enabled: false }),
    });
    assert.equal(badTool.status, 400);

    // Toggle exec OFF
    const offRes = await fetch(`${base}/api/agent/tools-bucket`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, wireName: 'agent__exec', enabled: false }),
    });
    assert.equal(offRes.status, 200);
    const offPayload = (await offRes.json()) as { ok: boolean; disabledTools: string[] };
    assert.equal(offPayload.ok, true);
    assert.deepEqual(offPayload.disabledTools, ['agent__exec']);

    // Persisted state reflected on GET immediately
    const getAfter = await fetch(`${base}/api/agent/tools-bucket?session=${encodeURIComponent(sessionId)}`);
    const afterPayload = (await getAfter.json()) as {
      disabledTools: string[];
      tools: Array<{ wireName: string; enabled: boolean }>;
    };
    assert.deepEqual(afterPayload.disabledTools, ['agent__exec']);
    assert.equal(afterPayload.tools.find((t) => t.wireName === 'agent__exec')?.enabled, false);
    assert.equal(afterPayload.tools.find((t) => t.wireName === 'agent__read_file')?.enabled, true);

    // Bulk toggle atomically seizes and restores tools in one request
    const bulkRes = await fetch(`${base}/api/agent/tools-bucket`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId,
        updates: [
          { wireName: 'agent__exec', enabled: true },
          { wireName: 'agent__write', enabled: false },
          { wireName: 'agent__delete', enabled: false },
        ],
      }),
    });
    assert.equal(bulkRes.status, 200);
    const bulkPayload = (await bulkRes.json()) as {
      ok: boolean;
      seizedTools: string[];
      restoredTools: string[];
      disabledTools: string[];
    };
    assert.equal(bulkPayload.ok, true);
    assert.deepEqual(bulkPayload.seizedTools.sort(), ['agent__delete', 'agent__write']);
    assert.deepEqual(bulkPayload.restoredTools, ['agent__exec']);
    assert.deepEqual(bulkPayload.disabledTools, ['agent__delete', 'agent__write']);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
