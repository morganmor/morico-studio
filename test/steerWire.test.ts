import assert from 'node:assert/strict';
import test from 'node:test';
import { contextPlan } from '../src/lib/compaction.ts';
import type { ChatMessage, ChatSettings, Conversation, Turn } from '../src/types.ts';

function conversation(turns: Turn[]): Conversation {
  return {
    id: 'c1',
    title: 'steer wire',
    createdAt: 0,
    updatedAt: 0,
    providerId: 'p',
    model: 'm',
    settings: {} as ChatSettings,
    turns,
  };
}

function textOf(message: ChatMessage): string {
  if (typeof message.content === 'string') return message.content;
  if (Array.isArray(message.content)) {
    return message.content
      .map((part) => (part.type === 'text' ? part.text : ''))
      .join('\n');
  }
  return '';
}

function steerMessages(messages: ChatMessage[], needle: string): ChatMessage[] {
  return messages.filter((message) => message.role === 'user' && textOf(message).includes(needle));
}

const STEER = 'TIDAK ADA TEST FILE DI REPO INI';

function steerTurn(extra: Partial<Turn> = {}): Turn {
  return {
    id: 'a1',
    role: 'assistant',
    createdAt: 1,
    content: 'Done.',
    segments: [
      { id: 't1', type: 'tool', toolCallId: 'call_1', serverName: 'Workspace', toolName: 'read', args: '{}', summary: 'file body' },
      { id: 's1', type: 'steer', text: STEER },
      { id: 't2', type: 'tool', toolCallId: 'call_2', serverName: 'Workspace', toolName: 'write', args: '{}', summary: 'ok' },
      { id: 'x1', type: 'text', text: 'Corrected as instructed.' },
    ],
    steers: [{ id: 's1', text: STEER }],
    ...extra,
  };
}

const CONTINUE: Turn = { id: 'u2', role: 'user', createdAt: 2, content: 'Continue' };

test('steer is emitted once, in place, and never re-emitted before "Continue"', () => {
  const plan = contextPlan(conversation([steerTurn(), CONTINUE]));
  const messages = plan.messages;

  const steers = steerMessages(messages, STEER);
  assert.equal(steers.length, 1, 'steer must appear exactly once');
  assert.equal(steers[0].role, 'user', 'steer stays role user');

  // Position: right after the first tool result, before the corrective round.
  const steerAt = messages.indexOf(steers[0]);
  const tool1At = messages.findIndex((message) => message.role === 'tool' && message.tool_call_id === 'call_1');
  const call2At = messages.findIndex(
    (message) => message.role === 'assistant' && (message.tool_calls ?? []).some((call) => call.id === 'call_2'),
  );
  assert.ok(tool1At >= 0 && call2At >= 0, 'both tool rounds must serialize natively');
  assert.equal(steerAt, tool1At + 1, 'steer must sit directly after the tool result it interrupted');
  assert.ok(steerAt < call2At, 'steer must precede the corrective round');

  // Tail: the last message before "Continue" is an assistant reply, not a steer copy.
  const last = messages.at(-1);
  assert.equal(last?.role, 'user');
  assert.equal(last?.content, 'Continue');
  assert.equal(messages.at(-2)?.role, 'assistant');

  const joined = messages.map(textOf).join('\n');
  assert.ok(!joined.includes('already honored'), 'stale framing must be gone');
  assert.ok(!joined.includes('highest-priority instruction'), 'stale framing must be gone');
  assert.ok(joined.includes('[User steered mid-run]'), 'neutral framing is present');
});

test('steer image parts survive the inline emit without duplication', () => {
  const parts = [
    { type: 'text' as const, text: 'look at this' },
    { type: 'image_url' as const, image_url: { url: 'data:image/png;base64,AAAA' } },
  ];
  const turn = steerTurn({
    segments: [
      { id: 't1', type: 'tool', toolCallId: 'call_1', serverName: 'Workspace', toolName: 'read', args: '{}', summary: 'file body' },
      { id: 's1', type: 'steer', text: 'look at this', parts },
      { id: 'x1', type: 'text', text: 'ok' },
    ],
    steers: [{ id: 's1', text: 'look at this', parts }],
  });
  const messages = contextPlan(conversation([turn, CONTINUE])).messages;

  const steers = steerMessages(messages, 'look at this');
  assert.equal(steers.length, 1, 'multimodal steer must appear exactly once');

  const content = steers[0].content;
  assert.ok(Array.isArray(content), 'multimodal steer must keep an array of parts');
  const images = content.filter((part) => part.type === 'image_url');
  assert.equal(images.length, 1, 'image attachment must be preserved exactly once');
  const textPart = content.find((part) => part.type === 'text');
  assert.ok(textPart && textPart.type === 'text' && textPart.text.startsWith('[User steered mid-run]'));
  assert.ok(textPart && textPart.type === 'text' && textPart.text.includes('look at this'));
});

test('legacy turn with only turn.steers still emits the steer once', () => {
  const turn = steerTurn({
    segments: [
      { id: 't1', type: 'tool', toolCallId: 'call_1', serverName: 'Workspace', toolName: 'read', args: '{}', summary: 'file body' },
      { id: 'x1', type: 'text', text: 'done' },
    ],
    steers: [{ id: 's_legacy', text: 'LEGACY STEER' }],
  });
  const messages = contextPlan(conversation([turn, CONTINUE])).messages;

  const steers = steerMessages(messages, 'LEGACY STEER');
  assert.equal(steers.length, 1, 'legacy steer must not be lost');
  assert.equal(steers[0].role, 'user');
});

test('a user turn carrying steers keeps its own message', () => {
  const legacyUser: Turn = {
    id: 'u1',
    role: 'user',
    createdAt: 1,
    content: 'original question',
    steers: [{ id: 's2', text: 'STEER ON USER TURN' }],
  };
  const messages = contextPlan(conversation([legacyUser, CONTINUE])).messages;

  const contents = messages.map(textOf);
  assert.ok(contents.includes('original question'), 'the user message must never be dropped');
  assert.equal(steerMessages(messages, 'STEER ON USER TURN').length, 1);
});
