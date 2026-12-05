import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

const TEMP_HOME = mkdtempSync(path.join(tmpdir(), 'moriko-ninerouter-'));
process.env.MORIKO_HOME = TEMP_HOME;

test.after(() => {
  rmSync(TEMP_HOME, { recursive: true, force: true });
});

import type { ChatSettingsDTO, StreamEvent } from '../server/contracts.js';
import type { StreamParams } from '../server/sse.js';

function makeSettings(): ChatSettingsDTO {
  return {
    systemInstruction: '',
    thinkingLevel: 'high',
    temperature: 0.7,
    maxOutputTokens: null,
    topP: 1,
    structuredOutputs: false,
    useMcp: false,
    agentMode: false,
    agentWorkflow: '',
    terminalMode: 'off',
    confirmDeletes: true,
    fetchWeb: false,
    webAccess: false,
    maxContextTokens: null,
    autoCompact: false,
    compactThresholdTokens: null,
    compactThresholdRatio: 0.85,
  };
}

function makeStreamParams(baseUrl: string, overrides?: Partial<StreamParams>): StreamParams {
  return {
    baseUrl,
    apiKey: 'test-key',
    model: 'crowd/caw/glm-5.3-flash-thinking:free',
    messages: [{ role: 'user', content: 'Halo' }],
    settings: makeSettings(),
    providerId: 'custom-9router',
    signal: new AbortController().signal,
    harnessInjections: [],
    reviewGateEnabled: false,
    ...overrides,
  };
}

async function withMockUpstream(
  handler: Parameters<typeof createServer>[0],
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;
  try {
    await run(baseUrl);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('Crowd AI unclosed <think> split across 15 chunks stays 1 reasoning block and recovers Halo reply cleanly', async () => {
  const { streamNineRouter } = await import('../server/adapters/nineRouter.js');
  const chunks = [
    '<think>The user just',
    ' said "Halo" which',
    ' is "Hello" in Indonesian',
    '. This is a simple',
    ' greeting, so I should',
    ' respond naturally without calling',
    ' agent__review_user (since there',
    ' are no todos or',
    ' file edits), and end',
    ' the turn normally',
    '.\n\n\nHalo! 👋\n\nAda',
    ' yang bisa saya bantu',
    ' hari ini?',
  ];

  await withMockUpstream(
    (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      for (const deltaText of chunks) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: deltaText } }] })}\n\n`);
      }
      res.write(
        `data: ${JSON.stringify({
          choices: [{ delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 7400, completion_tokens: 72, total_tokens: 7472 },
        })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
    },
    async (baseUrl) => {
      const events: StreamEvent[] = [];
      await streamNineRouter(makeStreamParams(baseUrl), (ev) => events.push(ev));

      const starts = events.filter((e) => e.type === 'reasoning_start');
      const ends = events.filter((e) => e.type === 'reasoning_end');
      assert.equal(starts.length, 1, 'should emit exactly one unified reasoning_start');
      assert.equal(ends.length, 1, 'should emit exactly one reasoning_end');

      const reasoningText = events
        .filter((e): e is Extract<StreamEvent, { type: 'reasoning' }> => e.type === 'reasoning')
        .map((e) => e.delta)
        .join('');
      const answerText = events
        .filter((e): e is Extract<StreamEvent, { type: 'text' }> => e.type === 'text')
        .map((e) => e.delta)
        .join('');

      assert.equal(
        reasoningText,
        'The user just said "Halo" which is "Hello" in Indonesian. This is a simple greeting, so I should respond naturally without calling agent__review_user (since there are no todos or file edits), and end the turn normally.',
      );
      assert.equal(answerText, 'Halo! 👋\n\nAda yang bisa saya bantu hari ini?');
    },
  );
});

test('Closed <think> keeps multi-section \\n\\n\\n thoughts in reasoning and handles split \\n\\n + \\n across chunks', async () => {
  const { streamNineRouter } = await import('../server/adapters/nineRouter.js');

  await withMockUpstream(
    (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const deltas = [
        '<think>Part one.\n\n',
        '\nPart two stays reasoning',
        '</think>\n\nFinal answer.',
      ];
      for (const deltaText of deltas) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: deltaText } }] })}\n\n`);
      }
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    },
    async (baseUrl) => {
      const events: StreamEvent[] = [];
      await streamNineRouter(makeStreamParams(baseUrl), (ev) => events.push(ev));

      const reasoningText = events
        .filter((e): e is Extract<StreamEvent, { type: 'reasoning' }> => e.type === 'reasoning')
        .map((e) => e.delta)
        .join('');
      const answerText = events
        .filter((e): e is Extract<StreamEvent, { type: 'text' }> => e.type === 'text')
        .map((e) => e.delta)
        .join('');

      assert.equal(reasoningText, 'Part one.\n\n\nPart two stays reasoning');
      assert.equal(answerText, '\n\nFinal answer.');
    },
  );
});

test('Chunk-split \\n\\n + \\n without </think> recovers answer cleanly', async () => {
  const { streamNineRouter } = await import('../server/adapters/nineRouter.js');

  await withMockUpstream(
    (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const deltas = ['<think>CoT line.\n\n', '\nVisible reply!'];
      for (const deltaText of deltas) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: deltaText } }] })}\n\n`);
      }
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    },
    async (baseUrl) => {
      const events: StreamEvent[] = [];
      await streamNineRouter(makeStreamParams(baseUrl), (ev) => events.push(ev));

      const reasoningText = events
        .filter((e): e is Extract<StreamEvent, { type: 'reasoning' }> => e.type === 'reasoning')
        .map((e) => e.delta)
        .join('');
      const answerText = events
        .filter((e): e is Extract<StreamEvent, { type: 'text' }> => e.type === 'text')
        .map((e) => e.delta)
        .join('');

      assert.equal(reasoningText, 'CoT line.');
      assert.equal(answerText, 'Visible reply!');
    },
  );
});

test('Supports split alias tags, short (<24 char) native reasoning_content ordering, and reasoning_details', async () => {
  const { streamNineRouter } = await import('../server/adapters/nineRouter.js');

  // 1) Split alias tag + short native buffer before text
  await withMockUpstream(
    (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: 'Short CoT.' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Answer here' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    },
    async (baseUrl) => {
      const events: StreamEvent[] = [];
      await streamNineRouter(makeStreamParams(baseUrl), (ev) => events.push(ev));

      const types = events.map((e) => e.type);
      const reasoningIdx = types.indexOf('reasoning');
      const endIdx = types.indexOf('reasoning_end');
      const textIdx = types.indexOf('text');
      assert.ok(reasoningIdx >= 0 && endIdx > reasoningIdx && textIdx > endIdx, `bad event order: ${types.join(',')}`);
    },
  );

  // 2) Split alias delimiter <|begin_of_thought|> ... <|end_of_thought|> + reasoning_details skipping encrypted
  await withMockUpstream(
    (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const deltas = [
        { content: '<|begin_' },
        { content: 'of_thought|>step A' },
        { content: '<|end_of_' },
        { content: 'thought|>Done!' },
        {
          reasoning_details: [
            { type: 'reasoning.encrypted', data: 'SECRET_BLOB' },
          ],
        },
      ];
      for (const delta of deltas) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`);
      }
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    },
    async (baseUrl) => {
      const events: StreamEvent[] = [];
      await streamNineRouter(makeStreamParams(baseUrl), (ev) => events.push(ev));
      const reasoningText = events
        .filter((e): e is Extract<StreamEvent, { type: 'reasoning' }> => e.type === 'reasoning')
        .map((e) => e.delta)
        .join('');
      const answerText = events
        .filter((e): e is Extract<StreamEvent, { type: 'text' }> => e.type === 'text')
        .map((e) => e.delta)
        .join('');
      assert.equal(reasoningText, 'step A');
      assert.equal(answerText, 'Done!');
    },
  );
});

test('Downgrades rejected reasoning_effort / stream_options on HTTP 400 and falls back to non-SSE JSON response', async () => {
  const { streamNineRouter } = await import('../server/adapters/nineRouter.js');
  const seenBodies: Array<Record<string, unknown>> = [];

  await withMockUpstream(
    (req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        seenBodies.push(body);
        if (body.reasoning_effort === 'xhigh') {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Unsupported reasoning_effort enum value: xhigh' } }));
          return;
        }
        if (body.stream_options) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Unknown field: stream_options' } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  reasoning: 'Thinking from JSON fallback',
                  content: 'Final JSON response',
                },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          }),
        );
      });
    },
    async (baseUrl) => {
      const events: StreamEvent[] = [];
      await streamNineRouter(
        makeStreamParams(baseUrl, {
          model: 'custom/some-router-model',
          settings: { ...makeSettings(), thinkingLevel: 'xhigh' },
        }),
        (ev) => events.push(ev),
      );

      assert.equal(seenBodies.length, 3);
      assert.equal(seenBodies[0]?.reasoning_effort, 'xhigh');
      assert.equal(seenBodies[1]?.reasoning_effort, 'high');
      assert.equal(seenBodies[2]?.stream_options, undefined);

      const answerText = events
        .filter((e): e is Extract<StreamEvent, { type: 'text' }> => e.type === 'text')
        .map((e) => e.delta)
        .join('');
      const reasoningText = events
        .filter((e): e is Extract<StreamEvent, { type: 'reasoning' }> => e.type === 'reasoning')
        .map((e) => e.delta)
        .join('');
      assert.equal(reasoningText, 'Thinking from JSON fallback');
      assert.equal(answerText, 'Final JSON response');
    },
  );
});

test('Respects isProviderKind and finish_reason=length does not wrongly promote incomplete thought', async () => {
  const { isProviderKind } = await import('../server/providers.js');
  const { streamNineRouter } = await import('../server/adapters/nineRouter.js');

  assert.equal(isProviderKind('9router'), true);

  await withMockUpstream(
    (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '<think>Still thinking...\n\n\nCut off mid way' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'length' }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    },
    async (baseUrl) => {
      const events: StreamEvent[] = [];
      await streamNineRouter(makeStreamParams(baseUrl), (ev) => events.push(ev));

      const answerText = events
        .filter((e): e is Extract<StreamEvent, { type: 'text' }> => e.type === 'text')
        .map((e) => e.delta)
        .join('');
      assert.equal(answerText, '');
    },
  );
});
