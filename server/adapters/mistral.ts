

import type { ChatMessage } from '../contracts.js';
import { coerceText } from '../textUtil.js';
import { assertOk, iterateSse, type StreamHandler, type StreamParams } from '../sse.js';
import { idle, STREAM_IDLE_MS } from '../liveness.js';
import { resolveSteerPartRefs } from '../attachmentStore.js';
import { drainSteers, steerTextOf, steersToUserParts } from '../steer.js';
import { drainInjections, injectionText } from '../addons/inject.js';
import {
  concludeStreamIntercept,
  createReasoningBlockEmitter,
  createThinkingScrubState,
  flushThinkingScrub,
  modelEffortLadder,
  modelReasons,
  scrubThinkingFragment,
  thinkingActive,
  thinkingSuppressesSampling,
  type ThinkingScrubState,
} from '../reasoning.js';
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
import { buildSystemInstruction, splitContentBlocks } from './openai.js';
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

interface PendingOpenAiCall {
  id?: string;
  name: string;
  arguments: string;
}


function mistralToolCallId(iteration: number, index: number): string {
  const iterPart = Math.max(0, iteration).toString(36).padStart(4, '0').slice(-4);
  const idxPart = Math.max(0, index).toString(36).padStart(4, '0').slice(-4);
  return `c${iterPart}${idxPart}`;
}


function toMistralChunks(
  text: string | null,
  reasoning: string | null,
): Array<Record<string, unknown>> | null {
  const chunks: Array<Record<string, unknown>> = [];
  if (reasoning && reasoning.trim()) {
    chunks.push({ type: 'thinking', thinking: [{ type: 'text', text: reasoning }] });
  }
  if (text !== null && text !== '') {
    chunks.push({ type: 'text', text });
  }
  return chunks.length > 0 ? chunks : null;
}


function mistralWireMessage(
  message: ChatMessage,
  thinking: boolean,
  canReason: boolean,
): Record<string, unknown> {
  const { reasoning_content: reasoningContent, content, ...rest } = message;
  const safeContent =
    content === null ||
    content === undefined ||
    (Array.isArray(content) && content.length === 0)
      ? ''
      : content;
  const normalizedRest = rest.tool_calls?.length
    ? {
        ...rest,
        tool_calls: rest.tool_calls.map((call) => ({
          ...call,
          function: {
            ...call.function,
            arguments: orderToolJsonString(call.function.arguments || '{}'),
          },
        })),
      }
    : rest;

  if (message.role === 'assistant' && typeof safeContent === 'string') {
    const reasoning = typeof reasoningContent === 'string' ? reasoningContent : '';
    if (thinking || (canReason && reasoning.trim() !== '')) {
      return { ...normalizedRest, content: toMistralChunks(safeContent || null, reasoning) ?? safeContent };
    }
    return { ...normalizedRest, content: safeContent };
  }

  return { ...normalizedRest, content: safeContent };
}


function mistralModelReasons(params: StreamParams): boolean {
  if (params.capability) return params.capability.reasoning;
  return modelReasons(params.model, params.providerId);
}

export async function streamMistral(
  params: StreamParams,
  onEvent: StreamHandler,
): Promise<void> {
  const { baseUrl, apiKey, model, messages, settings, signal } = params;

  const systemInstruction = buildSystemInstruction(params);
  const canReason = mistralModelReasons(params);
  const thinking = thinkingActive(settings.thinkingLevel, model, params.providerId);
  const meter: ContextMeter = createContextMeter({
    systemInstruction,
    systemSegments: [],
    toolDefsChars: 0,
    messages,
    replayReasoning: thinking || canReason,
    contextLimit: params.contextLimit,
  });
  const outputGate = createAdapterOutputGate(params, onEvent, meter);
  const buildMistralTools = (tools: CatalogueTool[]) =>
    tools.map((tool) => ({
      type: 'function',
      function: {
        name: tool.wireName,
        description: tool.description ?? '',
        parameters: tool.inputSchema ?? { type: 'object', properties: {} },
      },
    }));
  let lastPreparedReadOnly = isSessionReadOnly(params.sessionId);
  let prepared: PreparedTools = await prepareTools(settings, buildMistralTools, {
    sessionId: params.sessionId,
    readOnly: lastPreparedReadOnly,
  });

  const imageCapable = await imageCapableFor(params.model, params.providerId, params.capability);
  const videoCapable = params.capability?.videoIn === true;
  const effortLadder = modelEffortLadder(model, params.providerId);
  
  const omitSampling = thinkingSuppressesSampling(
    settings.thinkingLevel,
    model,
    params.providerId,
    baseUrl,
  );

  const toWireMessage = (message: ChatMessage): Record<string, unknown> => {
    const wire = mistralWireMessage(message, thinking, canReason);
    if (imageCapable && videoCapable) return wire;
    if (!Array.isArray(wire.content)) return wire;
    let parts = wire.content;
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
    if (notes.length === 0) return wire;
    return {
      ...wire,
      content: [...parts, ...notes.map((noteText) => ({ type: 'text', text: noteText }))],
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
      prepared = await prepareTools(settings, buildMistralTools, {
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
        buildMistralTools,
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

    if (canReason && settings.thinkingLevel === 'off' && effortLadder?.includes('off')) {
      body.reasoning_effort = 'none';
    } else if (thinking && settings.thinkingLevel && settings.thinkingLevel !== 'off') {
      body.reasoning_effort = settings.thinkingLevel;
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

    while (!response.ok && ephemeralClassifier && (response.status === 400 || response.status === 422)) {
      const detail = await response.text().catch(() => '');
      const nextTier = nextClassifierWireTierOnError(classifierWireTier, response.status, detail);
      if (!nextTier) {
        await assertOk(new Response(detail, { status: response.status }), 'Mistral');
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

    await assertOk(response, 'Mistral');
    if (!response.body) throw new Error('Mistral returned an empty stream.');

    const contentScrub = createThinkingScrubState();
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
        };
        error?: { message?: string };
      };

      try {
        chunk = JSON.parse(payload);
      } catch {
        continue;
      }

      if (chunk.error?.message !== undefined) {
        const errorMessage = coerceText(chunk.error.message)?.trim() || 'Mistral stream error.';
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
        turnReasoning += reasoning;
        reasoningBlocks.push(reasoning);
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
        sawUsage = {
          promptTokens: chunk.usage.prompt_tokens,
          completionTokens: chunk.usage.completion_tokens,
          totalTokens: chunk.usage.total_tokens,
          reasoningTokens: chunk.usage.completion_tokens_details?.reasoning_tokens,
          cacheReadTokens: chunk.usage.prompt_tokens_details?.cached_tokens,
        };
      }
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
      const assistantReasoning = turnReasoning.trim();
      meter.advanceRound({ keepReasoning: Boolean((thinking || assistantReasoning !== '') && turnReasoning) });
      const interruptedText = outputGate.blockedAssistantText(text, '[Interrupted: live harness intervention applied mid-stream]');
      convo.push({
        role: 'assistant',
        content:
          thinking || assistantReasoning !== ''
            ? toMistralChunks(interruptedText, turnReasoning || null) ?? interruptedText
            : interruptedText,
      });
      meter.flush(onEvent);
      continue;
    }
    if (readOnlyInterrupted && !signal?.aborted) {
      readOnlyInterrupted = false;
      const nowReadOnly = isSessionReadOnly(params.sessionId);
      prepared = await prepareTools(settings, buildMistralTools, {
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
      const assistantReasoning = turnReasoning.trim();
      meter.advanceRound({ keepReasoning: Boolean((thinking || assistantReasoning !== '') && turnReasoning) });
      const interruptedText = text.trim() ? text : '[Interrupted: session switched to Read-Only mode mid-stream]';
      convo.push({
        role: 'assistant',
        content:
          thinking || assistantReasoning !== ''
            ? toMistralChunks(interruptedText, turnReasoning || null) ?? interruptedText
            : interruptedText,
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
        const assistantReasoning = turnReasoning.trim();
        meter.advanceRound({ keepReasoning: Boolean((thinking || assistantReasoning !== '') && turnReasoning) });
        const blockedText = outputGate.blockedAssistantText(text);
        convo.push({
          role: 'assistant',
          content:
            thinking || assistantReasoning !== ''
              ? toMistralChunks(blockedText || null, turnReasoning || null) ?? blockedText
              : blockedText,
        });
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
      if (!call.id) call.id = mistralToolCallId(iteration, index);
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
    const assistantReasoning = turnReasoning.trim();
    meter.advanceRound({ keepReasoning: Boolean((thinking || assistantReasoning !== '') && turnReasoning) });

    const effectiveToolRoundText = outputGate.toolRoundAssistantText(text);
    const assistantEntry: Record<string, unknown> = {
      role: 'assistant',
      content:
        thinking || assistantReasoning !== ''
          ? toMistralChunks(effectiveToolRoundText || null, turnReasoning || null) ?? effectiveToolRoundText
          : effectiveToolRoundText,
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
        const assistantReasoning = turnReasoning.trim();
        meter.advanceRound({ keepReasoning: Boolean((thinking || assistantReasoning !== '') && turnReasoning) });
        const interruptedText = outputGate.blockedAssistantText(text, '[Interrupted: live harness intervention applied mid-stream]');
        convo.push({
          role: 'assistant',
          content:
            thinking || assistantReasoning !== ''
              ? toMistralChunks(interruptedText, turnReasoning || null) ?? interruptedText
              : interruptedText,
        });
        meter.flush(onEvent);
        continue;
      }
      if (readOnlyInterrupted && !signal?.aborted) {
        readOnlyInterrupted = false;
        reasoningBlocks.end();
        const nowReadOnly = isSessionReadOnly(params.sessionId);
        prepared = await prepareTools(settings, buildMistralTools, {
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
        const assistantReasoning = turnReasoning.trim();
        meter.advanceRound({ keepReasoning: Boolean((thinking || assistantReasoning !== '') && turnReasoning) });
        const interruptedText = text.trim() ? text : '[Interrupted: session switched to Read-Only mode mid-stream]';
        convo.push({
          role: 'assistant',
          content:
            thinking || assistantReasoning !== ''
              ? toMistralChunks(interruptedText, turnReasoning || null) ?? interruptedText
              : interruptedText,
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
