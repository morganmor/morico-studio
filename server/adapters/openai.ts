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
import { createContextMeter, createTurnUsageAccumulator, type ContextMeter, type RoundUsageInput } from '../mcp/contextMeter.js';
import { gateToolImages, imageCapableFor, separateImageParts, separateVideoParts, IMAGE_OMITTED_NOTE, VIDEO_OMITTED_NOTE } from './visionGate.js';
import { ToolBuildTracker } from './toolCallProgress.js';
import { createAdapterOutputGate, createLiveHarnessMonitor } from './muteOutput.js';
import {
  buildOpenAiWireMessagesWithClassifier,
  nextClassifierWireTierOnError,
  takeEphemeralClassifierInjection,
  type ClassifierWireTier,
} from '../classifier.js';
import { isSessionReadOnly, onSessionReadOnlyChange } from '../agents/harness-state.js';
import { LIVE_READ_ONLY_ACTIVATED_NOTICE, LIVE_READ_ONLY_RELEASED_NOTICE } from '../agents/systemPrompt.js';


export function buildSystemInstruction(params: StreamParams): string {
  const { stable, volatile } = buildSystemSegments(params);
  return [stable, volatile].filter(Boolean).join('\n\n');
}


export function buildSystemSegments(params: StreamParams): { stable: string; volatile: string } {
  const stable = params.settings.systemInstruction?.trim() ?? '';
  const volatile = params.harnessInjections
    .map((injection) => injection.content)
    .filter(Boolean)
    .join('\n\n');
  return { stable, volatile };
}

interface PendingOpenAiCall {
  id?: string;
  name: string;
  arguments: string;
}

interface ContentBlockSplit {
  reasoning: string | null;
  text: string | null;
}


export function splitContentBlocks(content: unknown): ContentBlockSplit {
  if (!Array.isArray(content)) return { reasoning: null, text: null };
  let reasoning = '';
  let text = '';
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    const record = part as Record<string, unknown>;
    if (record.type === 'thinking') {
      reasoning += coerceText(record.thinking) ?? '';
    } else {
      text += coerceText(record) ?? '';
    }
  }
  return { reasoning: reasoning || null, text: text || null };
}


export async function streamOpenAiCompatible(
  params: StreamParams,
  onEvent: StreamHandler,
): Promise<void> {
  const { baseUrl, apiKey, model, messages, settings, signal } = params;

  const systemInstruction = buildSystemInstruction(params);
  const buildOpenAiTools = (tools: CatalogueTool[]) =>
    tools.map((tool) => ({
      type: 'function',
      function: {
        name: tool.wireName,
        description: tool.description ?? '',
        parameters: tool.inputSchema ?? { type: 'object', properties: {} },
      },
    }));
  let lastPreparedReadOnly = isSessionReadOnly(params.sessionId);
  let prepared: PreparedTools = await prepareTools(settings, buildOpenAiTools, {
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
  
  const replayReasoning =
    thinkingOn || (prepared.count > 0 && canReason);
  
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
      replayReasoning && stored !== null
        ? { ...safeRest, reasoning_content: stored }
        : message.role === 'assistant' && requiresReasoningContent
          ?
            { ...safeRest, reasoning_content: '' }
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
      content: [...parts, ...notes.map((text) => ({ type: 'text', text }))],
    };
  };
  const convo: Array<Record<string, unknown>> = [
    ...(systemInstruction ? [{ role: 'system', content: systemInstruction }] : []),
    ...messages.map(toWireMessage),
  ];
  
  let activeStreamIdle: { abort: (reason?: unknown) => void } | null = null;
  let readOnlyInterrupted = false;
  const reasoningBlocks = createReasoningBlockEmitter(onEvent, {
    onViolation: () => {
      activeStreamIdle?.abort();
    },
  }, params.sessionId, {
    model: params.model,
    skipRecon: params.isCompaction === true,
  });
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
    isMuted: () => outputGate.isMuted() && !liveHarness.isFrozen(),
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
      prepared = await prepareTools(settings, buildOpenAiTools, {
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
        buildOpenAiTools,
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
    let text = '';
    let turnReasoning = '';
    const streamIdle = idle(signal, STREAM_IDLE_MS, 'STREAM_IDLE');
    activeStreamIdle = streamIdle;
    try {
    const frozenNow = liveHarness.isFrozen();
    const useTools = prepared.count > 0 && (!forcedStop || outputGate.isMuted() || frozenNow);
    const body: Record<string, unknown> = {
      model,
      stream: true,
      stream_options: { include_usage: true },
      messages: buildOpenAiWireMessagesWithClassifier(convo, ephemeralClassifier, classifierWireTier),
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

    applyReasoningEffort(body, settings.thinkingLevel, model, params.providerId, baseUrl);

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

    while (!response.ok && ephemeralClassifier && (response.status === 400 || response.status === 422)) {
      const detail = await response.text().catch(() => '');
      const nextTier = nextClassifierWireTierOnError(classifierWireTier, response.status, detail);
      if (!nextTier) {
        await assertOk(new Response(detail, { status: response.status }), 'Provider');
        break;
      }
      classifierWireTier = nextTier;
      body.messages = buildOpenAiWireMessagesWithClassifier(convo, ephemeralClassifier, classifierWireTier);
      response = await fetch(endpointUrl, {
        method: 'POST',
        signal: streamIdle.signal,
        headers: reqHeaders,
        body: JSON.stringify(body),
      });
    }

    await assertOk(response, 'Provider');
    if (!response.body) throw new Error('Provider returned an empty stream.');

    const contentScrub = createThinkingScrubState();
    
    const nativeScrub = createThinkingScrubState('native');
    const argsScrub = new Map<number, ThinkingScrubState>();
    let sawUsage: RoundUsageInput | undefined;
    let finishReason: string | undefined;
    const callsByIndex = new Map<number, PendingOpenAiCall>();
    
    const buildTracker = new ToolBuildTracker();

    for await (const payload of iterateSse(response.body, () => streamIdle.reset())) {
      if (payload === '[DONE]') break;

      let chunk: {
        choices?: Array<{
          delta?: {
            content?: string | Array<Record<string, unknown>> | null;
            reasoning?: string | null;
            reasoning_content?: string | null;
            tool_calls?: Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string } }>;
          };
          finish_reason?: string | null;
        }>;
        usage?: {
          prompt_tokens?: number;
          completion_tokens?: number;
          total_tokens?: number;
          prompt_tokens_details?: { cached_tokens?: number };
          completion_tokens_details?: { reasoning_tokens?: number };
          prompt_cache_hit_tokens?: number;
        };
        error?: { message?: string };
      };

      try {
        chunk = JSON.parse(payload);
      } catch {
        continue;
      }

      if (chunk.error?.message !== undefined) {
        const errorMessage = coerceText(chunk.error.message)?.trim() || 'Provider stream error.';
        reasoningBlocks.end();
        flushUsage();
        onEvent({ type: 'error', message: errorMessage });
        return;
      }

      const choice = chunk.choices?.[0];
      const delta = choice?.delta;

      const blocks = splitContentBlocks(delta?.content);
      const reasoning =
        coerceText(delta?.reasoning_content) ?? coerceText(delta?.reasoning) ?? blocks.reasoning;
      if (reasoning) {
        meter.addReasoningChars(reasoning.length);
        meter.maybeEmit(onEvent);
        const routed = scrubThinkingFragment(reasoning, nativeScrub);
        if (routed.reasoning) {
          turnReasoning += routed.reasoning;
          reasoningBlocks.push(routed.reasoning);
        }
      }

      const contentDelta = blocks.text ?? coerceText(delta?.content);
      if (contentDelta) {
        reasoningBlocks.end();
        const scrubbed = scrubThinkingFragment(contentDelta, contentScrub);
        if (scrubbed.reasoning) {
          turnReasoning += scrubbed.reasoning;
          meter.addReasoningChars(scrubbed.reasoning.length);
          meter.maybeEmit(onEvent);
          reasoningBlocks.push(scrubbed.reasoning);
        }
        if (scrubbed.text) {
          text += outputGate.emitText(scrubbed.text, { maybeEmitMeter: true });
        }
      }

      if (delta?.tool_calls?.length) reasoningBlocks.end();
      for (const fragment of delta?.tool_calls ?? []) {
        const index = fragment.index ?? 0;
        const pending = callsByIndex.get(index) ?? { name: '', arguments: '' };
        if (fragment.id) pending.id = fragment.id;
        const nameFragment = coerceText(fragment.function?.name);
        if (nameFragment) {
          pending.name += nameFragment;
          meter.addStreamingToolChars(nameFragment.length);
          meter.maybeEmit(onEvent);
        }
        const argsFragment = coerceText(fragment.function?.arguments);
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
      if (choice?.finish_reason) finishReason = choice.finish_reason;
      if (reasoningBlocks.violation || readOnlyInterrupted || liveHarness.isInterrupted()) break;

      if (chunk.usage) {
        const total = chunk.usage.total_tokens;
        const prompt =
          chunk.usage.prompt_tokens ??
          (typeof total === 'number' && typeof chunk.usage.completion_tokens === 'number'
            ? Math.max(0, total - chunk.usage.completion_tokens)
            : undefined);
        const completion =
          chunk.usage.completion_tokens ??
          (typeof total === 'number' && typeof prompt === 'number'
            ? Math.max(0, total - prompt)
            : undefined);
        sawUsage = {
          promptTokens: prompt ?? (typeof total === 'number' ? total : undefined),
          completionTokens: completion ?? 0,
          totalTokens: total,
          reasoningTokens: chunk.usage.completion_tokens_details?.reasoning_tokens,
          cacheReadTokens:
            chunk.usage.prompt_tokens_details?.cached_tokens ?? chunk.usage.prompt_cache_hit_tokens,
        };
      }
    }

    const nativeTail = flushNativeReasoning(nativeScrub);
    if (nativeTail) {
      turnReasoning += nativeTail;
      meter.addReasoningChars(nativeTail.length);
      reasoningBlocks.push(nativeTail);
    }
    const contentTail = flushThinkingScrub(contentScrub);
    if (contentTail) {
      text += outputGate.emitText(contentTail);
    }
    reasoningBlocks.end();
    if (liveHarness.isTerminated() && !signal?.aborted) {
      meter.flush(onEvent);
      flushUsage();
      onEvent({ type: 'done', finishReason: 'probation_terminated' });
      return;
    }
    if (liveHarness.consumeInterrupt() && !signal?.aborted) {
      const assistantReasoning = turnReasoning || (requiresReasoningContent ? '' : undefined);
      meter.advanceRound({ keepReasoning: Boolean(assistantReasoning) });
      convo.push({
        role: 'assistant',
        content: outputGate.blockedAssistantText(text, '[Interrupted: live harness intervention applied mid-stream]'),
        ...(assistantReasoning !== undefined ? { reasoning_content: assistantReasoning } : {}),
      });
      meter.flush(onEvent);
      continue;
    }
    if (readOnlyInterrupted && !signal?.aborted) {
      readOnlyInterrupted = false;
      const nowReadOnly = isSessionReadOnly(params.sessionId);
      prepared = await prepareTools(settings, buildOpenAiTools, {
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
      const assistantReasoning = turnReasoning || (requiresReasoningContent ? '' : undefined);
      meter.advanceRound({ keepReasoning: Boolean(assistantReasoning) });
      convo.push({
        role: 'assistant',
        content: text.trim() ? text : '[Interrupted: session switched to Read-Only mode mid-stream]',
        ...(assistantReasoning !== undefined ? { reasoning_content: assistantReasoning } : {}),
      });
      meter.addInputChars(LIVE_READ_ONLY_ACTIVATED_NOTICE.length);
      convo.push({ role: 'user', content: LIVE_READ_ONLY_ACTIVATED_NOTICE });
      meter.flush(onEvent);
      continue;
    }
    const intercepted = reasoningBlocks.violation;
    if (intercepted) {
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

    const pendingCalls = [...callsByIndex.values()].filter((call) => call.name);
    const wantsTools = finishReason === 'tool_calls' || pendingCalls.length > 0;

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
        const assistantReasoning = turnReasoning || (requiresReasoningContent ? '' : undefined);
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
          convo.push({ role: 'user', content: wrapUpInstruction(forcedStop, outputGate.isMuted()) });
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
    const assistantReasoning = turnReasoning || (requiresReasoningContent ? '' : undefined);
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
      sanitizedToolCalls.reduce(
        (sum, call) => sum + call.function.name.length + call.function.arguments.length,
        0,
      ),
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

    if (outputGate.isMuted()) {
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
      const text = gated.omitted > 0 ? `${text0}\n\n${IMAGE_OMITTED_NOTE.repeat(gated.omitted)}` : text0;
      convo.push(
        images?.length
          ? {
              role: 'tool',
              tool_call_id: output.id as string,
              content: [
                { type: 'text', text },
                ...images.map((image) => ({ type: 'image_url', image_url: { url: image.dataUrl } })),
              ],
            }
          : { role: 'tool', tool_call_id: output.id as string, content: text },
      );
    }

    if (forcedStop) {
      convo.push({ role: 'user', content: wrapUpInstruction(forcedStop, outputGate.isMuted()) });
    }
    if (compactRequested) {
      flushUsage();
      meter.flush(onEvent);
      onEvent({ type: 'done', finishReason: 'context_compaction' });
      return;
    }
    } catch (error) {
      if (liveHarness.isTerminated() && !signal?.aborted) {
        reasoningBlocks.end();
        meter.flush(onEvent);
        flushUsage();
        onEvent({ type: 'done', finishReason: 'probation_terminated' });
        return;
      }
      if (liveHarness.consumeInterrupt() && !signal?.aborted) {
        reasoningBlocks.end();
        const assistantReasoning = turnReasoning || (requiresReasoningContent ? '' : undefined);
        meter.advanceRound({ keepReasoning: Boolean(assistantReasoning) });
        convo.push({
          role: 'assistant',
          content: outputGate.blockedAssistantText(text, '[Interrupted: live harness intervention applied mid-stream]'),
          ...(assistantReasoning !== undefined ? { reasoning_content: assistantReasoning } : {}),
        });
        meter.flush(onEvent);
        continue;
      }
      if (readOnlyInterrupted && !signal?.aborted) {
        readOnlyInterrupted = false;
        reasoningBlocks.end();
        const nowReadOnly = isSessionReadOnly(params.sessionId);
        prepared = await prepareTools(settings, buildOpenAiTools, {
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
        const assistantReasoning = turnReasoning || (requiresReasoningContent ? '' : undefined);
        meter.advanceRound({ keepReasoning: Boolean(assistantReasoning) });
        convo.push({
          role: 'assistant',
          content: text.trim() ? text : '[Interrupted: session switched to Read-Only mode mid-stream]',
          ...(assistantReasoning !== undefined ? { reasoning_content: assistantReasoning } : {}),
        });
        meter.addInputChars(LIVE_READ_ONLY_ACTIVATED_NOTICE.length);
        convo.push({ role: 'user', content: LIVE_READ_ONLY_ACTIVATED_NOTICE });
        meter.flush(onEvent);
        continue;
      }
      const intercepted = reasoningBlocks.violation;
      if (intercepted) {
        reasoningBlocks.end();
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
      reasoningBlocks.end();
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
