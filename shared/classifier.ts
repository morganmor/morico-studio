export interface ClassifierWordEntry {
  id: string;
  phrase: string;
  enabled: boolean;
  createdAt: number;
}

export interface ClassifierConfig {
  enabled: boolean;
  words: ClassifierWordEntry[];
  feedbackMessage: string;
}

export interface ClassifierDetectionResult {
  matched: boolean;
}

export const CLASSIFIER_INJECTION_HEADER = '[HARNESS SYSTEM INJECTION — CLASSIFIER]';
export const CLASSIFIER_MAX_WORDS = 500;
export const CLASSIFIER_MAX_PHRASE_CHARS = 400;
export const CLASSIFIER_MAX_FEEDBACK_CHARS = 8000;

export function defaultClassifierConfig(): ClassifierConfig {
  return {
    enabled: true,
    words: [],
    feedbackMessage: '',
  };
}

export function normalizeClassifierText(raw: string): string {
  return raw
    .replace(/[\u2018\u2019\u201a\u201b]/g, "'")
    .replace(/[\u201c\u201d\u201e\u201f]/g, '"')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export function normalizeClassifierPhrase(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim().slice(0, CLASSIFIER_MAX_PHRASE_CHARS);
}

export function sanitizeClassifierConfig(input: unknown): ClassifierConfig {
  if (!input || typeof input !== 'object') {
    return defaultClassifierConfig();
  }
  const raw = input as Partial<ClassifierConfig>;
  const enabled = typeof raw.enabled === 'boolean' ? raw.enabled : true;
  const feedbackMessage =
    typeof raw.feedbackMessage === 'string'
      ? raw.feedbackMessage.slice(0, CLASSIFIER_MAX_FEEDBACK_CHARS)
      : '';

  const words: ClassifierWordEntry[] = [];
  const seenNormalized = new Set<string>();
  const seenIds = new Set<string>();

  if (Array.isArray(raw.words)) {
    for (const item of raw.words) {
      if (words.length >= CLASSIFIER_MAX_WORDS) break;
      if (!item || typeof item !== 'object') continue;
      const entry = item as Partial<ClassifierWordEntry>;
      const phrase = typeof entry.phrase === 'string' ? normalizeClassifierPhrase(entry.phrase) : '';
      if (!phrase) continue;
      const norm = normalizeClassifierText(phrase);
      if (!norm || seenNormalized.has(norm)) continue;
      seenNormalized.add(norm);

      let id = typeof entry.id === 'string' && entry.id.trim() ? entry.id.trim() : `cw_${words.length + 1}`;
      if (seenIds.has(id)) {
        id = `${id}_${words.length + 1}`;
      }
      seenIds.add(id);

      words.push({
        id,
        phrase,
        enabled: typeof entry.enabled === 'boolean' ? entry.enabled : true,
        createdAt:
          typeof entry.createdAt === 'number' && Number.isFinite(entry.createdAt)
            ? entry.createdAt
            : Date.now(),
      });
    }
  }

  return { enabled, words, feedbackMessage };
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function compilePhraseMatcher(normalizedPhrase: string): RegExp {
  const escaped = escapeRegExp(normalizedPhrase);
  const startsWord = /^[\p{L}\p{N}_]/u.test(normalizedPhrase);
  const endsWord = /[\p{L}\p{N}_]$/u.test(normalizedPhrase);
  const prefix = startsWord ? '(?<![\\p{L}\\p{N}_])' : '';
  const suffix = endsWord ? '(?![\\p{L}\\p{N}_])' : '';
  return new RegExp(`${prefix}${escaped}${suffix}`, 'u');
}

function stripSelfInjectionEcho(normalizedReasoning: string, normalizedFeedback: string): string {
  let cleaned = normalizedReasoning
    .replace(/\[harness system injection\s*[\u2014—-]\s*classifier\]/g, ' ')
    .replace(/\[system injection\]/g, ' ');
  if (normalizedFeedback.length >= 6) {
    cleaned = cleaned.split(normalizedFeedback).join(' ');
  }
  return cleaned.replace(/\s+/g, ' ').trim();
}

/**
 * Formats the system injection delivered to the model.
 * Intentionally accepts ONLY the user-configured feedback message — never the
 * triggering word or reasoning snippet — so the classifier cannot leak what triggered it.
 */
export function formatClassifierSystemInjection(feedbackMessage: string): string {
  const body = feedbackMessage.trim();
  if (!body) return '';
  return `${CLASSIFIER_INJECTION_HEADER}\n${body}`;
}

export class Classifier {
  static detect(reasoningText: string, config: ClassifierConfig): ClassifierDetectionResult {
    if (!config.enabled) return { matched: false };
    const feedback = config.feedbackMessage.trim();
    if (!feedback) return { matched: false };
    if (!reasoningText || !reasoningText.trim()) return { matched: false };

    const activePhrases = config.words
      .filter((entry) => entry.enabled)
      .map((entry) => normalizeClassifierText(entry.phrase))
      .filter((phrase) => phrase.length > 0);

    if (activePhrases.length === 0) return { matched: false };

    const normalizedReasoning = normalizeClassifierText(reasoningText);
    if (!normalizedReasoning) return { matched: false };

    const normalizedFeedback = normalizeClassifierText(feedback);
    const scrubbed = stripSelfInjectionEcho(normalizedReasoning, normalizedFeedback);
    if (!scrubbed) return { matched: false };

    for (const phrase of activePhrases) {
      const matcher = compilePhraseMatcher(phrase);
      if (matcher.test(scrubbed)) {
        return { matched: true };
      }
    }

    return { matched: false };
  }
}
