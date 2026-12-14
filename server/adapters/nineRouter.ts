import {
  applyReasoningEffort,
  concludeStreamIntercept,
  createReasoningBlockEmitter,
  createThinkingScrubState,
  flushNativeReasoning,
  flushThinkingScrub,
  modelReasons,
  replaysReasoningContent,
  scrubThinkingFragment,
  thinkingActive,
  thinkingSuppressesSampling,
  type ReasoningBlockEmitter,
  type ThinkingScrubState,
} from '../reasoning.js';
import type { ChatMessage } from '../contracts.js';
import { coerceText } from '../textUtil.js';
import { assertOk, iterateSse, type StreamHandler, type StreamParams } from '../sse.js';
import { idle, STREAM_IDLE_MS } from '../liveness.js';
import { resolveSteerPartRefs } from '../attachmentStore.js';
import { drainSteers, steerTextOf, steersToUserParts } from '../steer.js';
import { drainInjections, injectionText } from '../addons/inject.js';
import {
  createLoopGuard,
  createTurnCompletionGate,
  executeCalls,
  prepareTools,
  syncToolsBucketIfChanged,
  toolCallSignature,
  wrapUpInstruction,
  type CatalogueTool,
  type LoopStopReason,
  type PreparedTools,
} from '../mcp/loop.js';
import {
  extractPrimaryToolError,
  orderToolJsonString,
  sanitizeToolArgsForModelHistory,
} from '../../shared/toolWire.js';
import {
  createContextMeter,
  createTurnUsageAccumulator,
  type ContextMeter,
  type RoundUsageInput,
} from '../mcp/contextMeter.js';
import {
  gateToolImages,
  imageCapableFor,
  IMAGE_OMITTED_NOTE,
  separateImageParts,
  separateVideoParts,
  VIDEO_OMITTED_NOTE,
} from './visionGate.js';
import { ToolBuildTracker } from './toolCallProgress.js';
import { createAdapterOutputGate, createLiveHarnessMonitor, type AdapterOutputGate } from './muteOutput.js';
import {
  buildOpenAiWireMessagesWithClassifier,
  nextClassifierWireTierOnError,
  takeEphemeralClassifierInjection,
  type ClassifierWireTier,
} from '../classifier.js';
import { buildSystemInstruction } from './openai.js';
import { isSessionReadOnly, onSessionReadOnlyChange } from '../agents/harness-state.js';
import { LIVE_READ_ONLY_ACTIVATED_NOTICE, LIVE_READ_ONLY_RELEASED_NOTICE } from '../agents/systemPrompt.js';

interface PendingToolCall {
  id?: string;
  name: string;
  arguments: string;
}

interface ContentBlockSplit {
  reasoning: string | null;
  text: string | null;
}

interface DeltaShape {
  content?: string | Array<Record<string, unknown>> | null;
  reasoning?: unknown;
  reasoning_content?: unknown;
  reasoning_details?: unknown;
  thinking?: unknown;
  thought?: unknown;
  tool_calls?: Array<{
    index?: number;
    id?: string;
    function?: { name?: unknown; arguments?: unknown };
  }>;
}

interface ChunkUsageShape {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  reasoning_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number };
  completion_tokens_details?: { reasoning_tokens?: number };
  prompt_cache_hit_tokens?: number;
  cache_read_input_tokens?: number;
}

interface CompletionChunkShape {
  choices?: Array<{
    delta?: DeltaShape;
    message?: DeltaShape;
    finish_reason?: string | null;
  }>;
  usage?: ChunkUsageShape;
  error?: { message?: unknown } | string;
}

const THOUGHT_OPEN_ALIASES: readonly string[] = [
  '<|begin_of_thought|>',
  '<inner_monologue>',
  '<reflection>',
  '<seed:think>',
  '<|thought|>',
  '<|think|>',
  '<reason>',
];

const THOUGHT_CLOSE_ALIASES: readonly string[] = [
  '</inner_monologue>',
  '<|end_of_thought|>',
  '</reflection>',
  '</seed:think>',
  '<|/thought|>',
  '<|/think|>',
  '</reason>',
];

const ALL_ALIAS_TAGS: readonly string[] = [...THOUGHT_OPEN_ALIASES, ...THOUGHT_CLOSE_ALIASES];
const MAX_ALIAS_LEN = Math.max(...ALL_ALIAS_TAGS.map((tag) => tag.length));

const RETRYABLE_DOWNGRADE_LIMIT = 4;

function splitNineRouterContentBlocks(content: unknown): ContentBlockSplit {
  if (!Array.isArray(content)) return { reasoning: null, text: null };
  let reasoning = '';
  let text = '';
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    const record = part as Record<string, unknown>;
    const partType = typeof record.type === 'string' ? record.type.toLowerCase() : '';
    if (partType === 'thinking' || partType === 'reasoning' || partType === 'thought') {
      reasoning +=
        coerceText(record.thinking) ??
        coerceText(record.reasoning) ??
        coerceText(record.thought) ??
        coerceText(record.text) ??
        coerceText(record.content) ??
        '';
    } else {
      text += coerceText(record) ?? '';
    }
  }
  return { reasoning: reasoning || null, text: text || null };
}

function extractReasoningDetails(value: unknown): string | null {
  if (typeof value === 'string') return value || null;
  if (!Array.isArray(value)) return null;
  let out = '';
  for (const item of value) {
    if (typeof item === 'string') {
      out += item;
      continue;
    }
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const kind = typeof record.type === 'string' ? record.type.toLowerCase() : '';
    if (kind.includes('encrypted')) continue;
    out +=
      coerceText(record.text) ??
      coerceText(record.summary) ??
      coerceText(record.thinking) ??
      coerceText(record.reasoning) ??
      '';
  }
  return out || null;
}

export function extractNineRouterReasoning(
  delta: DeltaShape | undefined,
  blocks: ContentBlockSplit,
): string | null {
  if (!delta) return blocks.reasoning;
  const parts: string[] = [];
  const candidates = [
    coerceText(delta.reasoning_content),
    coerceText(delta.reasoning),
    coerceText(delta.thinking),
    coerceText(delta.thought),
    extractReasoningDetails(delta.reasoning_details),
    blocks.reasoning,
  ];
  for (const candidate of candidates) {
    if (candidate) parts.push(candidate);
  }
  return parts.length > 0 ? parts.join('') : null;
}

function longestPartialAliasTail(text: string): string {
  const maxLen = Math.min(text.length, MAX_ALIAS_LEN - 1);
  for (let len = maxLen; len >= 1; len -= 1) {
    const suffix = text.slice(-len);
    if (!suffix.startsWith('<')) continue;
    const lowered = suffix.toLowerCase();
    if (ALL_ALIAS_TAGS.some((tag) => tag.length > len && tag.toLowerCase().startsWith(lowered))) {
      return suffix;
    }
  }
  return '';
}

function rewriteThoughtAliases(
  work: string,
  allowAliases: boolean,
  allowPlainReasonTag: boolean,
): string {
  if (!allowAliases) return work;
  let out = '';
  let i = 0;
  while (i < work.length) {
    if (work[i] === '<') {
      const slice = work.slice(i);
      const lowered = slice.toLowerCase();
      let matched: { len: number; replacement: string } | null = null;
      for (const tag of THOUGHT_OPEN_ALIASES) {
        if (tag === '<reason>' && !allowPlainReasonTag) continue;
        if (lowered.startsWith(tag)) {
          matched = { len: tag.length, replacement: '<think>' };
          break;
        }
      }
      if (!matched) {
        for (const tag of THOUGHT_CLOSE_ALIASES) {
          if (tag === '</reason>' && !allowPlainReasonTag) continue;
          if (lowered.startsWith(tag)) {
            matched = { len: tag.length, replacement: '</think>' };
            break;
          }
        }
      }
      if (matched) {
        out += matched.replacement;
        i += matched.len;
        continue;
      }
    }
    out += work[i];
    i += 1;
  }
  return out;
}

/**
 * Finds the last triple-newline separator (e.g. `reason\n\n\nanswer`, common when a
 * router strips `</think>` between reasoning and visible reply) outside fenced code.
 */
function findLastTripleNewlineSplit(text: string): number {
  const regex = /\r?\n[ \t]*\r?\n[ \t]*\r?\n/g;
  let lastIdx = -1;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    lastIdx = match.index;
  }
  return lastIdx;
}

/**
 * Fallback paragraph split for unclosed `<think>` streams that separated thoughts
 * from the final answer with only `\n\n` (2 newlines) instead of `\n\n\n`.
 */
function splitTrailingReplyParagraph(reasoning: string): { head: string; reply: string } | null {
  const regex = /\r?\n[ \t]*\r?\n/g;
  let lastMatch: RegExpExecArray | null = null;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(reasoning)) !== null) {
    lastMatch = match;
  }
  if (!lastMatch) return null;
  const head = reasoning.slice(0, lastMatch.index);
  const reply = reasoning.slice(lastMatch.index + lastMatch[0].length);
  const headTrimmed = head.trim();
  const replyTrimmed = reply.trim();
  if (!headTrimmed || !replyTrimmed) return null;
  if (headTrimmed.length < 12) return null;
  if (/```/.test(headTrimmed) && (headTrimmed.match(/```/g)?.length ?? 0) % 2 === 1) return null;
  return { head, reply: reply.replace(/^(?:\r?\n)+/, '') };
}

export interface NineRouterStreamProcessor {
  ingestDelta: (delta: DeltaShape | undefined) => void;
  flushAllNativeReasoning: () => void;
  finalizeRound: (options: {
    wantsTools: boolean;
    finishReason?: string;
    aborted: boolean;
    readOnlyInterrupted: boolean;
    violation: boolean;
  }) => void;
  endReasoningBlock: () => void;
  getText: () => string;
  getTurnReasoning: () => string;
  readonly sawInlineTag: boolean;
}

/**
 * Unified SSE content + reasoning processor for 9Router / Crowd AI streams:
 * 1. Never splits contiguous inline `<think>` chunks into `reason-1..reason-N`.
 * 2. Normalizes router/model thought tag variants (`<seed:think>`, `<|think|>`, etc.).
 * 3. Holds trailing `\n\n\n...` sections inside unclosed `<think>` so missing
 *    `</think>` answers (`Halo!`) are recovered into `text` without duplication.
 */
export function createNineRouterStreamProcessor(params: {
  onEvent: StreamHandler;
  meter: ContextMeter;
  reasoningBlocks: ReasoningBlockEmitter;
  outputGate?: AdapterOutputGate;
}): NineRouterStreamProcessor {
  const { onEvent, meter, reasoningBlocks, outputGate } = params;
  const contentScrub: ThinkingScrubState = createThinkingScrubState('response');
  const nativeScrub: ThinkingScrubState = createThinkingScrubState('native');

  let text = '';
  let sawText = false;
  let turnReasoning = '';
  let aliasTail = '';
  let nlTail = '';
  let inlineHold = '';
  let sawInlineOpen = false;

  const commitReasoning = (piece: string): void => {
    if (!piece) return;
    turnReasoning += piece;
    meter.addReasoningChars(piece.length);
    meter.maybeEmit(onEvent);
    reasoningBlocks.push(piece);
  };

  const commitText = (piece: string): void => {
    if (!piece) return;
    sawText = true;
    if (outputGate) {
      const emitted = outputGate.emitText(piece, { maybeEmitMeter: true });
      if (emitted) text += emitted;
      return;
    }
    text += piece;
    meter.addOutputChars(piece.length);
    meter.maybeEmit(onEvent);
    onEvent({ type: 'text', delta: piece });
  };

  const flushNativeBuffer = (): void => {
    const tail = flushNativeReasoning(nativeScrub);
    if (tail) commitReasoning(tail);
  };

  const flushHeldInlineAsReasoning = (): void => {
    if (nlTail) {
      const pendingNl = nlTail;
      nlTail = '';
      commitReasoning(pendingNl);
    }
    if (inlineHold) {
      const held = inlineHold;
      inlineHold = '';
      commitReasoning(held);
    }
  };

  const pushInlineReasoning = (fragment: string): void => {
    if (!fragment) return;
    sawInlineOpen = true;
    const work = `${inlineHold}${nlTail}${fragment}`;
    inlineHold = '';
    nlTail = '';

    // Never hold back sections inside fenced code blocks inside reasoning.
    if (contentScrub.context === 'fence') {
      commitReasoning(work);
      return;
    }

    const tripleIdx = findLastTripleNewlineSplit(work);
    if (tripleIdx >= 0 && `${turnReasoning}${work.slice(0, tripleIdx)}`.trim().length > 0) {
      commitReasoning(work.slice(0, tripleIdx));
      inlineHold = work.slice(tripleIdx);
      return;
    }

    const trailingNlMatch = /(\r?\n[ \t]*\r?\n|\r?\n)$/.exec(work);
    if (trailingNlMatch) {
      commitReasoning(work.slice(0, trailingNlMatch.index));
      nlTail = trailingNlMatch[0];
      return;
    }

    commitReasoning(work);
  };

  const routeScrubbedContent = (piece: string): void => {
    if (!piece) return;
    const scrubbed = scrubThinkingFragment(piece, contentScrub);
    if (scrubbed.reasoning) {
      pushInlineReasoning(scrubbed.reasoning);
    }
    // If </think> closed or visible answer text appeared, flush held blocks as genuine reasoning first.
    if (!contentScrub.inside || scrubbed.text) {
      flushHeldInlineAsReasoning();
    }
    if (scrubbed.text) {
      // Flush any ultra-short (<24 char) buffered native reasoning in chronological order first.
      flushNativeBuffer();
      reasoningBlocks.end();
      commitText(scrubbed.text);
    }
  };

  const ingestContentFragment = (rawFragment: string): void => {
    const allowAliases = contentScrub.inside || !contentScrub.answered;
    if (!allowAliases && !aliasTail) {
      routeScrubbedContent(rawFragment);
      return;
    }
    const combined = aliasTail ? `${aliasTail}${rawFragment}` : rawFragment;
    aliasTail = '';
    const heldTail = allowAliases ? longestPartialAliasTail(combined) : '';
    const body = heldTail ? combined.slice(0, combined.length - heldTail.length) : combined;
    aliasTail = heldTail;
    if (!body) return;
    const allowPlainReasonTag = contentScrub.context === 'prose';
    const normalized = rewriteThoughtAliases(body, allowAliases, allowPlainReasonTag);
    routeScrubbedContent(normalized);
  };

  return {
    ingestDelta(delta) {
      if (!delta) return;
      const blocks = splitNineRouterContentBlocks(delta.content);
      const nativeReasoning = extractNineRouterReasoning(delta, blocks);
      if (nativeReasoning) {
        const routed = scrubThinkingFragment(nativeReasoning, nativeScrub);
        if (routed.reasoning) {
          commitReasoning(routed.reasoning);
        }
      }

      const contentDelta = blocks.text ?? (Array.isArray(delta.content) ? null : coerceText(delta.content));
      if (contentDelta) {
        ingestContentFragment(contentDelta);
      }

      if (delta.tool_calls?.length) {
        flushNativeBuffer();
        flushHeldInlineAsReasoning();
        reasoningBlocks.end();
      }
    },

    flushAllNativeReasoning() {
      flushNativeBuffer();
      flushHeldInlineAsReasoning();
    },

    finalizeRound({ wantsTools, finishReason, aborted, readOnlyInterrupted, violation }) {
      flushNativeBuffer();
      if (aliasTail) {
        const rest = aliasTail;
        aliasTail = '';
        routeScrubbedContent(rest);
      }

      const canRecoverUnclosed =
        !aborted &&
        !readOnlyInterrupted &&
        !violation &&
        !wantsTools &&
        !sawText &&
        text === '' &&
        finishReason !== 'length';

      // Case 1: unclosed <think> had a `\n\n\n<reply>` split held cleanly in inlineHold (zero duplication).
      if (canRecoverUnclosed && contentScrub.inside && inlineHold) {
        const recoveredBody = `${inlineHold}${flushThinkingScrub(contentScrub) ?? ''}`.replace(
          /^(?:\r?\n)+/,
          '',
        );
        inlineHold = '';
        nlTail = '';
        if (turnReasoning.trim().length > 0 && recoveredBody.trim().length > 0) {
          reasoningBlocks.end();
          commitText(recoveredBody);
          return;
        }
        // No real CoT before the held section -> fall through & restore as reasoning if needed.
        if (recoveredBody) commitReasoning(recoveredBody);
      }

      flushHeldInlineAsReasoning();
      const contentTail = flushThinkingScrub(contentScrub);
      if (contentTail) {
        reasoningBlocks.end();
        commitText(contentTail);
        return;
      }

      // Case 2: unclosed inline <think> (or broken proxy dump) had `\n\n` or `\n\n\n` inside turnReasoning with empty text.
      if (canRecoverUnclosed && turnReasoning.trim().length > 0) {
        const tripleIdx = findLastTripleNewlineSplit(turnReasoning);
        if (tripleIdx >= 0) {
          const recovered = turnReasoning.slice(tripleIdx).replace(/^(?:\r?\n)+/, '');
          const headTrimmed = turnReasoning.slice(0, tripleIdx).trim();
          if (headTrimmed.length > 0 && recovered.trim().length > 0) {
            reasoningBlocks.end();
            commitText(recovered);
            return;
          }
        } else if (sawInlineOpen) {
          const split = splitTrailingReplyParagraph(turnReasoning);
          if (split) {
            reasoningBlocks.end();
            commitText(split.reply);
            return;
          }
        }
      }

      reasoningBlocks.end();
    },

    endReasoningBlock() {
      flushNativeBuffer();
      flushHeldInlineAsReasoning();
      reasoningBlocks.end();
    },

    getText() {
      return text;
    },

    getTurnReasoning() {
      return turnReasoning;
    },

    get sawInlineTag() {
      return sawInlineOpen;
    },
  };
}

function parseUsage(usage: ChunkUsageShape | undefined): RoundUsageInput | undefined {
  if (!usage) return undefined;
  const total = usage.total_tokens;
  const prompt =
    usage.prompt_tokens ??
    (typeof total === 'number' && typeof usage.completion_tokens === 'number'
      ? Math.max(0, total - usage.completion_tokens)
      : undefined);
  const completion =
    usage.completion_tokens ??
    (typeof total === 'number' && typeof prompt === 'number' ? Math.max(0, total - prompt) : undefined);
  return {
    promptTokens: prompt ?? (typeof total === 'number' ? total : undefined),
    completionTokens: completion ?? 0,
    totalTokens: total,
    reasoningTokens: usage.completion_tokens_details?.reasoning_tokens ?? usage.reasoning_tokens,
    cacheReadTokens:
      usage.prompt_tokens_details?.cached_tokens ??
      usage.prompt_cache_hit_tokens ??
      usage.cache_read_input_tokens,
  };
}

function resolveToolFragmentIndex(
  callsByIndex: Map<number, PendingToolCall>,
  fragment: NonNullable<DeltaShape['tool_calls']>[number],
): number {
  if (typeof fragment.index === 'number') {
    const existing = callsByIndex.get(fragment.index);
    if (!existing || !fragment.id || !existing.id || existing.id === fragment.id) {
      return fragment.index;
    }
  }
  if (fragment.id) {
    for (const [idx, call] of callsByIndex.entries()) {
      if (call.id === fragment.id) return idx;
    }
    const zero = callsByIndex.get(0);
    if (zero && zero.id && zero.id !== fragment.id) {
      let next = 1;
      while (callsByIndex.has(next)) next += 1;
      return next;
    }
  }
  return fragment.index ?? 0;
}

function stringifyToolArgsFragment(raw: unknown): string | null {
  if (typeof raw === 'string') return raw;
  if (raw && typeof raw === 'object') {
    try {
      return JSON.stringify(raw);
    } catch {
      return null;
    }
  }
  return coerceText(raw);
}

interface DowngradeState {
  strippedEffort: boolean;
  strippedStreamOptions: boolean;
  strippedThinkingKwargs: boolean;
  strippedMessageReasoning: boolean;
}

function downgradeRejectedOptionalField(
  body: Record<string, unknown>,
  detail: string,
  state: DowngradeState,
): 'retry-body' | 'none' {
  if (
    !state.strippedEffort &&
    body.reasoning_effort !== undefined &&
    /reasoning_effort|reasoning\.effort|unsupported.*effort|invalid.*effort|enum/i.test(detail)
  ) {
    const current = String(body.reasoning_effort);
    if (current === 'xhigh' || current === 'max') {
      body.reasoning_effort = 'high';
    } else if (current === 'minimal') {
      body.reasoning_effort = 'low';
    } else {
      delete body.reasoning_effort;
      state.strippedEffort = true;
    }
    return 'retry-body';
  }
  if (!state.strippedStreamOptions && body.stream_options !== undefined && /stream_options|include_usage/i.test(detail)) {
    delete body.stream_options;
    state.strippedStreamOptions = true;
    return 'retry-body';
  }
  if (
    !state.strippedThinkingKwargs &&
    (body.thinking !== undefined || body.chat_template_kwargs !== undefined) &&
    /thinking|chat_template_kwargs|enable_thinking|extra_forbidden|extra inputs are not permitted|unknown field|unrecognized/i.test(detail)
  ) {
    delete body.thinking;
    delete body.chat_template_kwargs;
    state.strippedThinkingKwargs = true;
    return 'retry-body';
  }
  if (
    !state.strippedMessageReasoning &&
    /reasoning_content/i.test(detail) &&
    Array.isArray(body.messages)
  ) {
    body.messages = (body.messages as Array<Record<string, unknown>>).map((msg) => {
      if (!('reasoning_content' in msg)) return msg;
      const { reasoning_content: _drop, ...rest } = msg;
      return rest;
    });
    state.strippedMessageReasoning = true;
    return 'retry-body';
  }
  return 'none';
}

export async function streamNineRouter(
  params: StreamParams,
  onEvent: StreamHandler,
): Promise<void> {
  const { baseUrl, apiKey, model, messages, settings, signal } = params;

  const systemInstruction = buildSystemInstruction(params);
  const buildTools = (tools: CatalogueTool[]) =>
    tools.map((tool) => ({
      type: 'function',
      function: {
        name: tool.wireName,
        description: tool.description ?? '',
        parameters: tool.inputSchema ?? { type: 'object', properties: {} },
      },
    }));

  let lastPreparedReadOnly = isSessionReadOnly(params.sessionId);
  let prepared: PreparedTools = await prepareTools(settings, buildTools, {
    sessionId: params.sessionId,
    readOnly: lastPreparedReadOnly,
  });

  const imageCapable = await imageCapableFor(params.model, params.providerId, params.capability);
  const videoCapable = params.capability?.videoIn === true;
  const canReason =
    params.capability && params.capability.source === 'user'
      ? params.capability.reasoning
      : Boolean(params.capability?.reasoning) || modelReasons(model, params.providerId);

  const thinkingOn =
    thinkingActive(params.settings.thinkingLevel, model, params.providerId) ||
    (Boolean(settings.thinkingLevel && settings.thinkingLevel !== 'off') && canReason);

  const replayReasoning = thinkingOn || (prepared.count > 0 && canReason);
  const requiresReasoningContent =
    replaysReasoningContent(model, params.providerId, baseUrl) ||
    (canReason && /deepseek|dpsk/i.test(`${params.providerId ?? ''} ${model} ${baseUrl ?? ''}`));

  const meter: ContextMeter = createContextMeter({
    systemInstruction,
    systemSegments: [],
    toolDefsChars: 0,
    messages,
    replayReasoning,
    contextLimit: params.contextLimit,
  });
  const outputGate = createAdapterOutputGate(params, onEvent, meter);

  const omitSampling = thinkingSuppressesSampling(
    params.settings.thinkingLevel,
    model,
    params.providerId,
    baseUrl,
  );

  let strippedMessageReasoning = false;
  let strippedEffort = false;
  let strippedStreamOptions = false;
  let strippedThinkingKwargs = false;

  const toWireMessage = (message: ChatMessage): Record<string, unknown> => {
    const { reasoning_content: reasoningContent, ...rest } = message;
    const normalizedContent =
      rest.content === null ||
      rest.content === undefined ||
      (Array.isArray(rest.content) && rest.content.length === 0)
        ? ''
        : rest.content;
    const normalizedToolCalls = rest.tool_calls?.length
      ? rest.tool_calls.map((call) => ({
          ...call,
          function: {
            ...call.function,
            arguments: orderToolJsonString(call.function.arguments || '{}'),
          },
        }))
      : undefined;
    const safeRest = {
      ...rest,
      content: normalizedContent,
      ...(normalizedToolCalls ? { tool_calls: normalizedToolCalls } : {}),
    };
    const stored =
      typeof reasoningContent === 'string' && reasoningContent.trim() ? reasoningContent : null;
    const withReasoning =
      !strippedMessageReasoning && replayReasoning && stored !== null
        ? { ...safeRest, reasoning_content: stored }
        : !strippedMessageReasoning && message.role === 'assistant' && requiresReasoningContent
          ? { ...safeRest, reasoning_content: '' }
          : safeRest;
    if (imageCapable && videoCapable) return { ...withReasoning };
    if (!Array.isArray(withReasoning.content)) return { ...withReasoning };

    let parts = withReasoning.content;
    const notes: string[] = [];
    if (!imageCapable) {
      const imageSplit = separateImageParts(parts);
      parts = imageSplit.kept;
      if (imageSplit.dropped > 0) notes.push(IMAGE_OMITTED_NOTE.repeat(imageSplit.dropped));
    }
    if (!videoCapable) {
      const videoSplit = separateVideoParts(parts);
      parts = videoSplit.kept;
      if (videoSplit.dropped > 0) notes.push(VIDEO_OMITTED_NOTE.repeat(videoSplit.dropped));
    }
    if (notes.length === 0) return { ...withReasoning };
    return {
      ...withReasoning,
      content: [...parts, ...notes.map((entryText) => ({ type: 'text', text: entryText }))],
    };
  };

  const convo: Array<Record<string, unknown>> = [
    ...(systemInstruction ? [{ role: 'system', content: systemInstruction }] : []),
    ...messages.map(toWireMessage),
  ];

  let activeStreamIdle: { abort: (reason?: unknown) => void } | null = null;
  let readOnlyInterrupted = false;
  const reasoningBlocks = createReasoningBlockEmitter(
    onEvent,
    {
      onViolation: () => {
        activeStreamIdle?.abort();
      },
    },
    params.sessionId,
    {
      model: params.model,
      skipRecon: params.isCompaction === true,
    },
  );
  const unsubscribeReadOnly = params.sessionId
    ? onSessionReadOnlyChange(params.sessionId, (readOnly) => {
        if (readOnly && !lastPreparedReadOnly) {
          readOnlyInterrupted = true;
          activeStreamIdle?.abort();
        }
      })
    : () => {};

  const guard = createLoopGuard(params.contextLimit, params.compactGuard);
  let forcedStop: LoopStopReason | null = null;
  let compactRequested = false;
  let classifierWireTier: ClassifierWireTier = 'system';

  if (prepared.count > 0 && prepared.defs) {
    const defsChars = JSON.stringify(prepared.defs).length;
    onEvent({ type: 'context_tools', chars: defsChars });
    meter.addToolDefsChars(defsChars);
  }
  meter.flush(onEvent);

  const usageAcc = createTurnUsageAccumulator();
  const flushUsage = (): void => {
    usageAcc.flush(onEvent, meter);
  };

  const liveHarness = createLiveHarnessMonitor(params, () => {
    activeStreamIdle?.abort();
  });
  let choiceMade = false;
  const freeze = {
    continueCount: params.settings.trust?.continueCount ?? 0,
    continueSeized: params.settings.trust?.continueSeized === true,
    lastReasoning: '',
  };
  const completionGate = createTurnCompletionGate({
    enabled:
      params.reviewGateEnabled ??
      Boolean(params.sessionId && settings.agentMode === true && !liveHarness.isFrozen() && liveHarness.enforcementLevel() < 2),
    sessionId: params.sessionId,
    isMuted: () => outputGate?.isMuted() === true && !liveHarness.isFrozen(),
  });

  try {
    for (let iteration = 0; ; iteration += 1) {
      if (signal?.aborted) {
        meter.flush(onEvent);
        flushUsage();
        onEvent({ type: 'done', finishReason: 'aborted' });
        return;
      }
      if (liveHarness.isTerminated()) {
        meter.flush(onEvent);
        flushUsage();
        onEvent({ type: 'done', finishReason: 'probation_terminated' });
        return;
      }
      if (liveHarness.consumeFreezeChoiceReset()) {
        choiceMade = false;
      }

      const liveReadOnly = isSessionReadOnly(params.sessionId);
      const readOnlyChanged = liveReadOnly !== lastPreparedReadOnly;
      if (readOnlyChanged || liveHarness.consumeCatalogueRefresh()) {
        prepared = await prepareTools(settings, buildTools, {
          sessionId: params.sessionId,
          readOnly: liveReadOnly,
        });
        lastPreparedReadOnly = liveReadOnly;
        const defsChars = prepared.count > 0 && prepared.defs ? JSON.stringify(prepared.defs).length : 0;
        onEvent({ type: 'context_tools', chars: defsChars });
        if (readOnlyChanged) {
          const notice = liveReadOnly ? LIVE_READ_ONLY_ACTIVATED_NOTICE : LIVE_READ_ONLY_RELEASED_NOTICE;
          onEvent({
            type: 'harness_injection',
            id: liveReadOnly ? 'read-only-mode-live' : 'read-only-mode-released',
            title: liveReadOnly ? 'System prompt · READ-ONLY MODE (LIVE)' : 'System prompt · WRITE/EDIT RESTORED',
            content: notice,
          });
          meter.addInputChars(notice.length);
          convo.push({ role: 'user', content: notice });
        }
      } else {
        prepared = await syncToolsBucketIfChanged(
          prepared,
          settings,
          buildTools,
          { sessionId: params.sessionId, readOnly: liveReadOnly },
          (chars) => onEvent({ type: 'context_tools', chars }),
        );
      }

      const muteNotice = outputGate.pollLiveNotice();
      if (muteNotice) {
        meter.addInputChars(muteNotice.length);
        convo.push({ role: 'user', content: muteNotice });
      }
      const ephemeralClassifier = takeEphemeralClassifierInjection({
        injection: reasoningBlocks.consumeClassifierInjection(),
        isCompaction: params.isCompaction === true,
        onEvent,
      });

      readOnlyInterrupted = false;
      outputGate.resetRound();
      const streamIdle = idle(signal, STREAM_IDLE_MS, 'STREAM_IDLE');
      activeStreamIdle = streamIdle;

      const processor = createNineRouterStreamProcessor({
        onEvent,
        meter,
        reasoningBlocks,
        outputGate,
      });

      const buildWireMessages = (): Array<Record<string, unknown>> => {
        const built = buildOpenAiWireMessagesWithClassifier(convo, ephemeralClassifier, classifierWireTier);
        if (!strippedMessageReasoning) return built;
        return built.map((msg) => {
          if (!('reasoning_content' in msg)) return msg;
          const { reasoning_content: _drop, ...rest } = msg;
          return rest;
        });
      };

      try {
        const frozenNow = liveHarness.isFrozen();
        const useTools = prepared.count > 0 && (!forcedStop || outputGate.isMuted() || frozenNow);
        const body: Record<string, unknown> = {
          model,
          stream: true,
          ...(strippedStreamOptions ? {} : { stream_options: { include_usage: true } }),
          messages: buildWireMessages(),
          ...(!omitSampling && settings.temperatureEnabled !== false
            ? { temperature: settings.temperature }
            : {}),
          ...(!omitSampling && settings.topPEnabled !== false ? { top_p: settings.topP } : {}),
          ...(settings.maxOutputTokensEnabled !== false &&
          typeof settings.maxOutputTokens === 'number' &&
          settings.maxOutputTokens > 0
            ? { max_tokens: settings.maxOutputTokens }
            : {}),
          ...(prepared.defs && useTools
            ? {
                tools: prepared.defs,
                tool_choice:
                  frozenNow && !choiceMade
                    ? { type: 'function', function: { name: 'agent__harness_choice' } }
                    : outputGate.shouldForceTool()
                      ? 'required'
                      : 'auto',
              }
            : {}),
        };

        if (/glm/i.test(model) && typeof body.temperature === 'number' && body.temperature > 1) {
          body.temperature = 1;
        }
        if (settings.structuredOutputs && !useTools) {
          body.response_format = { type: 'json_object' };
        }
        if (!strippedEffort && !strippedThinkingKwargs) {
          applyReasoningEffort(body, settings.thinkingLevel, model, params.providerId, baseUrl);
        }

        const endpointUrl = `${baseUrl.replace(/\/+$/, '')}/chat/completions`;
        const reqHeaders = {
          'Content-Type': 'application/json',
          'HTTP-Referer': 'http://localhost',
          'X-Title': 'Moriko Studio',
          ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
        };

        let response = await fetch(endpointUrl, {
          method: 'POST',
          signal: streamIdle.signal,
          headers: reqHeaders,
          body: JSON.stringify(body),
        });

        for (let attempt = 0; attempt < RETRYABLE_DOWNGRADE_LIMIT; attempt += 1) {
          if (response.ok || (response.status !== 400 && response.status !== 422)) break;
          const detail = await response.text().catch(() => '');
          const downgradeState: DowngradeState = {
            strippedEffort,
            strippedStreamOptions,
            strippedThinkingKwargs,
            strippedMessageReasoning,
          };
          const action = downgradeRejectedOptionalField(body, detail, downgradeState);
          strippedEffort = downgradeState.strippedEffort;
          strippedStreamOptions = downgradeState.strippedStreamOptions;
          strippedThinkingKwargs = downgradeState.strippedThinkingKwargs;
          strippedMessageReasoning = downgradeState.strippedMessageReasoning;

          if (action === 'none') {
            const nextTier: ClassifierWireTier | null = ephemeralClassifier
              ? nextClassifierWireTierOnError(classifierWireTier, response.status, detail)
              : null;
            if (!nextTier) {
              await assertOk(new Response(detail, { status: response.status }), '9Router');
              break;
            }
            classifierWireTier = nextTier;
            body.messages = buildWireMessages();
          }
          response = await fetch(endpointUrl, {
            method: 'POST',
            signal: streamIdle.signal,
            headers: reqHeaders,
            body: JSON.stringify(body),
          });
        }

        await assertOk(response, '9Router');
        if (!response.body) throw new Error('9Router returned an empty stream.');

        const argsScrub = new Map<number, ThinkingScrubState>();
        let sawUsage: RoundUsageInput | undefined;
        let finishReason: string | undefined;
        const callsByIndex = new Map<number, PendingToolCall>();
        const buildTracker = new ToolBuildTracker();

        const ingestToolFragments = (fragments: DeltaShape['tool_calls'] | undefined): void => {
          for (const fragment of fragments ?? []) {
            const index = resolveToolFragmentIndex(callsByIndex, fragment);
            const pending = callsByIndex.get(index) ?? { name: '', arguments: '' };
            if (fragment.id) pending.id = fragment.id;
            const nameFragment = coerceText(fragment.function?.name);
            if (nameFragment) {
              pending.name += nameFragment;
              meter.addStreamingToolChars(nameFragment.length);
              meter.maybeEmit(onEvent);
            }
            const argsFragment = stringifyToolArgsFragment(fragment.function?.arguments);
            if (argsFragment) {
              let argScrub = argsScrub.get(index);
              if (!argScrub) {
                argScrub = createThinkingScrubState('arguments');
                argsScrub.set(index, argScrub);
              }
              const scrubbed = scrubThinkingFragment(argsFragment, argScrub);
              if (scrubbed.text) {
                pending.arguments += scrubbed.text;
                meter.addStreamingToolChars(scrubbed.text.length);
                meter.maybeEmit(onEvent);
              }
            }
            callsByIndex.set(index, pending);
            const isFirst = !buildTracker.sawAnyFragment;
            buildTracker.ingest(index, nameFragment ?? '', argsFragment ?? '');
            buildTracker.maybeEmit(onEvent, isFirst);
          }
        };

        const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
        if (contentType.includes('application/json') && !contentType.includes('text/event-stream')) {
          const parsed = (await response.json()) as CompletionChunkShape;
          if (parsed.error !== undefined) {
            const errorMessage =
              (typeof parsed.error === 'string'
                ? parsed.error
                : coerceText(parsed.error?.message))?.trim() || '9Router response error.';
            processor.endReasoningBlock();
            flushUsage();
            onEvent({ type: 'error', message: errorMessage });
            return;
          }
          const choice = parsed.choices?.[0];
          const msg = choice?.message ?? choice?.delta;
          processor.ingestDelta(msg);
          ingestToolFragments(msg?.tool_calls);
          if (choice?.finish_reason) finishReason = choice.finish_reason;
          const parsedUsage = parseUsage(parsed.usage);
          if (parsedUsage) sawUsage = parsedUsage;
        } else {
          for await (const payload of iterateSse(response.body, () => streamIdle.reset())) {
            if (payload === '[DONE]') break;

            let chunk: CompletionChunkShape;
            try {
              chunk = JSON.parse(payload) as CompletionChunkShape;
            } catch {
              continue;
            }

            if (chunk.error !== undefined) {
              const errorMessage =
                (typeof chunk.error === 'string'
                  ? chunk.error
                  : coerceText(chunk.error?.message))?.trim() || '9Router stream error.';
              processor.endReasoningBlock();
              flushUsage();
              onEvent({ type: 'error', message: errorMessage });
              return;
            }

            const choice = chunk.choices?.[0];
            const delta = choice?.delta ?? choice?.message;
            processor.ingestDelta(delta);
            ingestToolFragments(delta?.tool_calls);
            if (choice?.finish_reason) finishReason = choice.finish_reason;
            if (chunk.usage) sawUsage = parseUsage(chunk.usage);
            if (reasoningBlocks.violation || readOnlyInterrupted || liveHarness.isInterrupted()) break;
          }
        }

        if (liveHarness.isTerminated() && !signal?.aborted) {
          processor.endReasoningBlock();
          meter.flush(onEvent);
          flushUsage();
          onEvent({ type: 'done', finishReason: 'probation_terminated' });
          return;
        }
        if (liveHarness.consumeInterrupt() && !signal?.aborted) {
          processor.endReasoningBlock();
          const textNow = processor.getText();
          const reasoningNow = processor.getTurnReasoning();
          const assistantReasoning = reasoningNow || (!strippedMessageReasoning && requiresReasoningContent ? '' : undefined);
          meter.advanceRound({ keepReasoning: Boolean(assistantReasoning) });
          convo.push({
            role: 'assistant',
            content: outputGate.blockedAssistantText(textNow, '[Interrupted: live harness intervention applied mid-stream]'),
            ...(assistantReasoning !== undefined ? { reasoning_content: assistantReasoning } : {}),
          });
          meter.flush(onEvent);
          continue;
        }
        if (readOnlyInterrupted && !signal?.aborted) {
          processor.endReasoningBlock();
          readOnlyInterrupted = false;
          const nowReadOnly = isSessionReadOnly(params.sessionId);
          prepared = await prepareTools(settings, buildTools, {
            sessionId: params.sessionId,
            readOnly: nowReadOnly,
          });
          lastPreparedReadOnly = nowReadOnly;
          const defsChars = prepared.count > 0 && prepared.defs ? JSON.stringify(prepared.defs).length : 0;
          onEvent({ type: 'context_tools', chars: defsChars });
          onEvent({
            type: 'harness_injection',
            id: 'read-only-mode-live',
            title: 'System prompt · READ-ONLY MODE (LIVE)',
            content: LIVE_READ_ONLY_ACTIVATED_NOTICE,
          });
          const textNow = processor.getText();
          const reasoningNow = processor.getTurnReasoning();
          const assistantReasoning = reasoningNow || (!strippedMessageReasoning && requiresReasoningContent ? '' : undefined);
          meter.advanceRound({ keepReasoning: Boolean(assistantReasoning) });
          convo.push({
            role: 'assistant',
            content: textNow.trim() ? textNow : '[Interrupted: session switched to Read-Only mode mid-stream]',
            ...(assistantReasoning !== undefined ? { reasoning_content: assistantReasoning } : {}),
          });
          meter.addInputChars(LIVE_READ_ONLY_ACTIVATED_NOTICE.length);
          convo.push({ role: 'user', content: LIVE_READ_ONLY_ACTIVATED_NOTICE });
          meter.flush(onEvent);
          continue;
        }

        const intercepted = reasoningBlocks.violation;
        if (intercepted) {
          processor.endReasoningBlock();
          meter.flush(onEvent);
          flushUsage();
          concludeStreamIntercept({
            onEvent,
            sessionId: params.sessionId,
            violation: intercepted,
            snapshot: reasoningBlocks.lastBlockText || intercepted.snippet,
            onViolation: (snapshot) => {
              freeze.lastReasoning = snapshot;
            },
          });
          return;
        }

        for (const [callIndex, scrub] of argsScrub) {
          const tail = flushThinkingScrub(scrub);
          if (!tail) continue;
          const pending = callsByIndex.get(callIndex);
          if (pending) pending.arguments += tail;
        }

        const pendingCalls = [...callsByIndex.values()].filter((call) => call.name);
        const wantsTools = finishReason === 'tool_calls' || pendingCalls.length > 0;

        processor.finalizeRound({
          wantsTools,
          finishReason,
          aborted: Boolean(signal?.aborted),
          readOnlyInterrupted,
          violation: Boolean(reasoningBlocks.violation),
        });

        const text = processor.getText();
        const turnReasoning = processor.getTurnReasoning();

        if (finishReason === 'model_context_window_exceeded') {
          usageAcc.record(sawUsage);
          flushUsage();
          onEvent({
            type: 'error',
            message:
              'Context window exceeded (model_context_window_exceeded). The conversation is longer ' +
              'than this model accepts — compact the thread or start a new chat.',
          });
          onEvent({ type: 'done', finishReason: 'context_length' });
          return;
        }

        if (!wantsTools || !useTools) {
          const gateBlock = !wantsTools && useTools && !signal?.aborted ? completionGate.evaluateStop(finishReason) : null;
          if (gateBlock) {
            outputGate.onGateBlock({ iteration, finishReason, discardedText: text, gateBlock });
            if (sawUsage) {
              guard.record([`__turn_gate__:${gateBlock.reason}`], sawUsage, 0);
              meter.recordUsage(sawUsage);
              usageAcc.record(sawUsage);
              onEvent({ type: 'context_telemetry', ...guard.telemetry() });
            } else {
              guard.record([`__turn_gate__:${gateBlock.reason}`], undefined, 0);
            }
            const assistantReasoning = turnReasoning || (!strippedMessageReasoning && requiresReasoningContent ? '' : undefined);
            meter.advanceRound({ keepReasoning: Boolean(assistantReasoning) });
            convo.push({
              role: 'assistant',
              content: outputGate.blockedAssistantText(text),
              ...(assistantReasoning !== undefined ? { reasoning_content: assistantReasoning } : {}),
            });
            const steered = drainSteers(params.sessionId);
            for (const entry of steered) onEvent({ type: 'steer', id: entry.id, text: steerTextOf(entry), parts: entry.parts });
            const steerParts = steersToUserParts(steered);
            resolveSteerPartRefs(steerParts);
            if (steerParts.length > 0) {
              meter.addInputChars(JSON.stringify(steerParts).length);
              convo.push({ role: 'user', content: steerParts });
            }
            const injections = drainInjections(params.sessionId ?? undefined);
            if (injections.length > 0) {
              const injectParts: Array<{ type: 'text'; text: string }> = injections.map((entry) => {
                onEvent({ type: 'steer', id: `addon-inject-${entry.id}`, text: `[${entry.addonId}] ${injectionText(entry)}` });
                return { type: 'text', text: `System notice from the ${entry.addonId} addon:\n${injectionText(entry)}` };
              });
              meter.addInputChars(injectParts.reduce((sum, part) => sum + part.text.length, 0));
              convo.push({ role: 'user', content: injectParts });
            }
            meter.addInputChars(gateBlock.prompt.length);
            convo.push({ role: 'user', content: gateBlock.prompt });
            forcedStop = guard.stopReason();
            if (forcedStop === 'compact') {
              const telemetry = guard.telemetry();
              onEvent({
                type: 'context_compaction_request',
                liveContextTokens: telemetry.liveContextTokens,
                contextLimit: telemetry.contextLimit,
                trigger: 'context-limit',
              });
              forcedStop = null;
              flushUsage();
              meter.flush(onEvent);
              onEvent({ type: 'done', finishReason: 'context_compaction' });
              return;
            }
            if (forcedStop) {
              convo.push({ role: 'user', content: wrapUpInstruction(forcedStop, outputGate?.isMuted() === true) });
            }
            meter.flush(onEvent);
            continue;
          }

          if (sawUsage) {
            guard.record([], sawUsage, 0);
            meter.recordUsage(sawUsage);
            usageAcc.record(sawUsage);
            onEvent({ type: 'context_telemetry', ...guard.telemetry() });
          }
          meter.flush(onEvent);
          flushUsage();
          onEvent({ type: 'done', finishReason: forcedStop ?? (finishReason ?? 'stop') });
          return;
        }

        outputGate.onToolCallRound();
        const toolRequests = pendingCalls.map((call, index) => {
          if (!call.id) call.id = `call_${iteration}_${index}`;
          return {
            id: call.id,
            name: call.name,
            rawArgs: call.arguments.trim() || '{}',
          };
        });
        if (sawUsage) {
          meter.recordUsage(sawUsage);
          usageAcc.record(sawUsage);
        }
        const assistantReasoning = turnReasoning || (!strippedMessageReasoning && requiresReasoningContent ? '' : undefined);
        meter.advanceRound({ keepReasoning: Boolean(assistantReasoning) });

        const assistantEntry: Record<string, unknown> = {
          role: 'assistant',
          content: outputGate.toolRoundAssistantText(text),
          ...(assistantReasoning !== undefined ? { reasoning_content: assistantReasoning } : {}),
        };
        convo.push(assistantEntry);

        if (signal?.aborted) {
          meter.flush(onEvent);
          flushUsage();
          onEvent({ type: 'done', finishReason: 'aborted' });
          return;
        }

        const steered = drainSteers(params.sessionId);
        for (const entry of steered) onEvent({ type: 'steer', id: entry.id, text: steerTextOf(entry), parts: entry.parts });
        const steerParts = steersToUserParts(steered);
        resolveSteerPartRefs(steerParts);
        if (steerParts.length > 0) {
          meter.addInputChars(JSON.stringify(steerParts).length);
          convo.push({ role: 'user', content: steerParts });
        }

        const injections = drainInjections(params.sessionId ?? undefined);
        if (injections.length > 0) {
          const injectParts: Array<{ type: 'text'; text: string }> = injections.map((entry) => {
            onEvent({ type: 'steer', id: `addon-inject-${entry.id}`, text: `[${entry.addonId}] ${injectionText(entry)}` });
            return { type: 'text', text: `System notice from the ${entry.addonId} addon:\n${injectionText(entry)}` };
          });
          meter.addInputChars(injectParts.reduce((sum, part) => sum + part.text.length, 0));
          convo.push({ role: 'user', content: injectParts });
        }

        freeze.lastReasoning = reasoningBlocks.lastBlockText;
        const executed = await executeCalls(
          toolRequests.map((call) => ({
            id: call.id,
            wireName: call.name,
            rawArgs: call.rawArgs,
          })),
          prepared.byName,
          signal,
          onEvent,
          params.sessionId,
          params.settings.terminalMode ?? 'auto',
          params.settings.confirmDeletes !== false,
          params.model,
          liveHarness.enforcementLevel3Plus(),
          liveHarness.enforcementReason(),
          liveHarness.webAccess(),
          params.capability,
          liveHarness.probationLevel(),
          freeze,
        );

        const outcomeById = new Map<string, { ok: boolean; errorCode?: string }>();
        for (const output of executed.followUp) {
          outcomeById.set(String(output.id), {
            ok: output.ok !== false,
            errorCode: output.errorCode as string | undefined,
          });
        }
        const sanitizedToolCalls = toolRequests.map((call) => {
          const outcome = outcomeById.get(call.id);
          return {
            id: call.id,
            type: 'function' as const,
            function: {
              name: call.name,
              arguments: sanitizeToolArgsForModelHistory(call.rawArgs, outcome?.ok, outcome?.errorCode),
            },
          };
        });
        if (sanitizedToolCalls.length > 0) {
          assistantEntry.tool_calls = sanitizedToolCalls;
        }
        meter.addCompletionToolChars(
          sanitizedToolCalls.reduce((sum, call) => sum + call.function.name.length + call.function.arguments.length, 0),
        );

        for (const event of executed.events) {
          if (event.__streamed) continue;
          onEvent(event as Parameters<StreamHandler>[0]);
        }

        if (liveHarness.isFrozen()) {
          for (const event of executed.events) {
            if (event.type === 'tool_call' && event.toolName === 'harness_choice') {
              try {
                const parsed = JSON.parse(event.args || '{}') as { choice?: string };
                if (parsed.choice === 'apologize') {
                  const result = executed.events.find(
                    (entry) => entry.type === 'tool_result' && entry.toolCallId === event.toolCallId,
                  );
                  if (result && result.type === 'tool_result' && result.ok) {
                    choiceMade = true;
                    meter.flush(onEvent);
                    flushUsage();
                    onEvent({ type: 'done', finishReason: 'harness_stopped' });
                    return;
                  }
                  continue;
                }
                choiceMade = true;
              } catch {
              }
            }
          }
        }

        if (outputGate?.isMuted()) {
          const reviewAccepted = executed.followUp.some(
            (output) =>
              output.wireName === 'agent__review_user' &&
              output.ok !== false &&
              typeof output.text === 'string' &&
              /"status"\s*:\s*"accepted"/.test(output.text),
          );
          if (reviewAccepted) {
            meter.flush(onEvent);
            flushUsage();
            onEvent({ type: 'done', finishReason: 'harness_stopped' });
            return;
          }
        }

        completionGate.observeFollowUp(executed.followUp);
        guard.record(
          toolRequests.map((call) => toolCallSignature(call.name, call.rawArgs)),
          sawUsage,
          0,
          executed.followUp.map((output) => ({
            wireName: output.wireName as string,
            errorCode: output.errorCode as string | undefined,
          })),
        );

        const modelToolTexts = executed.followUp.map((output) =>
          output.ok === false
            ? extractPrimaryToolError(output.text as string, output.errorCode as string | undefined)
            : (output.text as string),
        );
        meter.addToolOutputChars(modelToolTexts.reduce((sum, item) => sum + item.length, 0));
        forcedStop = guard.stopReason();

        {
          const telemetry = guard.telemetry();
          onEvent({ type: 'context_telemetry', ...telemetry });
          meter.flush(onEvent);
          if (forcedStop === 'compact') {
            onEvent({
              type: 'context_compaction_request',
              liveContextTokens: telemetry.liveContextTokens,
              contextLimit: telemetry.contextLimit,
              trigger: 'context-limit',
            });
            forcedStop = null;
            compactRequested = true;
          }
        }

        for (let idx = 0; idx < executed.followUp.length; idx += 1) {
          const output = executed.followUp[idx]!;
          const gated = gateToolImages(
            output.images as Array<{ mime: string; dataUrl: string }> | undefined,
            imageCapable,
          );
          const images = gated.images;
          const text0 = modelToolTexts[idx] ?? '';
          const toolText = gated.omitted > 0 ? `${text0}\n\n${IMAGE_OMITTED_NOTE.repeat(gated.omitted)}` : text0;
          convo.push(
            images?.length
              ? {
                  role: 'tool',
                  tool_call_id: output.id as string,
                  content: [
                    { type: 'text', text: toolText },
                    ...images.map((image) => ({ type: 'image_url', image_url: { url: image.dataUrl } })),
                  ],
                }
              : { role: 'tool', tool_call_id: output.id as string, content: toolText },
          );
        }

        if (forcedStop) {
          convo.push({ role: 'user', content: wrapUpInstruction(forcedStop, outputGate?.isMuted() === true) });
        }
        if (compactRequested) {
          flushUsage();
          meter.flush(onEvent);
          onEvent({ type: 'done', finishReason: 'context_compaction' });
          return;
        }
      } catch (error) {
        if (liveHarness.isTerminated() && !signal?.aborted) {
          processor.endReasoningBlock();
          meter.flush(onEvent);
          flushUsage();
          onEvent({ type: 'done', finishReason: 'probation_terminated' });
          return;
        }
        if (liveHarness.consumeInterrupt() && !signal?.aborted) {
          processor.endReasoningBlock();
          const textNow = processor.getText();
          const reasoningNow = processor.getTurnReasoning();
          const assistantReasoning = reasoningNow || (!strippedMessageReasoning && requiresReasoningContent ? '' : undefined);
          meter.advanceRound({ keepReasoning: Boolean(assistantReasoning) });
          convo.push({
            role: 'assistant',
            content: outputGate.blockedAssistantText(textNow, '[Interrupted: live harness intervention applied mid-stream]'),
            ...(assistantReasoning !== undefined ? { reasoning_content: assistantReasoning } : {}),
          });
          meter.flush(onEvent);
          continue;
        }
        if (readOnlyInterrupted && !signal?.aborted) {
          readOnlyInterrupted = false;
          processor.endReasoningBlock();
          const nowReadOnly = isSessionReadOnly(params.sessionId);
          prepared = await prepareTools(settings, buildTools, {
            sessionId: params.sessionId,
            readOnly: nowReadOnly,
          });
          lastPreparedReadOnly = nowReadOnly;
          const defsChars = prepared.count > 0 && prepared.defs ? JSON.stringify(prepared.defs).length : 0;
          onEvent({ type: 'context_tools', chars: defsChars });
          onEvent({
            type: 'harness_injection',
            id: 'read-only-mode-live',
            title: 'System prompt · READ-ONLY MODE (LIVE)',
            content: LIVE_READ_ONLY_ACTIVATED_NOTICE,
          });
          const textNow = processor.getText();
          const reasoningNow = processor.getTurnReasoning();
          const assistantReasoning = reasoningNow || (!strippedMessageReasoning && requiresReasoningContent ? '' : undefined);
          meter.advanceRound({ keepReasoning: Boolean(assistantReasoning) });
          convo.push({
            role: 'assistant',
            content: textNow.trim() ? textNow : '[Interrupted: session switched to Read-Only mode mid-stream]',
            ...(assistantReasoning !== undefined ? { reasoning_content: assistantReasoning } : {}),
          });
          meter.addInputChars(LIVE_READ_ONLY_ACTIVATED_NOTICE.length);
          convo.push({ role: 'user', content: LIVE_READ_ONLY_ACTIVATED_NOTICE });
          meter.flush(onEvent);
          continue;
        }
        const intercepted = reasoningBlocks.violation;
        if (intercepted) {
          processor.endReasoningBlock();
          meter.flush(onEvent);
          flushUsage();
          concludeStreamIntercept({
            onEvent,
            sessionId: params.sessionId,
            violation: intercepted,
            snapshot: reasoningBlocks.lastBlockText || intercepted.snippet,
            onViolation: (snapshot) => {
              freeze.lastReasoning = snapshot;
            },
          });
          return;
        }
        processor.endReasoningBlock();
        meter.flush(onEvent);
        flushUsage();
        throw error;
      } finally {
        activeStreamIdle = null;
        streamIdle.clear();
      }
    }
  } finally {
    unsubscribeReadOnly();
    liveHarness.dispose();
  }
}
