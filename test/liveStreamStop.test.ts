import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { isConnectionLoss } from '../src/lib/connectionLoss.js';

/**
 * Regression: pressing "Stop Response" must (1) abort the run and end its live
 * stream immediately — the sidebar spinner reads `/api/chat/live`, so a still
 * "live" entry is the stuck indicator — and (2) leave the newest user turn and
 * the partial assistant turn (tool calls included) on disk, so a browser
 * refresh reloads exactly what the UI showed before the stop.
 */

// `server/paths.ts` freezes MORIKO_HOME at import time.
const HOME = mkdtempSync(path.join(tmpdir(), 'moriko-stop-'));
process.env.MORIKO_HOME = HOME;

const registry = await import('../server/streamRegistry.js');
const store = await import('../server/conversationStore.js');
const mirror = await import('../server/turnMirror.js');

type StreamEvent = Parameters<NonNullable<ReturnType<typeof mirror.startTurnMirror>>['apply']>[0];

function sse(event: unknown): string {
  return `data: ${JSON.stringify(event)}\n\n`;
}

function collector() {
  const chunks: string[] = [];
  const res = {
    writableEnded: false,
    destroyed: false,
    writable: true,
    socket: undefined,
    write(chunk: string | Buffer): boolean {
      chunks.push(String(chunk));
      return true;
    },
    end(): void {
      (res as { writableEnded: boolean }).writableEnded = true;
    },
    on(): unknown {
      return res;
    },
  };
  return { res, chunks };
}

const NOW = Date.now();

test.after(() => {
  registry._resetForTests();
  rmSync(HOME, { recursive: true, force: true });
});

test('Stop Response ends the run, kills the live indicator and keeps the partial turn', async () => {
  const conversationId = 'conv-stop-1';
  const turnId = 'turn_assistant_stop';
  const streamId = 'run-stop-1';

  store.patchConversationConfig(conversationId, {
    initialConversation: {
      id: conversationId,
      title: 'Stop test',
      createdAt: NOW,
      updatedAt: NOW,
      providerId: 'prov',
      model: 'model',
      turns: [{ id: 'turn_user_stop', role: 'user', content: 'please run the tools', createdAt: NOW }],
    },
  });

  const controller = new AbortController();
  const handle = mirror.startTurnMirror({
    conversationId,
    turnId,
    model: 'model',
    providerId: 'prov',
    // No timer flush: the only write must come from the stop hook.
    flushIntervalMs: 60_000,
  });
  assert.ok(handle);

  let stopHookRuns = 0;
  registry.createStream(
    streamId,
    {
      abortUpstream: () => controller.abort(),
      onEnded: () => undefined,
      onStop: () => {
        stopHookRuns += 1;
        handle!.stopStopped();
      },
    },
    { conversationId },
  );

  const emit = (event: StreamEvent | Record<string, unknown>): void => {
    registry.publishFrame(streamId, sse(event));
    handle!.apply(event as StreamEvent);
  };

  emit({ type: 'meta', model: 'model', providerId: 'prov' });
  emit({ type: 'text', delta: 'Working on it. ' });
  emit({
    type: 'tool_call',
    toolCallId: 'call_1',
    serverName: 'Workspace',
    toolName: 'read_file',
    args: '{"path":"a.ts"}',
  });
  emit({
    type: 'tool_call',
    toolCallId: 'call_2',
    serverName: 'Workspace',
    toolName: 'grep',
    args: '{"pattern":"x"}',
  });
  emit({ type: 'tool_result', toolCallId: 'call_1', ok: true, summary: 'read a.ts' });

  assert.equal(registry.probeStream(streamId), 'live');
  assert.equal(registry.listLiveStreams().filter((s) => s.conversationId === conversationId).length, 1);

  // The exact server path behind POST /api/chat/stream/:id/abort.
  assert.equal(registry.abortStream(streamId), true);

  assert.equal(stopHookRuns, 1, 'the stop hook must run once');
  assert.equal(controller.signal.aborted, true, 'the run AbortController must be aborted');
  assert.equal(registry.probeStream(streamId), 'done');
  assert.equal(
    registry.listLiveStreams().filter((s) => s.conversationId === conversationId).length,
    0,
    '/api/chat/live must report no active stream for the conversation',
  );

  // A late frame from the unwinding run must not reach the UI or the journal.
  registry.publishFrame(streamId, sse({ type: 'text', delta: 'after-stop' }));
  const view = collector();
  assert.equal(registry.resumeStream(streamId, view.res as unknown as ServerResponse), 'replayed-done');
  const replay = view.chunks.join('');
  assert.ok(!replay.includes('after-stop'), 'no frame may be published after the stop');
  assert.equal((replay.match(/"type":"tool_call"/g) ?? []).length, 2);
  assert.equal((replay.match(/"type":"tool_result"/g) ?? []).length, 1);

  // Disk state = what the UI showed before the stop.
  await store.flushConversationWrites();
  const record = store.getStoredConversation(conversationId);
  assert.ok(record);
  const turns = (record.turns ?? []) as Array<Record<string, unknown>>;
  const userTurn = turns.find((turn) => turn.id === 'turn_user_stop');
  assert.ok(userTurn, 'the user turn must still be stored');
  const assistant = turns.find((turn) => turn.id === turnId);
  assert.ok(assistant, 'the partial assistant turn must be stored');
  assert.equal(assistant.finishReason, 'user_stop');
  assert.equal(assistant.content, 'Working on it. ');
  const segments = (assistant.segments ?? []) as Array<Record<string, unknown>>;
  const tools = segments.filter((segment) => segment.type === 'tool');
  assert.equal(tools.length, 2);
  assert.equal(tools.find((segment) => segment.toolCallId === 'call_1')?.summary, 'read a.ts');
});

test('a stale client body can never delete the newest turn or the stopped turn', async () => {
  const conversationId = 'conv-stop-1';
  const base = {
    id: conversationId,
    title: 'Stop test',
    createdAt: NOW,
    providerId: 'prov',
    model: 'model',
  };

  // The client syncs a body that predates the run (older updatedAt/rev): the
  // stored record must keep the assistant turn.
  store.syncStoredConversations(
    [{ ...base, updatedAt: NOW - 5_000, rev: 1, turns: [{ id: 'turn_user_stop', role: 'user', content: 'please run the tools', createdAt: NOW }] }],
    [],
  );
  await store.flushConversationWrites();
  let turns = (store.getStoredConversation(conversationId)?.turns ?? []) as Array<Record<string, unknown>>;
  assert.ok(turns.some((turn) => turn.id === 'turn_assistant_stop'), 'stale body kept the assistant turn');

  // A stale body that carries a newer user turn still persists that turn.
  store.syncStoredConversations(
    [
      {
        ...base,
        updatedAt: NOW - 1_000,
        rev: 1,
        turns: [
          { id: 'turn_user_stop', role: 'user', content: 'please run the tools', createdAt: NOW },
          { id: 'turn_user_stop_2', role: 'user', content: 'follow-up', createdAt: NOW + 2_000 },
        ],
      },
    ],
    [],
  );
  await store.flushConversationWrites();
  turns = (store.getStoredConversation(conversationId)?.turns ?? []) as Array<Record<string, unknown>>;
  assert.ok(turns.some((turn) => turn.id === 'turn_user_stop_2'), 'newest user turn appended');
  assert.ok(turns.some((turn) => turn.id === 'turn_assistant_stop'), 'assistant turn preserved');
});

test('a user Stop is not a connection loss (no reconnect/resume loop)', () => {
  assert.equal(isConnectionLoss('This operation was aborted.'), false);
  assert.equal(isConnectionLoss('AbortError: The user aborted a request.'), false);
  assert.equal(isConnectionLoss('read ECONNRESET'), true);
});
