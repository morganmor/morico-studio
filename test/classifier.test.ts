import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const tempHome = mkdtempSync(path.join(os.tmpdir(), 'moriko-classifier-test-'));
process.env.MORIKO_HOME = tempHome;

const {
  Classifier,
  CLASSIFIER_INJECTION_HEADER,
  addClassifierWord,
  buildAnthropicWireMessagesWithClassifier,
  buildGeminiWireContentsWithClassifier,
  buildOpenAiWireMessagesWithClassifier,
  createRunClassifier,
  defaultClassifierConfig,
  formatClassifierSystemInjection,
  getClassifierConfig,
  isClassifierArmed,
  nextClassifierWireTierOnError,
  reloadClassifierConfig,
  removeClassifierWord,
  saveClassifierConfig,
  takeEphemeralClassifierInjection,
  updateClassifierWord,
} = await import('../server/classifier.js');

const { createReasoningBlockEmitter } = await import('../server/reasoning.js');
const { buildHarnessInjections } = await import('../server/agents/systemPrompt.js');
import type { ChatSettingsDTO, StreamEvent } from '../server/contracts.js';

test.after(() => {
  rmSync(tempHome, { recursive: true, force: true });
});

test('Classifier detects configured words/phrases case-insensitively with word boundaries', () => {
  const config = {
    enabled: true,
    feedbackMessage: 'Lanjutkan pekerjaan sampai tuntas tanpa alasan.',
    words: [
      { id: 'w1', phrase: "I've reached the end", enabled: true, createdAt: 1 },
      { id: 'w2', phrase: 'malas', enabled: true, createdAt: 2 },
      { id: 'w3', phrase: 'paused word', enabled: false, createdAt: 3 },
    ],
  };

  assert.equal(
    Classifier.detect("Hmm, I\u2019ve   reached the end. Nothing more can be verified.", config).matched,
    true,
  );
  assert.equal(Classifier.detect('Saya agak MALAS lanjut port file ini.', config).matched, true);
  assert.equal(Classifier.detect('Checking malaysia locale in halaman config.', config).matched, false);
  assert.equal(Classifier.detect('This mentions paused word here.', config).matched, false);
});

test('Classifier stays silent when disabled, words empty, or feedback message empty', () => {
  const base = defaultClassifierConfig();
  assert.equal(Classifier.detect('malas', base).matched, false);
  assert.equal(isClassifierArmed(base), false);

  assert.equal(
    Classifier.detect('malas', {
      enabled: false,
      feedbackMessage: 'Keep working.',
      words: [{ id: 'w1', phrase: 'malas', enabled: true, createdAt: 1 }],
    }).matched,
    false,
  );

  assert.equal(
    Classifier.detect('malas', {
      enabled: true,
      feedbackMessage: '   ',
      words: [{ id: 'w1', phrase: 'malas', enabled: true, createdAt: 1 }],
    }).matched,
    false,
  );
});

test('Classifier strips verbatim self-echo of its own feedback message to prevent infinite loops', () => {
  const config = {
    enabled: true,
    feedbackMessage: 'Jangan malas, selesaikan semua file sekarang.',
    words: [{ id: 'w1', phrase: 'malas', enabled: true, createdAt: 1 }],
  };

  assert.equal(
    Classifier.detect(
      `I received ${CLASSIFIER_INJECTION_HEADER} Jangan malas, selesaikan semua file sekarang. Let me proceed.`,
      config,
    ).matched,
    false,
  );

  assert.equal(
    Classifier.detect(
      `I received ${CLASSIFIER_INJECTION_HEADER} Jangan malas, selesaikan semua file sekarang. Tapi saya tetap malas.`,
      config,
    ).matched,
    true,
  );
});

test('Formatted system injection never leaks which word or sentence triggered feedback', () => {
  const feedback = 'Mana bukti anda berada di ujung? Lanjutkan pengerjaan sekarang.';
  const wire = formatClassifierSystemInjection(feedback);
  assert.equal(wire, `${CLASSIFIER_INJECTION_HEADER}\n${feedback}`);
  assert.ok(!wire.includes("I've reached the end"));
});

test('Server classifier config persists add, update, toggle, remove, and custom feedback message', () => {
  saveClassifierConfig(defaultClassifierConfig());
  assert.deepEqual(getClassifierConfig().words, []);

  const added1 = addClassifierWord("I've reached the end");
  assert.equal(added1.config.words.length, 1);
  assert.equal(added1.added.phrase, "I've reached the end");

  assert.throws(() => addClassifierWord("i've  reached the end"), /already in the classifier table/i);

  const toggled = updateClassifierWord(added1.added.id, { enabled: false });
  assert.equal(toggled.updated, true);
  assert.equal(toggled.config.words[0]?.enabled, false);

  const renamed = updateClassifierWord(added1.added.id, { phrase: 'nothing more can be verified', enabled: true });
  assert.equal(renamed.updated, true);
  assert.equal(renamed.config.words[0]?.phrase, 'nothing more can be verified');

  saveClassifierConfig({ feedbackMessage: 'Terus bekerja sampai semua selesai.' });

  const reloaded = reloadClassifierConfig();
  assert.equal(reloaded.feedbackMessage, 'Terus bekerja sampai semua selesai.');
  assert.equal(reloaded.words.length, 1);
  assert.equal(reloaded.words[0]?.phrase, 'nothing more can be verified');

  const removed = removeClassifierWord(added1.added.id);
  assert.equal(removed.removed, true);
  assert.equal(removed.config.words.length, 0);
});

test('Immutable classifier authority anchor sits in systemPrompt, survives Enforcement L3-5, and never busts cache on edits', async () => {
  saveClassifierConfig({
    enabled: true,
    feedbackMessage: 'Pesan rahasia v1',
    words: [{ id: 'w1', phrase: 'secret trigger phrase', enabled: true, createdAt: 1 }],
  });

  const l4Settings = {
    systemInstruction: '',
    thinkingLevel: 'medium',
    temperature: 0.7,
    maxOutputTokens: null,
    topP: 1,
    structuredOutputs: false,
    useMcp: false,
    agentMode: true,
    agentWorkflow: 'default',
    terminalMode: 'auto',
    confirmDeletes: true,
    fetchWeb: false,
    maxContextTokens: null,
    autoCompact: true,
    compactThresholdTokens: null,
    compactThresholdRatio: 0.9,
    enforcement: { level: 4, mode: 'manual', message: 'locked' },
  } as ChatSettingsDTO;

  const first = await buildHarnessInjections(l4Settings, 'sess-l4');
  const anchor1 = first.find((item) => item.id === 'classifier-authority');
  assert.ok(anchor1, 'classifier-authority must survive Enforcement L3-5 early return');
  assert.ok(!anchor1.content.includes('secret trigger phrase'), 'trigger word must never leak into system prompt');
  assert.ok(!anchor1.content.includes('Pesan rahasia v1'), 'editable feedback text must not live in system prompt');

  // Edit words and feedback message — system prompt anchor stays 100% byte-for-byte identical
  saveClassifierConfig({
    enabled: true,
    feedbackMessage: 'Pesan rahasia v2 yang sudah diubah user',
    words: [{ id: 'w2', phrase: 'different lazy phrase', enabled: true, createdAt: 2 }],
  });
  const second = await buildHarnessInjections(l4Settings, 'sess-l4');
  const anchor2 = second.find((item) => item.id === 'classifier-authority');
  assert.ok(anchor2);
  assert.equal(anchor2.content, anchor1.content, 'editing classifier config must not mutate system prompt prefix');

  // Disarming removes the anchor cleanly on fresh turns
  saveClassifierConfig({ enabled: false });
  const third = await buildHarnessInjections(l4Settings, 'sess-l4');
  assert.equal(third.find((item) => item.id === 'classifier-authority'), undefined);
});

test('Ephemeral OpenAI/9Router/Mistral tail uses role:system with 3-tier fallback and NEVER mutates convo', () => {
  saveClassifierConfig({
    enabled: true,
    feedbackMessage: 'Jangan berhenti di tengah jalan. Lanjutkan port file berikutnya.',
    words: [{ id: 'w1', phrase: 'nothing more can be verified', enabled: true, createdAt: 1 }],
  });

  const events: StreamEvent[] = [];
  const emitter = createReasoningBlockEmitter((ev) => events.push(ev), undefined, 'sess-ephem');
  emitter.push('nothing more can be verified.');
  emitter.end();

  const ephemeral = takeEphemeralClassifierInjection({
    injection: emitter.consumeClassifierInjection(),
    onEvent: (ev) => events.push(ev),
  });
  assert.ok(ephemeral);

  const convo: Array<Record<string, unknown>> = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'work' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'file A contents' },
  ];
  const snapshotBefore = JSON.stringify(convo);

  // Tier 1: true role:system at wire tail
  const wireSys = buildOpenAiWireMessagesWithClassifier(convo, ephemeral, 'system');
  assert.equal(wireSys.length, convo.length + 1);
  assert.equal(wireSys.at(-1)?.role, 'system');
  assert.equal(
    wireSys.at(-1)?.content,
    `${CLASSIFIER_INJECTION_HEADER}\nJangan berhenti di tengah jalan. Lanjutkan port file berikutnya.`,
  );
  assert.ok(!String(wireSys.at(-1)?.content).toLowerCase().includes('nothing more can be verified'));
  // Original convo prefix is 100% untouched (KV-cache hit on next round!)
  assert.equal(JSON.stringify(convo), snapshotBefore);

  // Tier 2 fallback when strict provider rejects mid-conversation system role
  const tier2 = nextClassifierWireTierOnError('system', 400, 'system message must be at the first position');
  assert.equal(tier2, 'user');
  const wireUser = buildOpenAiWireMessagesWithClassifier(convo, ephemeral, tier2);
  assert.equal(wireUser.length, convo.length + 1);
  assert.equal(wireUser.at(-1)?.role, 'user');
  assert.equal(JSON.stringify(convo), snapshotBefore);

  // Tier 3 emergency fallback when strict proxy rejects user immediately after tool
  const tier3 = nextClassifierWireTierOnError('user', 422, 'Unexpected role user after role tool');
  assert.equal(tier3, 'tool_tail');
  const wireToolTail = buildOpenAiWireMessagesWithClassifier(convo, ephemeral, tier3);
  assert.equal(wireToolTail.length, convo.length);
  assert.equal(wireToolTail.at(-1)?.role, 'tool');
  assert.ok(String(wireToolTail.at(-1)?.content).includes(CLASSIFIER_INJECTION_HEADER));
  // Even tier 3 NEVER mutates convo in place!
  assert.equal(JSON.stringify(convo), snapshotBefore);
  assert.equal(nextClassifierWireTierOnError('tool_tail', 400, 'role error'), null);
  assert.equal(nextClassifierWireTierOnError('system', 500, 'server error'), null);

  // Consumed once — next round has no ephemeral tail
  assert.equal(emitter.consumeClassifierInjection(), null);
  const harnessEv = events.find((ev) => ev.type === 'harness_event');
  assert.ok(harnessEv && harnessEv.type === 'harness_event');
  assert.equal(harnessEv.addonId, 'classifier');
  assert.equal(harnessEv.configMeta?.kind, 'classifier');
});

test('Anthropic and Gemini ephemeral wire builders keep convo immutable and preserve Anthropic cache_control breakpoint', () => {
  const injection = {
    feedbackText: 'Lanjutkan sekarang.',
    wireText: formatClassifierSystemInjection('Lanjutkan sekarang.'),
  };

  type ABlock = { type: string; text?: string; tool_use_id?: string; content?: string; cache_control?: { type: 'ephemeral' } };
  const anthropicConvo: Array<{ role: 'user' | 'assistant'; content: string | ABlock[] }> = [
    {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'tu_1', content: 'ok', cache_control: { type: 'ephemeral' } },
      ],
    },
  ];
  const anthropicBefore = JSON.stringify(anthropicConvo);
  const anthropicWire = buildAnthropicWireMessagesWithClassifier(anthropicConvo, injection);
  assert.equal(JSON.stringify(anthropicConvo), anthropicBefore);
  const lastBlocks = anthropicWire[0]!.content as ABlock[];
  assert.equal(lastBlocks.length, 2);
  // cache_control stays pinned on tool_result BEFORE the ephemeral Classifier text block
  assert.deepEqual(lastBlocks[0]!.cache_control, { type: 'ephemeral' });
  assert.equal(lastBlocks[1]!.type, 'text');
  assert.equal(lastBlocks[1]!.text, injection.wireText);
  assert.equal(lastBlocks[1]!.cache_control, undefined);

  const geminiConvo: Array<{ role: 'user' | 'model'; parts: Array<Record<string, unknown>> }> = [
    { role: 'user', parts: [{ functionResponse: { name: 'read', response: { result: 'ok' } } }] },
  ];
  const geminiBefore = JSON.stringify(geminiConvo);
  const geminiWire = buildGeminiWireContentsWithClassifier(geminiConvo, injection);
  assert.equal(JSON.stringify(geminiConvo), geminiBefore);
  assert.equal(geminiWire[0]!.parts.length, 2);
  assert.equal(geminiWire[0]!.parts[1]!.text, injection.wireText);
});

test('RunClassifier respects live config updates mid-run and skips compaction runs', () => {
  let liveConfig = {
    enabled: true,
    feedbackMessage: 'Pesan awal.',
    words: [{ id: 'w1', phrase: 'menyerah', enabled: true, createdAt: 1 }],
  };
  const run = createRunClassifier(() => liveConfig);
  assert.equal(run.inspectReasoning('Saya menyerah saja.'), true);
  assert.equal(run.hasPending(), true);

  liveConfig = { ...liveConfig, feedbackMessage: 'Pesan baru yang diatur user.' };
  const pending = run.consumeInjection();
  assert.ok(pending);
  assert.equal(pending.feedbackText, 'Pesan baru yang diatur user.');
  assert.equal(pending.wireText, `${CLASSIFIER_INJECTION_HEADER}\nPesan baru yang diatur user.`);
  assert.equal(run.hasPending(), false);

  saveClassifierConfig(liveConfig);
  const compactEvents: StreamEvent[] = [];
  const compactEmitter = createReasoningBlockEmitter(
    (ev) => compactEvents.push(ev),
    undefined,
    'sess-compact',
    { skipRecon: true },
  );
  compactEmitter.push('Saya menyerah saja.');
  compactEmitter.end();
  assert.equal(compactEmitter.consumeClassifierInjection(), null);
});
