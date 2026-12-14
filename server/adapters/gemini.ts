import type { ChatMessage } from '../contracts.js';
import { parseDataUrl } from '../contracts.js';
import {
  concludeStreamIntercept,
  createReasoningBlockEmitter,
  createThinkingScrubState,
  flushNativeReasoning,
  flushThinkingScrub,
  geminiThinkingBudget,
  scrubThinkingFragment,
} from '../reasoning.js';
import { coerceText } from '../textUtil.js';
import { assertOk, iterateSse, UpstreamError, type StreamHandler, type StreamParams } from '../sse.js';
import { idle, STREAM_IDLE_MS } from '../liveness.js';
import { resolveSteerPartRefs } from '../attachmentStore.js';
import { drainSteers, steerTextOf, steersToUserParts } from '../steer.js';
import { drainInjections, injectionText } from '../addons/inject.js';
import { gateToolImages, imageCapableFor, separateImageParts, IMAGE_OMITTED_NOTE } from './visionGate.js';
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
} from '../mcp/loop.js';
import { createContextMeter, createTurnUsageAccumulator, type ContextMeter, type RoundUsageInput } from '../mcp/contextMeter.js';
import { ToolBuildTracker } from './toolCallProgress.js';
import { createAdapterOutputGate, createLiveHarnessMonitor } from './muteOutput.js';
import {
  buildGeminiWireContentsWithClassifier,
  takeEphemeralClassifierInjection,
} from '../classifier.js';
import { geminiToolName, toGeminiDeclaration, toGeminiDeclarationLegacy } from './geminiSchema.js';
import {
  extractPrimaryToolError,
  orderToolJsonValue,
  sanitizeToolArgsObjectForModelHistory,
} from '../../shared/toolWire.js';
import { isSessionReadOnly, onSessionReadOnlyChange } from '../agents/harness-state.js';
import { LIVE_READ_ONLY_ACTIVATED_NOTICE, LIVE_READ_ONLY_RELEASED_NOTICE } from '../agents/systemPrompt.js';


type GeminiRequestPart =
  | { text: string }
  | { inline_data: { mime_type: string; data: string } }
  | {
      functionCall: { name: string; args?: Record<string, unknown>; id?: string };
      
      thoughtSignature?: string;
    }
  | { functionResponse: { name: string; response: Record<string, unknown>; id?: string } };


function usesThinkingLevel(model: string): boolean {
  return /gemini-(?:[3-9]|\d{2})(?:[.-]|$)/i.test(model) || /gemini-4/i.test(model);
}


const THINKING_LEVEL_WIRE: ReadonlyArray<
  [StreamParams['settings']['thinkingLevel'], string]
> = [
  ['minimal', 'MINIMAL'],
  ['low', 'LOW'],
  ['medium', 'MEDIUM'],
  ['high', 'HIGH'],
];


const CANONICAL: readonly StreamParams['settings']['thinkingLevel'][] = [
  'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max',
];


function thinkingConfigFor(
  level: StreamParams['settings']['thinkingLevel'],
  model: string,
  baseUrl: string,
): Record<string, unknown> {
  if (!usesThinkingLevel(model)) {
    const budget = geminiThinkingBudget(level, model, baseUrl);
    return budget === 0
      ? { thinkingBudget: 0 }
      : { thinkingBudget: budget, includeThoughts: true };
  }
  const target = CANONICAL.indexOf(level);
  const resolved = THINKING_LEVEL_WIRE.reduce((best, entry) => {
    const distance = Math.abs(CANONICAL.indexOf(entry[0]) - target);
    const bestDistance = Math.abs(CANONICAL.indexOf(best[0]) - target);
    return distance < bestDistance ? entry : best;
  });
  return level === 'off'
    ? { thinkingLevel: resolved[1] }
    : { thinkingLevel: resolved[1], includeThoughts: true };
}



function toGeminiParts(content: ChatMessage['content']): GeminiRequestPart[] {
  if (content === null) return [{ text: '' }];
  if (typeof content === 'string') return [{ text: content }];
  const parts: GeminiRequestPart[] = [];
  const pushMedia = (
    part:
      | { type: 'image_url'; image_url: { url: string } }
      | { type: 'video_url'; video_url: { url: string } }
      | { type: 'file'; file: { filename: string; file_data: string } },
    name: string,
  ): void => {
    const dataUrl = part.type === 'image_url'
      ? part.image_url.url
      : part.type === 'video_url'
        ? part.video_url.url
        : part.file.file_data;
    const media = parseDataUrl(dataUrl);
    if (media) {
      parts.push({ inline_data: { mime_type: media.mime, data: media.data } });
    } else {
      parts.push({ text: `[Attachment could not be decoded: ${name}]` });
    }
  };
  for (const part of content) {
    if (part.type === 'text') {
      if (part.text) parts.push({ text: part.text });
    } else if (part.type === 'image_url') {
      pushMedia(part, 'image');
    } else if (part.type === 'video_url') {
      pushMedia(part, 'video');
    } else {
      pushMedia(part, part.file.filename);
    }
  }
  return parts.length > 0 ? parts : [{ text: '' }];
}


export async function streamGemini(params: StreamParams, onEvent: StreamHandler): Promise<void> {
  const { baseUrl, apiKey, model, messages, settings, signal } = params;
  const base = baseUrl.replace(/\/+$/, '');
  
  const meter: ContextMeter = createContextMeter({
    systemInstruction: settings.systemInstruction ?? '',
    systemSegments: params.harnessInjections.map((injection) => injection.content),
    toolDefsChars: 0,
    messages,
    contextLimit: params.contextLimit,
  });
  const outputGate = createAdapterOutputGate(params, onEvent, meter);

  
  let catalogue: CatalogueTool[] = [];
  let losslessDeclarations = true;
  
  const declToWire = new Map<string, string>();
  const buildGeminiTools = (tools: CatalogueTool[]) => {
    catalogue = tools;
    declToWire.clear();
    for (const tool of tools) declToWire.set(geminiToolName(tool.wireName), tool.wireName);
    return { functionDeclarations: tools.map(toGeminiDeclaration) };
  };
  let lastPreparedReadOnly = isSessionReadOnly(params.sessionId);
  let prepared = await prepareTools(settings, buildGeminiTools, {
    sessionId: params.sessionId,
    readOnly: lastPreparedReadOnly,
  });
  const legacyDefs = (): unknown => ({
    functionDeclarations: catalogue.map(toGeminiDeclarationLegacy),
  });

  const convo: Array<{ role: 'user' | 'model'; parts: GeminiRequestPart[] }> = [];
  
  const wireNameById = new Map<string, string>();
  for (const message of messages) {
    for (const call of message.tool_calls ?? []) wireNameById.set(call.id, call.function.name);
  }
  const imageCapable = await imageCapableFor(params.model, params.providerId, params.capability);
  const stripImages = (content: ChatMessage['content']): ChatMessage['content'] => {
    if (imageCapable || !Array.isArray(content)) return content;
    const { kept, dropped } = separateImageParts(content);
    return dropped === 0 ? content : [...kept, { type: 'text' as const, text: IMAGE_OMITTED_NOTE.repeat(dropped) }];
  };
  for (const message of messages) {
    if (message.role === 'tool') {
      const raw = typeof message.content === 'string' ? message.content : '';
      const droppedImages = !raw && Array.isArray(message.content)
        ? message.content.filter((part) => part.type === 'image_url').length
        : 0;
      const text = droppedImages > 0
        ? `${raw}\n\n[image part dropped: ${droppedImages} inline image(s) — the Gemini functionResponse transport cannot carry images.]`.trim()
        : raw;
      const name = message.name ?? wireNameById.get(message.tool_call_id ?? '') ?? 'tool';
      convo.push({
        role: 'user',
        parts: [
          { functionResponse: { name, response: { result: text }, id: message.tool_call_id } },
        ],
      });
      continue;
    }
    const parts = toGeminiParts(stripImages(message.content));
    if (message.role === 'assistant' && message.tool_calls?.length) {
      const all = [...parts];
      for (const call of message.tool_calls) {
        const args = sanitizeToolArgsObjectForModelHistory(call.function.arguments || '{}', true);
        all.push({ functionCall: { name: call.function.name, args, id: call.id } });
      }
      convo.push({ role: 'model', parts: all });
      continue;
    }
    convo.push({
      role: message.role === 'assistant' ? 'model' : 'user',
      parts,
    });
  }

  const guard = createLoopGuard(params.contextLimit, params.compactGuard);
  let forcedStop: LoopStopReason | null = null;
  
  let compactRequested = false;
  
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

  const appendGeminiUserNotice = (notice: string): void => {
    meter.addInputChars(notice.length);
    const last = convo[convo.length - 1];
    if (last && last.role === 'user') {
      last.parts.push({ text: notice });
      return;
    }
    convo.push({ role: 'user', parts: [{ text: notice }] });
  };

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
      prepared = await prepareTools(settings, buildGeminiTools, {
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
        appendGeminiUserNotice(notice);
      }
    } else {
      prepared = await syncToolsBucketIfChanged(
        prepared,
        settings,
        buildGeminiTools,
        { sessionId: params.sessionId, readOnly: liveReadOnly },
        (chars) => onEvent({ type: 'context_tools', chars }),
      );
    }
    const muteNotice = outputGate.pollLiveNotice();
    if (muteNotice) appendGeminiUserNotice(muteNotice);
    const ephemeralClassifier = takeEphemeralClassifierInjection({
      injection: reasoningBlocks.consumeClassifierInjection(),
      isCompaction: params.isCompaction === true,
      onEvent,
    });
    readOnlyInterrupted = false;
    outputGate.resetRound();
    let roundText = '';
    const streamIdle = idle(signal, STREAM_IDLE_MS, 'STREAM_IDLE');
    activeStreamIdle = streamIdle;
    try {
    const frozenNow = liveHarness.isFrozen();
    const useTools = prepared.count > 0 && (!forcedStop || outputGate.isMuted() || frozenNow);

    const generationConfig: Record<string, unknown> = {
      ...(settings.temperatureEnabled !== false ? { temperature: settings.temperature } : {}),
      ...(settings.topPEnabled !== false ? { topP: settings.topP } : {}),
      ...(settings.maxOutputTokensEnabled !== false &&
      typeof settings.maxOutputTokens === 'number' &&
      settings.maxOutputTokens > 0
        ? { maxOutputTokens: settings.maxOutputTokens }
        : {}),
    };

    generationConfig.thinkingConfig = thinkingConfigFor(settings.thinkingLevel, params.model, params.baseUrl);

    if (settings.structuredOutputs && !useTools) {
      generationConfig.responseMimeType = 'application/json';
    }

    const body: Record<string, unknown> = {
      contents: buildGeminiWireContentsWithClassifier(convo, ephemeralClassifier),
      generationConfig,
      ...(prepared.defs && useTools
        ? {
            tools: losslessDeclarations ? prepared.defs : legacyDefs(),
            ...(frozenNow && !choiceMade
              ? { toolConfig: { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['agent__harness_choice'] } } }
              : outputGate.shouldForceTool()
                ? { toolConfig: { functionCallingConfig: { mode: 'ANY' } } }
                : {}),
          }
        : {}),
    };

    const systemText = [
      settings.systemInstruction?.trim() ?? '',
      ...params.harnessInjections.map((injection) => injection.content),
    ]
      .filter(Boolean)
      .join('\n\n');
    if (systemText) body.systemInstruction = { parts: [{ text: systemText }] };

    let response: Response;
    try {
      response = await fetch(
        `${base}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`,
        {
          method: 'POST',
          signal: streamIdle.signal,
          headers: {
            'Content-Type': 'application/json',
            ...(apiKey ? { 'x-goog-api-key': apiKey } : {}),
          },
          body: JSON.stringify(body),
        },
      );
      await assertOk(response, 'Gemini');
    } catch (error) {
      const schemaRejection =
        error instanceof UpstreamError &&
        error.status === 400 &&
        /parametersJsonSchema|Unknown name|Invalid JSON payload/i.test(error.message);
      if (schemaRejection && losslessDeclarations && catalogue.length > 0) {
        losslessDeclarations = false;
        continue;
      }
      throw error;
    }
    if (!response.body) throw new Error('Gemini returned an empty stream.');

    interface GeminiPart {
      text?: string;
      thought?: boolean;
      functionCall?: { name: string; args?: Record<string, unknown>; id?: string };
      thoughtSignature?: string;
    }
    interface GeminiChunk {
      candidates?: Array<{
        content?: { parts?: GeminiPart[] };
        finishReason?: string;
      }>;
      usageMetadata?: {
        promptTokenCount?: number;
        candidatesTokenCount?: number;
        totalTokenCount?: number;
        cachedContentTokenCount?: number;
        thoughtsTokenCount?: number;
      };
      promptFeedback?: { blockReason?: string };
    }

    let finishReason: string | undefined;
    const calls: Array<{
      id: string;
      name: string;
      args: Record<string, unknown>;
      signature?: string;
    }> = [];
    let usage: GeminiChunk['usageMetadata'] | undefined;
    const contentScrub = createThinkingScrubState();
    
    const nativeScrub = createThinkingScrubState('native');
    const buildTracker = new ToolBuildTracker();

    for await (const payload of iterateSse(response.body, () => streamIdle.reset())) {
      let chunk: GeminiChunk;
      try {
        chunk = JSON.parse(payload) as GeminiChunk;
      } catch {
        continue;
      }

      if (chunk.promptFeedback?.blockReason !== undefined) {
        const reason = coerceText(chunk.promptFeedback.blockReason) ?? 'unknown reason';
        flushUsage();
        onEvent({
          type: 'error',
          message: `Gemini blocked the prompt (${reason}).`,
        });
        return;
      }

      const candidate = chunk.candidates?.[0];
      for (const part of candidate?.content?.parts ?? []) {
        if (part.functionCall) {
          reasoningBlocks.end();
          const declared = coerceText(part.functionCall.name) ?? part.functionCall.name;
          const name = declToWire.get(declared) ?? declared;
          const callIndex = calls.length;
          const argsObj = part.functionCall.args ?? {};
          calls.push({
            id: part.functionCall.id ?? `${name}_${callIndex}`,
            name,
            args: argsObj,
            ...(part.thoughtSignature ? { signature: part.thoughtSignature } : {}),
          });
          const argsJson = Object.keys(argsObj).length > 0 ? JSON.stringify(argsObj) : '';
          meter.addStreamingToolChars(name.length + argsJson.length);
          meter.maybeEmit(onEvent);
          buildTracker.ingest(callIndex, name, argsJson);
          buildTracker.maybeEmit(onEvent, true);
          continue;
        }
        if (part.text === undefined) continue;
        const textDelta = coerceText(part.text);
        if (textDelta === null || textDelta === '') continue;
        if (part.thought) {
          meter.addReasoningChars(textDelta.length);
          meter.maybeEmit(onEvent);
          const routed = scrubThinkingFragment(textDelta, nativeScrub);
          if (routed.reasoning) reasoningBlocks.push(routed.reasoning);
          continue;
        }
        reasoningBlocks.end();
        const scrubbed = scrubThinkingFragment(textDelta, contentScrub);
        if (scrubbed.reasoning) {
          reasoningBlocks.push(scrubbed.reasoning);
          meter.addReasoningChars(scrubbed.reasoning.length);
          meter.maybeEmit(onEvent);
        }
        if (scrubbed.text) {
          roundText += outputGate.emitText(scrubbed.text, { maybeEmitMeter: true });
        }
      }

      if (chunk.usageMetadata) {
        usage = chunk.usageMetadata;
      }
      if (candidate?.finishReason) finishReason = candidate.finishReason;
      if (reasoningBlocks.violation || readOnlyInterrupted || liveHarness.isInterrupted()) break;
    }

    const nativeTail = flushNativeReasoning(nativeScrub);
    if (nativeTail) {
      meter.addReasoningChars(nativeTail.length);
      reasoningBlocks.push(nativeTail);
    }
    reasoningBlocks.end();
    if (liveHarness.isTerminated() && !signal?.aborted) {
      meter.flush(onEvent);
      flushUsage();
      onEvent({ type: 'done', finishReason: 'probation_terminated' });
      return;
    }
    if (liveHarness.consumeInterrupt() && !signal?.aborted) {
      meter.advanceRound({ keepReasoning: false });
      convo.push({
        role: 'model',
        parts: [{ text: outputGate.blockedAssistantText(roundText, '[Interrupted: live harness intervention applied mid-stream]') }],
      });
      meter.flush(onEvent);
      continue;
    }
    if (readOnlyInterrupted && !signal?.aborted) {
      readOnlyInterrupted = false;
      const nowReadOnly = isSessionReadOnly(params.sessionId);
      prepared = await prepareTools(settings, buildGeminiTools, {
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
      meter.advanceRound({ keepReasoning: false });
      convo.push({
        role: 'model',
        parts: [{ text: roundText.trim() ? roundText : '[Interrupted: session switched to Read-Only mode mid-stream]' }],
      });
      appendGeminiUserNotice(LIVE_READ_ONLY_ACTIVATED_NOTICE);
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
    const contentTail = flushThinkingScrub(contentScrub);
    if (contentTail) {
      roundText += outputGate.emitText(contentTail);
    }

    const roundUsage: RoundUsageInput | undefined = usage
      ? (() => {
          const promptTokens = usage.promptTokenCount;
          const thoughts = usage.thoughtsTokenCount ?? 0;
          const candidates = usage.candidatesTokenCount ?? 0;
          const total = usage.totalTokenCount;
          // On Gemini thinking models, totalTokenCount = prompt + candidates + thoughts when thoughts are billed separately.
          const separateThoughts =
            thoughts > 0 &&
            typeof total === 'number' &&
            typeof promptTokens === 'number' &&
            total >= promptTokens + candidates + thoughts;
          return {
            promptTokens,
            completionTokens: separateThoughts ? candidates + thoughts : candidates,
            totalTokens: total,
            cacheReadTokens: usage.cachedContentTokenCount,
            reasoningTokens: thoughts > 0 ? thoughts : undefined,
          };
        })()
      : undefined;

    if (calls.length === 0) {
      const gateBlock =
        useTools && !signal?.aborted ? completionGate.evaluateStop(finishReason) : null;
      if (gateBlock) {
        outputGate.onGateBlock({ iteration, finishReason, discardedText: roundText, gateBlock });
        if (roundUsage) {
          guard.record([`__turn_gate__:${gateBlock.reason}`], roundUsage, 0);
          meter.recordUsage(roundUsage);
          usageAcc.record(roundUsage);
          onEvent({ type: 'context_telemetry', ...guard.telemetry() });
        } else {
          guard.record([`__turn_gate__:${gateBlock.reason}`], undefined, 0);
        }
        meter.advanceRound({ keepReasoning: false });
        convo.push({
          role: 'model',
          parts: [{ text: outputGate.blockedAssistantText(roundText, '(attempted to stop)') }],
        });
        meter.addInputChars(gateBlock.prompt.length);
        convo.push({ role: 'user', parts: [{ text: gateBlock.prompt }] });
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
          convo.push({ role: 'user', parts: [{ text: wrapUpInstruction(forcedStop, outputGate.isMuted()) }] });
        }
        meter.flush(onEvent);
        continue;
      }
      if (roundUsage) {
        guard.record([], roundUsage, 0);
        meter.recordUsage(roundUsage);
        usageAcc.record(roundUsage);
        onEvent({ type: 'context_telemetry', ...guard.telemetry() });
      }
      meter.flush(onEvent);
      flushUsage();
      onEvent({ type: 'done', finishReason: forcedStop ?? (finishReason ?? 'stop') });
      return;
    }

    if (roundUsage) {
      meter.recordUsage(roundUsage);
      usageAcc.record(roundUsage);
    }
    meter.advanceRound({ keepReasoning: false });

    outputGate.onToolCallRound();
    const modelParts: GeminiRequestPart[] = [];
    convo.push({ role: 'model', parts: modelParts });

    if (signal?.aborted) {
      meter.flush(onEvent);
      flushUsage();
      onEvent({ type: 'done', finishReason: 'aborted' });
      return;
    }

    freeze.lastReasoning = reasoningBlocks.lastBlockText;
    const executed = await executeCalls(
      calls.map((call) => ({
        id: call.id,
        wireName: call.name,
        rawArgs: JSON.stringify(orderToolJsonValue(call.args ?? {})),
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
    for (const call of calls) {
      const outcome = outcomeById.get(call.id);
      const sanitizedArgs = sanitizeToolArgsObjectForModelHistory(
        JSON.stringify(call.args ?? {}),
        outcome?.ok,
        outcome?.errorCode,
      );
      modelParts.push({
        functionCall: { name: geminiToolName(call.name), args: sanitizedArgs, id: call.id },
        ...(call.signature ? { thoughtSignature: call.signature } : {}),
      });
    }
    meter.addCompletionToolChars(
      modelParts.reduce(
        (sum, part) =>
          'functionCall' in part
            ? sum + part.functionCall.name.length + JSON.stringify(part.functionCall.args ?? {}).length
            : sum,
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
    const modelToolTexts = executed.followUp.map((output) =>
      output.ok === false
        ? extractPrimaryToolError(output.text as string, output.errorCode as string | undefined)
        : (output.text as string),
    );

    const responseParts: GeminiRequestPart[] = executed.followUp.map((output, idx) => {
      const gated = gateToolImages(
        output.images as Array<{ mime: string }> | undefined,
        imageCapable,
      );
      const baseText = modelToolTexts[idx] ?? '';
      const text = gated.omitted > 0
        ? `${baseText}\n\n[image part dropped: ${gated.omitted} inline image(s) — the Gemini functionResponse transport cannot carry images. The image lives in the conversation record; text-only fallback applies.]`
        : baseText;
      return {
        functionResponse: {
          name: geminiToolName(output.wireName as string),
          response: output.ok === false ? { error: text } : { result: text },
          id: output.id as string,
        },
      };
    });

    guard.record(
      calls.map((call) => toolCallSignature(call.name, JSON.stringify(call.args ?? {}))),
      roundUsage,
      0,
      executed.followUp.map((output) => ({
        wireName: output.wireName as string,
        errorCode: output.errorCode as string | undefined,
      })),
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

    if (forcedStop) {
      responseParts.push({ text: wrapUpInstruction(forcedStop, outputGate.isMuted()) });
    }

    const steered = drainSteers(params.sessionId);
    for (const entry of steered) onEvent({ type: 'steer', id: entry.id, text: steerTextOf(entry), parts: entry.parts });
    const steerParts = steersToUserParts(steered);
    resolveSteerPartRefs(steerParts);
    if (steered.length > 0) {
      const steerGeminiParts = toGeminiParts(steerParts);
      meter.addInputChars(JSON.stringify(steerGeminiParts).length);
      responseParts.push(...steerGeminiParts);
    }

    const injections = drainInjections(params.sessionId ?? undefined);
    for (const entry of injections) {
      onEvent({ type: 'steer', id: `addon-inject-${entry.id}`, text: `[${entry.addonId}] ${injectionText(entry)}` });
      const notice = `System notice from the ${entry.addonId} addon:\n${injectionText(entry)}`;
      meter.addInputChars(notice.length);
      responseParts.push({ text: notice });
    }

    convo.push({ role: 'user', parts: responseParts });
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
        meter.advanceRound({ keepReasoning: false });
        convo.push({
          role: 'model',
          parts: [{ text: outputGate.blockedAssistantText(roundText, '[Interrupted: live harness intervention applied mid-stream]') }],
        });
        meter.flush(onEvent);
        continue;
      }
      if (readOnlyInterrupted && !signal?.aborted) {
        readOnlyInterrupted = false;
        reasoningBlocks.end();
        const nowReadOnly = isSessionReadOnly(params.sessionId);
        prepared = await prepareTools(settings, buildGeminiTools, {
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
        meter.advanceRound({ keepReasoning: false });
        convo.push({
          role: 'model',
          parts: [{ text: roundText.trim() ? roundText : '[Interrupted: session switched to Read-Only mode mid-stream]' }],
        });
        appendGeminiUserNotice(LIVE_READ_ONLY_ACTIVATED_NOTICE);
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
