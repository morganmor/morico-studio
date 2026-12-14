import crypto from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { atomicWriteJson } from './atomicWrite.js';
import { classifierFile } from './paths.js';
import type { StreamHandler } from './sse.js';
import {
  Classifier,
  CLASSIFIER_MAX_FEEDBACK_CHARS,
  CLASSIFIER_MAX_WORDS,
  defaultClassifierConfig,
  formatClassifierSystemInjection,
  normalizeClassifierPhrase,
  normalizeClassifierText,
  sanitizeClassifierConfig,
  type ClassifierConfig,
  type ClassifierWordEntry,
} from '../shared/classifier.js';

export {
  Classifier,
  CLASSIFIER_INJECTION_HEADER,
  defaultClassifierConfig,
  formatClassifierSystemInjection,
  normalizeClassifierPhrase,
  normalizeClassifierText,
  sanitizeClassifierConfig,
  type ClassifierConfig,
  type ClassifierDetectionResult,
  type ClassifierWordEntry,
} from '../shared/classifier.js';

export interface ClassifierPendingInjection {
  wireText: string;
  feedbackText: string;
}

export type ClassifierWireTier = 'system' | 'user' | 'tool_tail';

export interface RunClassifier {
  inspectReasoning(text: string): boolean;
  hasPending(): boolean;
  consumeInjection(): ClassifierPendingInjection | null;
  reset(): void;
}

let cachedConfig: ClassifierConfig | null = null;
let injectionSeq = 0;

function cloneConfig(config: ClassifierConfig): ClassifierConfig {
  return {
    enabled: config.enabled,
    feedbackMessage: config.feedbackMessage,
    words: config.words.map((entry) => ({ ...entry })),
  };
}

function loadFromDisk(): ClassifierConfig {
  if (!existsSync(classifierFile)) {
    return defaultClassifierConfig();
  }
  try {
    const raw = readFileSync(classifierFile, 'utf8');
    return sanitizeClassifierConfig(JSON.parse(raw));
  } catch {
    return defaultClassifierConfig();
  }
}

function persistToDisk(config: ClassifierConfig): void {
  mkdirSync(path.dirname(classifierFile), { recursive: true });
  atomicWriteJson(classifierFile, config);
}

export function reloadClassifierConfig(): ClassifierConfig {
  cachedConfig = loadFromDisk();
  return cloneConfig(cachedConfig);
}

export function getClassifierConfig(): ClassifierConfig {
  if (!cachedConfig) {
    cachedConfig = loadFromDisk();
  }
  return cloneConfig(cachedConfig);
}

export function saveClassifierConfig(
  patch: Partial<Pick<ClassifierConfig, 'enabled' | 'words' | 'feedbackMessage'>>,
): ClassifierConfig {
  const current = getClassifierConfig();
  const merged = sanitizeClassifierConfig({
    enabled: typeof patch.enabled === 'boolean' ? patch.enabled : current.enabled,
    words: patch.words !== undefined ? patch.words : current.words,
    feedbackMessage:
      typeof patch.feedbackMessage === 'string'
        ? patch.feedbackMessage.slice(0, CLASSIFIER_MAX_FEEDBACK_CHARS)
        : current.feedbackMessage,
  });
  cachedConfig = merged;
  persistToDisk(merged);
  return cloneConfig(merged);
}

export function addClassifierWord(rawPhrase: string): {
  config: ClassifierConfig;
  added: ClassifierWordEntry;
} {
  const phrase = normalizeClassifierPhrase(rawPhrase);
  if (!phrase) {
    throw new Error('Word or phrase cannot be empty.');
  }
  const current = getClassifierConfig();
  if (current.words.length >= CLASSIFIER_MAX_WORDS) {
    throw new Error(`Maximum of ${CLASSIFIER_MAX_WORDS} words reached.`);
  }
  const normalized = normalizeClassifierText(phrase);
  if (current.words.some((entry) => normalizeClassifierText(entry.phrase) === normalized)) {
    throw new Error('This word or phrase is already in the classifier table.');
  }
  const added: ClassifierWordEntry = {
    id: `cw_${crypto.randomBytes(5).toString('hex')}`,
    phrase,
    enabled: true,
    createdAt: Date.now(),
  };
  const next = saveClassifierConfig({ words: [...current.words, added] });
  return { config: next, added };
}

export function updateClassifierWord(
  id: string,
  patch: { phrase?: string; enabled?: boolean },
): { config: ClassifierConfig; updated: boolean } {
  const current = getClassifierConfig();
  const idx = current.words.findIndex((entry) => entry.id === id);
  if (idx < 0) return { config: current, updated: false };

  const target = current.words[idx]!;
  let nextPhrase = target.phrase;
  if (patch.phrase !== undefined) {
    const cleaned = normalizeClassifierPhrase(patch.phrase);
    if (!cleaned) {
      throw new Error('Word or phrase cannot be empty.');
    }
    const normalized = normalizeClassifierText(cleaned);
    const duplicate = current.words.some(
      (entry, entryIdx) => entryIdx !== idx && normalizeClassifierText(entry.phrase) === normalized,
    );
    if (duplicate) {
      throw new Error('This word or phrase is already in the classifier table.');
    }
    nextPhrase = cleaned;
  }

  const nextEnabled = typeof patch.enabled === 'boolean' ? patch.enabled : target.enabled;
  const nextWords = current.words.map((entry, entryIdx) =>
    entryIdx === idx ? { ...entry, phrase: nextPhrase, enabled: nextEnabled } : entry,
  );
  return { config: saveClassifierConfig({ words: nextWords }), updated: true };
}

export function removeClassifierWord(id: string): {
  config: ClassifierConfig;
  removed: boolean;
} {
  const current = getClassifierConfig();
  const nextWords = current.words.filter((entry) => entry.id !== id);
  if (nextWords.length === current.words.length) {
    return { config: current, removed: false };
  }
  return { config: saveClassifierConfig({ words: nextWords }), removed: true };
}

export function createRunClassifier(
  configProvider: () => ClassifierConfig = getClassifierConfig,
): RunClassifier {
  let pending = false;

  return {
    inspectReasoning(text: string): boolean {
      const config = configProvider();
      const result = Classifier.detect(text, config);
      if (result.matched) {
        pending = true;
        return true;
      }
      return false;
    },
    hasPending(): boolean {
      return pending;
    },
    consumeInjection(): ClassifierPendingInjection | null {
      if (!pending) return null;
      pending = false;
      const config = configProvider();
      if (!config.enabled) return null;
      const feedbackText = config.feedbackMessage.trim();
      if (!feedbackText) return null;
      const wireText = formatClassifierSystemInjection(feedbackText);
      if (!wireText) return null;
      return { wireText, feedbackText };
    },
    reset(): void {
      pending = false;
    },
  };
}

export function isClassifierArmed(config: ClassifierConfig = getClassifierConfig()): boolean {
  if (!config.enabled) return false;
  if (!config.feedbackMessage.trim()) return false;
  return config.words.some((entry) => entry.enabled && entry.phrase.trim().length > 0);
}

/**
 * Consumes a pending classifier detection for the upcoming round and emits UI
 * visibility events without mutating conversation history (`convo`).
 */
export function takeEphemeralClassifierInjection(params: {
  injection: ClassifierPendingInjection | null;
  isCompaction?: boolean;
  onEvent: StreamHandler;
}): ClassifierPendingInjection | null {
  if (params.isCompaction === true) return null;
  if (!params.injection) return null;

  const { wireText, feedbackText } = params.injection;
  injectionSeq += 1;
  const now = Date.now();
  const eventId = `classifier-inj-${now.toString(36)}-${injectionSeq}`;

  params.onEvent({
    type: 'harness_event',
    id: eventId,
    addonId: 'classifier',
    level: 'warn',
    text: feedbackText,
    at: now,
    configMeta: {
      kind: 'classifier',
      title: 'Classifier · System Injection',
      summary: feedbackText,
    },
  });

  params.onEvent({
    type: 'harness_injection',
    id: eventId,
    title: 'System injection · Classifier',
    content: wireText,
  });

  return params.injection;
}

/**
 * Builds an ephemeral wire `messages` array for OpenAI-compatible / 9Router / Mistral
 * endpoints WITHOUT mutating `convo`, keeping the entire prefix KV-cache intact.
 *
 * Tier precedence:
 * 1. `'system'`    — separate trailing `{ role: 'system' }` message (System Prompt authority).
 * 2. `'user'`      — separate trailing `{ role: 'user' }` message (Probation/Enforcement live parity).
 * 3. `'tool_tail'` — emergency shallow-copy append on trailing `{ role: 'tool' }` for ultra-strict proxies.
 */
export function buildOpenAiWireMessagesWithClassifier(
  convo: ReadonlyArray<Record<string, unknown>>,
  injection: ClassifierPendingInjection | null,
  tier: ClassifierWireTier = 'system',
): Array<Record<string, unknown>> {
  if (!injection) return convo as Array<Record<string, unknown>>;
  if (tier === 'system') {
    return [...convo, { role: 'system', content: injection.wireText }];
  }
  if (tier === 'user') {
    return [...convo, { role: 'user', content: injection.wireText }];
  }
  // Emergency fallback: shallow-copy trailing tool message without mutating convo.
  if (convo.length > 0) {
    const last = convo[convo.length - 1]!;
    if (last.role === 'tool') {
      const baseContent = last.content;
      const nextContent =
        typeof baseContent === 'string'
          ? baseContent
            ? `${baseContent}\n\n${injection.wireText}`
            : injection.wireText
          : Array.isArray(baseContent)
            ? [...baseContent, { type: 'text', text: `\n\n${injection.wireText}` }]
            : injection.wireText;
      return [...convo.slice(0, -1), { ...last, content: nextContent }];
    }
  }
  return [...convo, { role: 'user', content: injection.wireText }];
}

const ROLE_ORDER_REJECTION_RE =
  /\b(?:system|role|roles|message|messages|order|sequence|position|first|alternate|alternating|unexpected|tool|invalid_request|must be)\b/i;

export function nextClassifierWireTierOnError(
  current: ClassifierWireTier,
  status: number,
  detail: string,
): ClassifierWireTier | null {
  if (status !== 400 && status !== 422) return null;
  if (!ROLE_ORDER_REJECTION_RE.test(detail)) return null;
  if (current === 'system') return 'user';
  if (current === 'user') return 'tool_tail';
  return null;
}

/**
 * Builds an ephemeral wire `messages` array for Anthropic WITHOUT mutating `convo`.
 * Because `markMessageCache(convo)` already pinned `cache_control: { type: 'ephemeral' }`
 * on the trailing `tool_result` block inside `convo`, appending this text block AFTER it
 * preserves 100% KV-cache hits across the entire conversation prefix.
 */
export function buildAnthropicWireMessagesWithClassifier<
  TBlock extends { type: string; text?: string },
  TMessage extends { role: 'user' | 'assistant'; content: string | TBlock[] },
>(
  convo: ReadonlyArray<TMessage>,
  injection: ClassifierPendingInjection | null,
): TMessage[] {
  if (!injection) return convo as TMessage[];
  const textBlock = { type: 'text', text: injection.wireText } as TBlock;
  if (convo.length > 0) {
    const last = convo[convo.length - 1]!;
    if (last.role === 'user') {
      const nextContent: TBlock[] =
        typeof last.content === 'string'
          ? [
              ...(last.content ? ([{ type: 'text', text: last.content }] as TBlock[]) : []),
              textBlock,
            ]
          : [...last.content, textBlock];
      return [...convo.slice(0, -1), { ...last, content: nextContent }];
    }
  }
  return [...convo, { role: 'user', content: [textBlock] } as TMessage];
}

/**
 * Builds an ephemeral wire `contents` array for Gemini WITHOUT mutating `convo`,
 * preserving Gemini's implicit prefix cache across the full conversation history.
 */
export function buildGeminiWireContentsWithClassifier<
  TPart extends Record<string, unknown>,
  TContent extends { role: 'user' | 'model'; parts: TPart[] },
>(
  convo: ReadonlyArray<TContent>,
  injection: ClassifierPendingInjection | null,
): TContent[] {
  if (!injection) return convo as TContent[];
  const textPart = { text: injection.wireText } as unknown as TPart;
  if (convo.length > 0) {
    const last = convo[convo.length - 1]!;
    if (last.role === 'user') {
      return [...convo.slice(0, -1), { ...last, parts: [...last.parts, textPart] }];
    }
  }
  return [...convo, { role: 'user', parts: [textPart] } as TContent];
}
