import type { ChatMessage } from '../contracts.js';
import { parseDataUrl } from '../contracts.js';
import {
  anthropicThinkingBudget,
  anthropicMaxOutput,
  concludeStreamIntercept,
  createReasoningBlockEmitter,
  createThinkingScrubState,
  flushNativeReasoning,
  flushThinkingScrub,
  scrubThinkingFragment,
} from '../reasoning.js';
import { coerceText } from '../textUtil.js';
import { assertOk, iterateSse, type StreamHandler, type StreamParams } from '../sse.js';
import { idle, STREAM_IDLE_MS } from '../liveness.js';
import { resolveSteerPartRefs } from '../attachmentStore.js';
import { drainSteers, steerTextOf, steersToUserParts } from '../steer.js';
import { drainInjections, injectionText } from '../addons/inject.js';
import { buildSystemSegments } from './openai.js';
import { gateToolImages, imageCapableFor, separateImageParts, IMAGE_OMITTED_NOTE } from './visionGate.js';
import { ToolBuildTracker } from './toolCallProgress.js';
import {
  createLoopGuard,
  createTurnCompletionGate,
  executeCalls,
  prepareTools,
  toolCallSignature,
  wrapUpInstruction,
  type CatalogueTool,
  type LoopStopReason,
} from '../mcp/loop.js';
import {
  extractPrimaryToolError,
  sanitizeToolArgsObjectForModelHistory,
} from '../../shared/toolWire.js';
import { createContextMeter, createTurnUsageAccumulator, type ContextMeter, type RoundUsageInput } from '../mcp/contextMeter.js';
import { isSessionReadOnly, onSessionReadOnlyChange } from '../agents/harness-state.js';
import { LIVE_READ_ONLY_ACTIVATED_NOTICE, LIVE_READ_ONLY_RELEASED_NOTICE } from '../agents/systemPrompt.js';


type CacheControl = { type: 'ephemeral' };


type AnthropicBlock =
  | { type: 'text'; text: string; cache_control?: CacheControl }
  | { type: 'image'; source: { type: 'base64'; media_type: string; data: string }; cache_control?: CacheControl }
  | { type: 'document'; source: { type: 'base64'; media_type: string; data: string }; cache_control?: CacheControl }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
  | {
      type: 'tool_result';
      tool_use_id: string;
      
      content: string | Array<AnthropicBlock>;
      is_error?: boolean;
      cache_control?: CacheControl;
    };


function toolResultBlocks(parts: Exclude<ChatMessage['content'], string | null>): AnthropicBlock[] {
  const blocks: AnthropicBlock[] = [];
  for (const part of parts) {
    if (part.type === 'text') {
      if (part.text) blocks.push({ type: 'text', text: part.text });
      continue;
    }
    if (part.type === 'image_url') {
      const media = parseDataUrl(part.image_url.url);
      if (media) blocks.push({ type: 'image', source: { type: 'base64', media_type: media.mime, data: media.data } });
    }
  }
  return blocks;
}


function toAnthropicContent(content: ChatMessage['content']): string | AnthropicBlock[] {
  if (content === null) return '';
  if (typeof content === 'string') return content;
  const blocks: AnthropicBlock[] = [];
  for (const part of content) {
    if (part.type === 'text') {
      if (part.text) blocks.push({ type: 'text', text: part.text });
      continue;
    }
    if (part.type === 'video_url') {
      blocks.push({ type: 'text', text: '[Attachment not readable by this provider: video]' });
      continue;
    }
    const dataUrl = part.type === 'image_url' ? part.image_url.url : part.file.file_data;
    const name = part.type === 'file' ? part.file.filename : 'image';
    const media = parseDataUrl(dataUrl);
    if (!media) continue;
    if (media.mime.startsWith('image/')) {
      blocks.push({ type: 'image', source: { type: 'base64', media_type: media.mime, data: media.data } });
    } else if (media.mime === 'application/pdf') {
      blocks.push({ type: 'document', source: { type: 'base64', media_type: media.mime, data: media.data } });
    } else {
      blocks.push({ type: 'text', text: `[Attachment not readable by this provider: ${name}]` });
    }
  }
  return blocks.length > 0 ? blocks : '';
}


let cacheControlSupported = process.env.MORIKO_DISABLE_PROMPT_CACHE !== '1';


const MESSAGE_CACHE_BREAKPOINTS = 2;

function systemBlocks(
  params: StreamParams,
  cache: boolean,
): string | AnthropicBlock[] | undefined {
  const { stable, volatile } = buildSystemSegments(params);
  if (!stable && !volatile) return undefined;
  if (!cache || !stable) return [stable, volatile].filter(Boolean).join('\n\n');
  const blocks: AnthropicBlock[] = [
    { type: 'text', text: stable, cache_control: { type: 'ephemeral' } },
  ];
  if (volatile) blocks.push({ type: 'text', text: volatile });
  return blocks;
}


function clearMessageCache(
  convo: Array<{ role: 'user' | 'assistant'; content: string | AnthropicBlock[] }>,
): void {
  for (const message of convo) {
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if ('cache_control' in block) delete block.cache_control;
    }
  }
}


function markMessageCache(
  convo: Array<{ role: 'user' | 'assistant'; content: string | AnthropicBlock[] }>,
): void {
  let marked = 0;
  for (let index = convo.length - 1; index >= 0 && marked < MESSAGE_CACHE_BREAKPOINTS; index -= 1) {
    const message = convo[index];
    if (typeof message.content === 'string') {
      if (!message.content.trim()) continue;
      message.content = [
        { type: 'text', text: message.content, cache_control: { type: 'ephemeral' } },
      ];
      marked += 1;
      continue;
    }
    const last = message.content[message.content.length - 1];
    if (!last || last.type === 'tool_use') continue;
    last.cache_control = { type: 'ephemeral' };
    marked += 1;
  }
}


function thinkingConfig(
  level: StreamParams['settings']['thinkingLevel'],
  model: string,
  baseUrl: string,
): { type: 'enabled'; budget_tokens: number } | undefined {
  const budget = anthropicThinkingBudget(level, model, baseUrl);
  return budget === undefined ? undefined : { type: 'enabled', budget_tokens: budget };
}


export async function streamAnthropic(params: StreamParams, onEvent: StreamHandler): Promise<void> {
  const { baseUrl, apiKey, model, messages, settings, signal } = params;
  const thinking = thinkingConfig(settings.thinkingLevel, model, baseUrl);
  
  const meter: ContextMeter = createContextMeter({
    systemInstruction: '',
    systemSegments: [],
    toolDefsChars: 0,
    messages,
    contextLimit: params.contextLimit,
  });
  {
    const { stable, volatile } = buildSystemSegments(params);
    meter.addSystemSegments([stable, volatile].filter(Boolean).join('\n\n'));
  }
  meter.repriceToolMessages(messages.filter((message) => message.role === 'tool').length);

  const buildAnthropicTools = (tools: CatalogueTool[]) =>
    tools.map((tool) => ({
      name: tool.wireName,
      description: tool.description ?? '',
      input_schema: tool.inputSchema ?? { type: 'object', properties: {} },
      ...(tool.strict ? { strict: true } : {}),
    }));
  let strictActive = params.strictTools === true;
  let lastPreparedReadOnly = isSessionReadOnly(params.sessionId);
  let prepared = await prepareTools(settings, buildAnthropicTools, {
    strictTools: strictActive,
    sessionId: params.sessionId,
    readOnly: lastPreparedReadOnly,
  });

  const convo: Array<{ role: 'user' | 'assistant'; content: string | AnthropicBlock[] }> = [];
  const imageCapable = await imageCapableFor(params.model, params.providerId, params.capability);
  for (const message of messages) {
    if (message.role === 'tool') {
      const gated = gateToolImages(
        !imageCapable && Array.isArray(message.content)
          ? (message.content.filter((part) => part.type === 'image_url') as Array<{ type: 'image_url'; image_url: { url: string } }>).map((part) => {
              const media = parseDataUrl(part.image_url.url);
              return { mime: media?.mime ?? 'image/png', dataUrl: part.image_url.url };
            })
          : undefined,
        imageCapable,
      );
      const strippedContent =
        !imageCapable && Array.isArray(message.content) && gated.omitted > 0
          ? [
              ...message.content.filter((part) => part.type !== 'image_url'),
              { type: 'text' as const, text: IMAGE_OMITTED_NOTE.repeat(gated.omitted) },
            ]
          : message.content;
      const toolBlocks: AnthropicBlock[] = [
        {
          type: 'tool_result',
          tool_use_id: message.tool_call_id ?? '',
          content:
            typeof strippedContent === 'string'
              ? strippedContent
              : Array.isArray(strippedContent)
                ? toolResultBlocks(strippedContent)
                : '',
          is_error: false,
        },
      ];
      convo.push({ role: 'user', content: toolBlocks });
      continue;
    }
    const content = !imageCapable && Array.isArray(message.content)
      ? (() => {
          const { kept, dropped } = separateImageParts(message.content);
          return dropped === 0
            ? message.content
            : [...kept, { type: 'text' as const, text: IMAGE_OMITTED_NOTE.repeat(dropped) }];
        })()
      : message.content;
    const base = toAnthropicContent(content);
    if (message.role === 'assistant' && message.tool_calls?.length) {
      const blocks: AnthropicBlock[] = [];
      if (typeof base === 'string') {
        if (base.trim()) blocks.push({ type: 'text', text: base });
      } else {
        blocks.push(...base);
      }
      for (const call of message.tool_calls) {
        const input = sanitizeToolArgsObjectForModelHistory(call.function.arguments || '{}', true);
        blocks.push({ type: 'tool_use', id: call.id, name: call.function.name, input });
      }
      convo.push({ role: 'assistant', content: blocks });
      continue;
    }
    convo.push({ role: message.role, content: base });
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
    meter.addToolChars(defsChars);
  }
  meter.flush(onEvent);

  
  const usageAcc = createTurnUsageAccumulator();
  const flushUsage = (): void => {
    usageAcc.flush(onEvent, meter);
  };

  const frozen = params.settings.trust?.outputFrozen === true;
  let choiceMade = false;
  
  const freeze = {
    continueCount: params.settings.trust?.continueCount ?? 0,
    continueSeized: params.settings.trust?.continueSeized === true,
    lastReasoning: '',
  };
  const completionGate = createTurnCompletionGate({
    enabled:
      params.reviewGateEnabled ??
      Boolean(params.sessionId && settings.agentMode === true && !frozen && (settings.enforcement?.level ?? 0) < 2),
    sessionId: params.sessionId,
  });

  
  const post = (payload: Record<string, unknown>, fetchSignal: AbortSignal): Promise<Response> =>
    fetch(`${baseUrl.replace(/\/+$/, '')}/messages`, {
      method: 'POST',
      signal: fetchSignal,
      headers: {
        'Content-Type': 'application/json',
        'anthropic-version': '2023-06-01',
        ...(apiKey ? { 'x-api-key': apiKey } : {}),
      },
      body: JSON.stringify(payload),
    });

  const appendAnthropicUserNotice = (notice: string): void => {
    meter.addInputChars(notice.length);
    const last = convo[convo.length - 1];
    if (last && last.role === 'user') {
      if (typeof last.content === 'string') {
        last.content = `${last.content}\n\n${notice}`;
      } else {
        last.content.push({ type: 'text', text: notice });
      }
      return;
    }
    convo.push({ role: 'user', content: notice });
  };

  try {
  for (;;) {
    if (signal?.aborted) {
      meter.flush(onEvent);
      flushUsage();
      onEvent({ type: 'done', finishReason: 'aborted' });
      return;
    }
    const liveReadOnly = isSessionReadOnly(params.sessionId);
    if (liveReadOnly !== lastPreparedReadOnly) {
      prepared = await prepareTools(settings, buildAnthropicTools, {
        strictTools: strictActive,
        sessionId: params.sessionId,
        readOnly: liveReadOnly,
      });
      lastPreparedReadOnly = liveReadOnly;
      const defsChars = prepared.count > 0 && prepared.defs ? JSON.stringify(prepared.defs).length : 0;
      onEvent({ type: 'context_tools', chars: defsChars });
      const notice = liveReadOnly ? LIVE_READ_ONLY_ACTIVATED_NOTICE : LIVE_READ_ONLY_RELEASED_NOTICE;
      onEvent({
        type: 'harness_injection',
        id: liveReadOnly ? 'read-only-mode-live' : 'read-only-mode-released',
        title: liveReadOnly ? 'System prompt · READ-ONLY MODE (LIVE)' : 'System prompt · WRITE/EDIT RESTORED',
        content: notice,
      });
      appendAnthropicUserNotice(notice);
    }
    readOnlyInterrupted = false;
    let text = '';
    const streamIdle = idle(signal, STREAM_IDLE_MS, 'STREAM_IDLE');
    activeStreamIdle = streamIdle;
    try {
    const useTools = prepared.count > 0 && !forcedStop;

    const buildBody = (cache: boolean): Record<string, unknown> => {
      clearMessageCache(convo);
      if (cache) markMessageCache(convo);
      const system = systemBlocks(params, cache);
      const body: Record<string, unknown> = {
        model,
        stream: true,
        max_tokens: settings.maxOutputTokens ?? anthropicMaxOutput(model),
        messages: convo,
        ...(prepared.defs && useTools
          ? {
              tools: prepared.defs,
              ...(frozen && !choiceMade
                ? { tool_choice: { type: 'tool', name: 'agent__harness_choice' } }
                : {}),
            }
          : {}),
        ...(system ? { system } : {}),
      };
      if (thinking) {
        body.thinking = thinking;
        body.max_tokens = Math.max(
          settings.maxOutputTokens ?? anthropicMaxOutput(model),
          thinking.budget_tokens + 1024,
        );
      } else {
        body.temperature = settings.temperature;
      }
      return body;
    };

    let cache = cacheControlSupported;
    let response = await post(buildBody(cache), streamIdle.signal);
    if (!response.ok && (cache || (strictActive && useTools))) {
      const detail = await response.text().catch(() => '');
      let shouldRetry = false;
      if (cache && /cache_control/i.test(detail)) {
        cacheControlSupported = false;
        cache = false;
        shouldRetry = true;
      }
      if (strictActive && useTools && /strict|additionalproperties|additional_properties|extra inputs|input_schema/i.test(detail)) {
        strictActive = false;
        prepared = await prepareTools(settings, buildAnthropicTools, {
          strictTools: false,
          sessionId: params.sessionId,
          readOnly: lastPreparedReadOnly,
        });
        shouldRetry = true;
      }
      if (shouldRetry) {
        response = await post(buildBody(cache), streamIdle.signal);
      } else {
        await assertOk(new Response(detail, { status: response.status }), 'Anthropic');
      }
    }

    await assertOk(response, 'Anthropic');
    if (!response.body) throw new Error('Anthropic returned an empty stream.');

    interface AnthropicEvent {
      type: string;
      index?: number;
      content_block?: { type?: string; id?: string; name?: string };
      delta?:
        | { type?: string; text?: string; thinking?: string; stop_reason?: string; partial_json?: string }
        | undefined;
      message?: { usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number } };
      usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
      error?: { message?: string };
    }

    const nativeScrub = createThinkingScrubState('native');
    let stopReason: string | undefined;
    let usage: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number } | undefined;
    const contentScrub = createThinkingScrubState();
    const toolBlocks = new Map<
      number,
      { id: string; name: string; arguments: string; opened: boolean }
    >();
    
    const buildTracker = new ToolBuildTracker();

    for await (const payload of iterateSse(response.body, () => streamIdle.reset())) {
      let event: AnthropicEvent;
      try {
        event = JSON.parse(payload) as AnthropicEvent;
      } catch {
        continue;
      }

      switch (event.type) {
        case 'message_start': {
          const startUsage = event.message?.usage;
          if (startUsage) usage = { ...usage, ...startUsage };
          break;
        }
        case 'content_block_start': {
          if (event.content_block?.type === 'tool_use' && event.index !== undefined) {
            reasoningBlocks.end();
            const blockName = event.content_block.name ?? '';
            toolBlocks.set(event.index, {
              id: event.content_block.id ?? `tool_${event.index}`,
              name: blockName,
              arguments: '',
              opened: true,
            });
            buildTracker.ingest(event.index, blockName, '');
            buildTracker.maybeEmit(onEvent, true);
          }
          break;
        }
        case 'content_block_delta': {
          const delta = event.delta;
          if (delta?.type === 'thinking_delta') {
            const thinking = coerceText(delta.thinking);
            if (thinking) {
              meter.addReasoningChars(thinking.length);
              meter.maybeEmit(onEvent);
              const routed = scrubThinkingFragment(thinking, nativeScrub);
              if (routed.reasoning) reasoningBlocks.push(routed.reasoning);
            }
          } else if (delta?.type === 'input_json_delta' && event.index !== undefined) {
            reasoningBlocks.end();
            const block = toolBlocks.get(event.index);
            if (block) {
              const partial = coerceText(delta.partial_json);
              if (partial) block.arguments += partial;
              buildTracker.ingest(event.index, '', partial ?? '');
              buildTracker.maybeEmit(onEvent);
            }
          } else if (delta?.text !== undefined) {
            const textDelta = coerceText(delta.text);
            if (textDelta) {
              reasoningBlocks.end();
              const scrubbed = scrubThinkingFragment(textDelta, contentScrub);
              if (scrubbed.reasoning) {
                meter.addReasoningChars(scrubbed.reasoning.length);
                meter.maybeEmit(onEvent);
                reasoningBlocks.push(scrubbed.reasoning);
              }
              if (scrubbed.text) {
                text += scrubbed.text;
                meter.addOutputChars(scrubbed.text.length);
                meter.maybeEmit(onEvent);
                onEvent({ type: 'text', delta: scrubbed.text });
              }
            }
          }
          break;
        }
        case 'message_delta': {
          if (event.usage) usage = { ...usage, ...event.usage };
          if (event.delta?.stop_reason) stopReason = event.delta.stop_reason;
          break;
        }
        case 'error': {
          const errorMessage =
            coerceText(event.error?.message)?.trim() || 'Anthropic stream error.';
          flushUsage();
          onEvent({ type: 'error', message: errorMessage });
          return;
        }
        default:
          break;
      }
      if (reasoningBlocks.violation || readOnlyInterrupted) break;
    }

    const nativeTail = flushNativeReasoning(nativeScrub);
    if (nativeTail) {
      meter.addReasoningChars(nativeTail.length);
      reasoningBlocks.push(nativeTail);
    }
    reasoningBlocks.end();
    if (readOnlyInterrupted && !signal?.aborted) {
      readOnlyInterrupted = false;
      const nowReadOnly = isSessionReadOnly(params.sessionId);
      prepared = await prepareTools(settings, buildAnthropicTools, {
        strictTools: strictActive,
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
        role: 'assistant',
        content: [{ type: 'text', text: text.trim() ? text : '[Interrupted: session switched to Read-Only mode mid-stream]' }],
      });
      appendAnthropicUserNotice(LIVE_READ_ONLY_ACTIVATED_NOTICE);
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
      text += contentTail;
      meter.addOutputChars(contentTail.length);
      onEvent({ type: 'text', delta: contentTail });
    }

    const roundUsage: RoundUsageInput | undefined = usage
      ? {
          promptTokens:
            (usage.input_tokens ?? 0) +
            (usage.cache_read_input_tokens ?? 0) +
            (usage.cache_creation_input_tokens ?? 0),
          completionTokens: usage.output_tokens ?? 0,
          totalTokens:
            (usage.input_tokens ?? 0) +
            (usage.cache_read_input_tokens ?? 0) +
            (usage.cache_creation_input_tokens ?? 0) +
            (usage.output_tokens ?? 0),
          cacheReadTokens: usage.cache_read_input_tokens ?? 0,
        }
      : undefined;

    const anthropicBilled = usage ? (usage.input_tokens ?? 0) + (usage.output_tokens ?? 0) : undefined;

    const pendingCalls = [...toolBlocks.values()].filter((block) => block.opened && block.name);
    if (stopReason !== 'tool_use' || pendingCalls.length === 0) {
      const gateBlock =
        pendingCalls.length === 0 && prepared.count > 0 && !forcedStop && !signal?.aborted
          ? completionGate.evaluateStop(stopReason)
          : null;
      if (gateBlock) {
        if (roundUsage) {
          guard.record([`__turn_gate__:${gateBlock.reason}`], roundUsage, 0);
          meter.recordUsage(roundUsage);
          usageAcc.record(roundUsage, anthropicBilled);
          onEvent({ type: 'context_telemetry', ...guard.telemetry() });
        } else {
          guard.record([`__turn_gate__:${gateBlock.reason}`], undefined, 0);
        }
        meter.advanceRound({ keepReasoning: false });
        convo.push({
          role: 'assistant',
          content: [{ type: 'text', text: text.trim() ? text : '(attempted to stop)' }],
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
          convo.push({ role: 'user', content: wrapUpInstruction(forcedStop) });
        }
        meter.flush(onEvent);
        continue;
      }
      if (roundUsage) {
        guard.record([], roundUsage, 0);
        meter.recordUsage(roundUsage);
        usageAcc.record(roundUsage, anthropicBilled);
        onEvent({ type: 'context_telemetry', ...guard.telemetry() });
      }
      meter.flush(onEvent);
      flushUsage();
      onEvent({ type: 'done', finishReason: forcedStop ?? (stopReason ?? 'end_turn') });
      return;
    }

    if (roundUsage) {
      meter.recordUsage(roundUsage);
      usageAcc.record(roundUsage, anthropicBilled);
    }
    meter.advanceRound({ keepReasoning: false });

    const assistantBlocks: AnthropicBlock[] = [];
    if (text) assistantBlocks.push({ type: 'text', text });
    convo.push({ role: 'assistant', content: assistantBlocks });

    if (signal?.aborted) {
      meter.flush(onEvent);
      flushUsage();
      onEvent({ type: 'done', finishReason: 'aborted' });
      return;
    }

    freeze.lastReasoning = reasoningBlocks.lastBlockText;
    const executed = await executeCalls(
      pendingCalls.map((block) => ({ id: block.id, wireName: block.name, rawArgs: block.arguments })),
      prepared.byName,
      signal,
      onEvent,
      params.sessionId,
      params.settings.terminalMode ?? 'auto',
      params.settings.confirmDeletes !== false,
      params.model,
      params.settings.enforcement?.level && params.settings.enforcement.level >= 3
        ? (params.settings.enforcement.level as 3 | 4 | 5)
        : undefined,
      params.settings.enforcement?.message ?? params.settings.lockdown?.message,
      params.settings.webAccess,
      params.capability,
      params.settings.trust?.level,
      freeze,
    );

    const outcomeById = new Map<string, { ok: boolean; errorCode?: string }>();
    for (const output of executed.followUp) {
      outcomeById.set(String(output.id), {
        ok: output.ok !== false,
        errorCode: output.errorCode as string | undefined,
      });
    }
    for (const block of pendingCalls) {
      const outcome = outcomeById.get(block.id);
      const input = sanitizeToolArgsObjectForModelHistory(
        block.arguments,
        outcome?.ok,
        outcome?.errorCode,
      );
      assistantBlocks.push({ type: 'tool_use', id: block.id, name: block.name, input });
    }
    meter.addCompletionToolChars(
      assistantBlocks.reduce(
        (sum, block) =>
          block.type === 'tool_use' ? sum + block.name.length + JSON.stringify(block.input).length : sum,
        0,
      ),
    );

    for (const event of executed.events) {
      if (event.__streamed) continue;
      onEvent(event as Parameters<StreamHandler>[0]);
    }

    if (frozen) {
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

    completionGate.observeFollowUp(executed.followUp);
    const modelToolTexts = executed.followUp.map((output) =>
      output.ok === false
        ? extractPrimaryToolError(output.text as string, output.errorCode as string | undefined)
        : (output.text as string),
    );

    const resultBlocks: AnthropicBlock[] = executed.followUp.map((output, idx) => {
      const gated = gateToolImages(
        output.images as Array<{ mime: string; dataUrl: string }> | undefined,
        imageCapable,
      );
      const text0 = modelToolTexts[idx] ?? '';
      const text = gated.omitted > 0 ? `${text0}\n\n${IMAGE_OMITTED_NOTE.repeat(gated.omitted)}` : text0;
      const content: string | AnthropicBlock[] = gated.images?.length
        ? [
            { type: 'text', text },
            ...gated.images.map((image) => ({
              type: 'image' as const,
              source: { type: 'base64' as const, media_type: image.mime, data: image.dataUrl.replace(/^data:[^;,]+;base64,/, '') },
            })),
          ]
        : text;
      return {
        type: 'tool_result' as const,
        tool_use_id: output.id as string,
        content,
        is_error: output.ok === false,
      };
    });

    guard.record(
      pendingCalls.map((block) => toolCallSignature(block.name, block.arguments)),
      roundUsage,
      0,
      executed.followUp.map((output) => ({
        wireName: output.wireName as string,
        errorCode: output.errorCode as string | undefined,
      })),
    );
    meter.addToolChars(modelToolTexts.reduce((sum, item) => sum + item.length, 0));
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
      resultBlocks.push({ type: 'text', text: wrapUpInstruction(forcedStop) });
    }

    const steered = drainSteers(params.sessionId);
    for (const entry of steered) onEvent({ type: 'steer', id: entry.id, text: steerTextOf(entry), parts: entry.parts });
    const steerParts = steersToUserParts(steered);
    resolveSteerPartRefs(steerParts);
    if (steered.length > 0) {
      const blocks = toAnthropicContent(steerParts);
      if (typeof blocks === 'string') {
        if (blocks) {
          meter.addInputChars(blocks.length);
          resultBlocks.push({ type: 'text', text: blocks });
        }
      } else {
        meter.addInputChars(JSON.stringify(blocks).length);
        resultBlocks.push(...blocks);
      }
    }

    const injections = drainInjections(params.sessionId ?? undefined);
    for (const entry of injections) {
      onEvent({ type: 'steer', id: `addon-inject-${entry.id}`, text: `[${entry.addonId}] ${injectionText(entry)}` });
      const notice = `System notice from the ${entry.addonId} addon:\n${injectionText(entry)}`;
      meter.addInputChars(notice.length);
      resultBlocks.push({ type: 'text', text: notice });
    }

    convo.push({ role: 'user', content: resultBlocks });
    if (compactRequested) {
      flushUsage();
      meter.flush(onEvent);
      onEvent({ type: 'done', finishReason: 'context_compaction' });
      return;
    }
    } catch (error) {
      if (readOnlyInterrupted && !signal?.aborted) {
        readOnlyInterrupted = false;
        reasoningBlocks.end();
        const nowReadOnly = isSessionReadOnly(params.sessionId);
        prepared = await prepareTools(settings, buildAnthropicTools, {
          strictTools: strictActive,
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
          role: 'assistant',
          content: [{ type: 'text', text: text.trim() ? text : '[Interrupted: session switched to Read-Only mode mid-stream]' }],
        });
        appendAnthropicUserNotice(LIVE_READ_ONLY_ACTIVATED_NOTICE);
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
  }
}
