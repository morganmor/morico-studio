import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, get, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { isConnectionLoss } from '../src/lib/connectionLoss.js';

/**
 * Regression: a live stream cut in the middle of a tool call (the Vite proxy
 * reports `read ECONNRESET` / `write ECONNABORTED`) must never crash the Moriko
 * server and must still replay every `tool_call` / `tool_result` of the run
 * when the client reconnects through `/api/chat/resume/:id`.
 */

// `server/paths.ts` freezes MORIKO_HOME at import time; point it at a temp dir
// before loading the registry so the run journal never touches the real app.
const HOME = mkdtempSync(path.join(tmpdir(), 'moriko-live-'));
process.env.MORIKO_HOME = HOME;

type Registry = typeof import('../server/streamRegistry.js');
let registryPromise: Promise<Registry> | null = null;
function registry(): Promise<Registry> {
  registryPromise ??= import('../server/streamRegistry.js');
  return registryPromise;
}

function sse(event: unknown): string {
  return `data: ${JSON.stringify(event)}\n\n`;
}

function parseSse(raw: string): Array<Record<string, unknown>> {
  const events: Array<Record<string, unknown>> = [];
  for (const frame of raw.split('\n\n')) {
    for (const line of frame.split('\n')) {
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload) continue;
      try {
        events.push(JSON.parse(payload) as Record<string, unknown>);
      } catch {
        // ping/partial frame
      }
    }
  }
  return events;
}

/**
 * The client's tool-segment rules (useChatController): tool_calls are keyed by
 * toolCallId, tool_results pair with the first un-answered segment with the
 * same id. Replay must leave exactly one segment per call.
 */
function applyToolEvents(events: Array<Record<string, unknown>>) {
  const segments: Array<{
    type: 'tool';
    toolCallId?: unknown;
    toolName?: unknown;
    args?: unknown;
    summary?: unknown;
  }> = [];
  for (const event of events) {
    if (event.type === 'tool_call') {
      const index = segments.findIndex((segment) => segment.toolCallId === event.toolCallId);
      if (index >= 0) {
        segments[index] = { ...segments[index], args: event.args };
      } else {
        segments.push({
          type: 'tool',
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          args: event.args,
        });
      }
    } else if (event.type === 'tool_result') {
      const segment = segments.find(
        (entry) => entry.toolCallId === event.toolCallId && entry.summary === undefined,
      );
      if (segment) segment.summary = event.summary;
    }
  }
  return segments;
}

async function listen(handler: (req: import('node:http').IncomingMessage, res: ServerResponse) => void) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  return { server, port, base: `http://127.0.0.1:${port}` };
}

function collect(url: string): Promise<{ status: number; body: string; request: import('node:http').ClientRequest }> {
  return new Promise((resolve, reject) => {
    const request = get(url, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => {
        body += chunk;
      });
      response.on('end', () => resolve({ status: response.statusCode ?? 0, body, request }));
      response.on('error', reject);
    });
    request.on('error', reject);
  });
}

function nextEvent(getBody: () => string, type: string, timeoutMs = 5_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const tick = (): void => {
      if (parseSse(getBody()).some((event) => event.type === type)) {
        resolve();
        return;
      }
      if (Date.now() > deadline) {
        reject(new Error(`timed out waiting for a "${type}" frame`));
        return;
      }
      setTimeout(tick, 25);
    };
    tick();
  });
}

test('ECONNRESET mid tool_call neither kills the stream nor loses any tool event', async () => {
  const registryModule = await registry();
  const streamId = 'reconnect-run';

  let body = '';
  const { server, base } = await listen((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/live') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.flushHeaders?.();
      registryModule.attachStream(streamId, res);
      return;
    }
    if (url.pathname === `/resume/${streamId}`) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.flushHeaders?.();
      registryModule.guardSseResponse(streamId, res);
      registryModule.resumeStream(streamId, res);
      return;
    }
    res.writeHead(404).end();
  });

  try {
    registryModule.createStream(streamId, { abortUpstream: () => undefined, onEnded: () => undefined });

    // First client: receives the beginning of the turn, then the socket dies
    // (what the Vite proxy reports as `read ECONNRESET`).
    const live = await new Promise<{ response: import('node:http').IncomingMessage }>((resolve) => {
      const request = get(`${base}/live`, (response) => resolve({ response }));
      request.on('error', () => undefined);
    });
    live.response.setEncoding('utf8');
    live.response.on('data', (chunk: string) => {
      body += chunk;
    });
    live.response.on('error', () => undefined);

    registryModule.publishFrame(streamId, sse({ type: 'meta' }));
    registryModule.publishFrame(streamId, sse({ type: 'stream_id', id: streamId, turnId: 'turn-1' }));
    await nextEvent(() => body, 'stream_id');

    registryModule.publishFrame(
      streamId,
      sse({ type: 'tool_call', toolCallId: 'call_1', serverName: 'agent', toolName: 'read', args: '{"path":"a"}' }),
    );
    await nextEvent(() => body, 'tool_call');

    // Hard reset while the tool is executing.
    live.response.destroy();
    await new Promise((resolve) => setTimeout(resolve, 80));

    // The run keeps going after the client vanished: a second tool call and
    // both results. These writes hit a dead subscriber response.
    assert.doesNotThrow(() => {
      registryModule.publishFrame(
        streamId,
        sse({ type: 'tool_result', toolCallId: 'call_1', toolName: 'read', ok: true, summary: 'file body' }),
      );
      registryModule.publishFrame(
        streamId,
        sse({ type: 'tool_call', toolCallId: 'call_2', serverName: 'agent', toolName: 'run', args: '{"command":"pnpm test"}' }),
      );
      registryModule.publishFrame(
        streamId,
        sse({ type: 'tool_result', toolCallId: 'call_2', toolName: 'run', ok: true, summary: 'all green' }),
      );
      registryModule.publishFrame(streamId, sse({ type: 'done', finishReason: 'stop' }));
    });

    // The run finished while the UI was away — the journal must still replay.
    registryModule.finishStream(streamId);
    assert.equal(registryModule.probeStream(streamId), 'done');

    const resumed = await collect(`${base}/resume/${streamId}`);
    assert.equal(resumed.status, 200);

    const events = parseSse(resumed.body);
    const calls = events.filter((event) => event.type === 'tool_call');
    const results = events.filter((event) => event.type === 'tool_result');
    assert.deepEqual(
      calls.map((event) => event.toolCallId),
      ['call_1', 'call_2'],
      'every tool_call of the run must be replayed in order',
    );
    assert.deepEqual(
      results.map((event) => event.toolCallId),
      ['call_1', 'call_2'],
      'every tool_result of the run must be replayed in order',
    );
    assert.ok(
      events.findIndex((event) => event.type === 'tool_call') <
        events.findIndex((event) => event.type === 'done'),
      'replay keeps the turn order and ends with done',
    );

    // What the UI ends up rendering: one segment per call, each answered once.
    const segments = applyToolEvents(events);
    assert.equal(segments.length, 2, 'no duplicated tool segments after replay');
    assert.deepEqual(
      segments.map((segment) => [segment.toolCallId, segment.summary]),
      [
        ['call_1', 'file body'],
        ['call_2', 'all green'],
      ],
    );
  } finally {
    registryModule._resetForTests();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(HOME, { recursive: true, force: true });
  }
});

test('writing into an already-destroyed SSE response is refused instead of throwing', async () => {
  const registryModule = await registry();

  const destroyed = {
    writableEnded: false,
    destroyed: true,
    writable: true,
    socket: { destroyed: true },
    write() {
      throw new Error('write after destroy must not be reached');
    },
    on() {
      return this;
    },
  } as unknown as ServerResponse;

  assert.equal(registryModule.writeSseChunk(destroyed, ': ping\n\n'), false);
  assert.doesNotThrow(() => registryModule.writeSseChunk(destroyed, ': ping\n\n'));

  const halfClosed = {
    writableEnded: false,
    destroyed: false,
    writable: true,
    socket: { destroyed: false },
    write() {
      throw Object.assign(new Error('write ECONNABORTED'), { code: 'ECONNABORTED' });
    },
    on() {
      return this;
    },
  } as unknown as ServerResponse;

  assert.equal(registryModule.writeSseChunk(halfClosed, ': ping\n\n'), false);
});

test('the dropped-socket errors are classified as connection loss (reconnect path)', () => {
  assert.equal(isConnectionLoss('read ECONNRESET'), true);
  assert.equal(isConnectionLoss('write ECONNABORTED'), true);
  assert.equal(isConnectionLoss('Error: socket hang up'), true);
  assert.equal(isConnectionLoss('TypeError: Failed to fetch'), true);
  assert.equal(isConnectionLoss('network error'), true);
  assert.equal(isConnectionLoss('HTTP 400: invalid model'), false);
  assert.equal(isConnectionLoss('The provider returned an empty response.'), false);
});
