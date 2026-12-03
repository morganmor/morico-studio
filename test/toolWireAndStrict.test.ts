import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  extractPrimaryToolError,
  formatToolArgsForDisplay,
  formatToolDisplayName,
  orderToolJsonString,
  sanitizeToolArgsForModelHistory,
  toStrictWireSchema,
  toWireSchema,
} from '../shared/toolWire.js';
import { wireMessages } from '../shared/contextPlan.js';
import { toGeminiDeclaration, toGeminiDeclarationLegacy } from '../server/adapters/geminiSchema.js';
import { probeProviderStrictSupport } from '../server/providerStrictProbe.js';
import { ProviderStore } from '../server/store.js';
import { listAgentToolDefs } from '../server/agents/tools/catalogue.js';

test('orderToolJsonString always places path first and heavy content last', () => {
  const input = JSON.stringify({
    content: 'export const x = 1;\n'.repeat(20),
    verify_syntax: true,
    dry_run: false,
    path: 'src/components/App.tsx',
  });
  const ordered = orderToolJsonString(input);
  const keys = Object.keys(JSON.parse(ordered) as Record<string, unknown>);
  assert.equal(keys[0], 'path');
  assert.equal(keys[keys.length - 1], 'content');
  assert.ok(ordered.indexOf('"path"') < ordered.indexOf('"verify_syntax"'));
  assert.ok(ordered.indexOf('"verify_syntax"') < ordered.indexOf('"content"'));
});

test('toWireSchema & toStrictWireSchema enforce snake_case, path-first order, and safe strict eligibility', () => {
  const writeSchema = {
    type: 'object',
    properties: {
      content: { type: 'string', description: 'Body' },
      verifySyntax: { type: 'boolean', description: 'Verify' },
      dryRun: { type: 'boolean', description: 'Dry run' },
      path: { type: 'string', description: 'Path' },
    },
    required: ['content', 'path'],
  };

  const wire = toWireSchema(writeSchema);
  assert.deepEqual(Object.keys(wire.properties as Record<string, unknown>), [
    'path',
    'dry_run',
    'verify_syntax',
    'content',
  ]);
  assert.deepEqual(wire.required, ['path', 'content']);

  const strictified = toStrictWireSchema(writeSchema, true, true);
  assert.equal(strictified.strict, true);
  assert.equal(strictified.schema.additionalProperties, false);
  assert.deepEqual(strictified.schema.required, ['path', 'dry_run', 'verify_syntax', 'content']);
  const strictProps = strictified.schema.properties as Record<string, Record<string, unknown>>;
  assert.equal(strictProps.path.type, 'string');
  assert.deepEqual(strictProps.dry_run.type, ['boolean', 'null']);
  assert.deepEqual(strictProps.verify_syntax.type, ['boolean', 'null']);
  assert.equal(strictProps.content.type, 'string');

  // Open dictionary schema (e.g. agent__backend spec/body) must fall back to strict: false
  const openDictSchema = {
    type: 'object',
    properties: {
      mode: { type: 'string' },
      body: { type: 'object', description: 'Arbitrary JSON body' },
    },
    required: ['mode'],
  };
  const openStrict = toStrictWireSchema(openDictSchema, true, true);
  assert.equal(openStrict.strict, false);
  assert.equal(openStrict.schema.additionalProperties, undefined);
});

test('Gemini declarations preserve path-first ordering and propertyOrdering', () => {
  const wire = toWireSchema({
    type: 'object',
    properties: {
      content: { type: 'string' },
      path: { type: 'string' },
    },
    required: ['content', 'path'],
  });

  const decl = toGeminiDeclaration({ wireName: 'agent__write', description: 'Write', inputSchema: wire });
  const schema = decl.parametersJsonSchema as { properties: Record<string, unknown> };
  assert.deepEqual(Object.keys(schema.properties), ['path', 'content']);

  const legacy = toGeminiDeclarationLegacy({ wireName: 'agent__write', description: 'Write', inputSchema: wire });
  const legacyParams = legacy.parameters as { propertyOrdering: string[] };
  assert.deepEqual(legacyParams.propertyOrdering, ['path', 'content']);
});

test('probeProviderStrictSupport detects strict support and persists in providers.json', async () => {
  const okFetch = (async () =>
    new Response(JSON.stringify({ id: 'chatcmpl-1', choices: [] }), { status: 200 })) as typeof fetch;
  const supported = await probeProviderStrictSupport({
    kind: 'openai',
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test',
    models: ['gpt-test'],
    fetchImpl: okFetch,
  });
  assert.equal(supported, true);

  const rejectFetch = (async () =>
    new Response(
      JSON.stringify({ error: { message: 'Unknown field "strict" in tools[0].function' } }),
      { status: 400 },
    )) as typeof fetch;
  const unsupported = await probeProviderStrictSupport({
    kind: 'openai',
    baseUrl: 'https://api.legacy.com/v1',
    apiKey: 'sk-test',
    models: ['legacy-model'],
    fetchImpl: rejectFetch,
  });
  assert.equal(unsupported, false);

  const geminiResult = await probeProviderStrictSupport({
    kind: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    apiKey: 'gm-test',
    models: ['gemini-2.5-pro'],
  });
  assert.equal(geminiResult, false);

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'moriko-strict-store-'));
  try {
    const store = new ProviderStore(tmpDir);
    const saved = await store.upsert({
      id: 'custom-strict',
      label: 'Custom Strict',
      kind: 'openai',
      baseUrl: 'https://api.example.com/v1',
      models: ['gpt-test'],
      strictTools: supported,
    });
    assert.equal(saved.strictTools, true);

    await store.setStrictTools('openai', false);
    const reloaded = new ProviderStore(tmpDir);
    assert.equal(await reloaded.getStrictTools('custom-strict'), true);
    assert.equal(await reloaded.getStrictTools('openai'), false);

    const rawFile = JSON.parse(await fs.readFile(path.join(tmpDir, 'providers.json'), 'utf8')) as {
      providers: Array<{ id: string; strictTools?: boolean }>;
      builtInStrictTools?: Record<string, boolean>;
    };
    assert.equal(rawFile.providers[0]?.strictTools, true);
    assert.equal(rawFile.builtInStrictTools?.openai, false);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('failed tool calls strip broken JSON/code from model history while keeping valid tool_call_id & root error', () => {
  const brokenPayload = JSON.stringify({
    content: 'const broken = "very long wrong payload";\n'.repeat(100),
  });
  const sanitized = sanitizeToolArgsForModelHistory(brokenPayload, false, 'schema_error');
  assert.equal(sanitized, '{}');

  const verboseError = [
    'agent__write: Missing required argument "path" for agent__write. Next step: fix the arguments and resend the tool call.',
    '',
    '```tsx',
    'export function HugeEchoedCode() {}',
    '```',
    '',
    '── HARNESS SUPERVISORY ADVISORY ──',
    'Long noise block that should not pollute model attention.',
  ].join('\n');
  const concise = extractPrimaryToolError(verboseError, 'schema_error');
  assert.match(concise, /Missing required argument "path"/);
  assert.match(concise, /FIRST key in JSON/);
  assert.doesNotMatch(concise, /HugeEchoedCode/);
  assert.doesNotMatch(concise, /HARNESS SUPERVISORY ADVISORY/);

  const messages = wireMessages({
    content: '',
    segments: [
      {
        id: 'seg-fail',
        type: 'tool',
        toolCallId: 'call_bad_1',
        serverName: 'Workspace',
        toolName: 'write',
        args: brokenPayload,
        summary: verboseError,
        ok: false,
      },
      {
        id: 'seg-ok',
        type: 'tool',
        toolCallId: 'call_ok_2',
        serverName: 'Workspace',
        toolName: 'write',
        args: JSON.stringify({ content: 'export const ok = 1;\n', path: 'src/ok.ts' }),
        summary: 'Created src/ok.ts (21 bytes).',
        ok: true,
      },
    ],
  });

  assert.equal(messages.length, 3);
  const assistantMsg = messages[0]!;
  assert.equal(assistantMsg.role, 'assistant');
  assert.equal(assistantMsg.tool_calls?.length, 2);
  // Protocol IDs intact, failed call stripped to {}, successful call ordered path-first
  assert.equal(assistantMsg.tool_calls?.[0]?.id, 'call_bad_1');
  assert.equal(assistantMsg.tool_calls?.[0]?.function.arguments, '{}');
  assert.equal(assistantMsg.tool_calls?.[1]?.id, 'call_ok_2');
  assert.equal(
    assistantMsg.tool_calls?.[1]?.function.arguments,
    '{"path":"src/ok.ts","content":"export const ok = 1;\\n"}',
  );

  // Tool result messages paired 1-to-1 by tool_call_id
  assert.equal(messages[1]?.role, 'tool');
  assert.equal(messages[1]?.tool_call_id, 'call_bad_1');
  assert.doesNotMatch(String(messages[1]?.content), /HARNESS SUPERVISORY ADVISORY/);
  assert.equal(messages[2]?.role, 'tool');
  assert.equal(messages[2]?.tool_call_id, 'call_ok_2');
});

test('catalogue descriptions use snake_case parameter names without camelCase clashes', () => {
  const defs = listAgentToolDefs();
  const joined = defs.map((d) => `${d.wireName}: ${d.description}`).join('\n');
  const forbiddenCamelParams = [
    'verifySyntax',
    'dryRun',
    'oldString',
    'newString',
    'replaceAll',
    'lineHint',
    'expectedReadHash',
    'preserveEol',
    'wordLevel',
    'offsetLine',
    'maxLines',
    'todoId',
    'todoIds',
    'compareTabId',
    'includeStyles',
    'captureWebgl',
    'newTab',
    'startY',
    'endY',
    'settleMs',
  ];
  for (const param of forbiddenCamelParams) {
    assert.ok(!joined.includes(param), `Found stray camelCase param "${param}" in tool catalogue descriptions`);
  }
});

test('formatToolDisplayName & formatToolArgsForDisplay render clean camelCase for User UI', () => {
  assert.equal(formatToolDisplayName('browser_eval'), 'browserEval');
  assert.equal(formatToolDisplayName('browser_screenshot'), 'browserScreenshot');
  assert.equal(formatToolDisplayName('browser_reload'), 'browserReload');
  assert.equal(formatToolDisplayName('browser_wait'), 'browserWait');
  assert.equal(formatToolDisplayName('browser_scroll_sequence'), 'browserScrollSequence');
  assert.equal(formatToolDisplayName('agent__read_file'), 'readFile');
  assert.equal(formatToolDisplayName('agent__todo_update'), 'todoUpdate');
  assert.equal(formatToolDisplayName('call-sub-agent'), 'callSubAgent');
  assert.equal(formatToolDisplayName('mcp__github__list_pull_requests'), 'listPullRequests');

  const rawArgs = JSON.stringify({
    content: 'console.log(1);',
    verify_syntax: true,
    dry_run: false,
    path: 'src/index.ts',
  });
  const displayArgs = formatToolArgsForDisplay(rawArgs);
  assert.equal(
    displayArgs,
    '{"path":"src/index.ts","dryRun":false,"verifySyntax":true,"content":"console.log(1);"}',
  );
});
