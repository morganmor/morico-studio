
import {
  CALL_FRAME_CHAR_WEIGHT,
  CHARS_PER_TOKEN,
  MESSAGE_FRAME_TOKENS,
  apportionBuckets,
  measureMessageWeights,
  sumTotals,
  type BucketTotals,
  type PriceMessage,
} from '../../shared/contextAccounting.js';
import type { ContextBucketsSnapshot, StreamEvent } from '../contracts.js';


const EMIT_INTERVAL_MS = 250;

export interface RoundUsageInput {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  cacheReadTokens?: number;
  reasoningTokens?: number;
}

export interface ContextMeter {
  
  addSystemSegments(text: string): void;
  
  repriceToolMessages(count: number): void;

  /** Add tool catalog / tool definitions weight (counted strictly in the Tool definitions bucket). */
  addToolDefsChars(chars: number): void;

  /** Add tool execution output weight (counted in the Output bucket, separated from Tool definitions). */
  addToolOutputChars(chars: number): void;
  
  /** @deprecated Prefer addToolOutputChars; routes tool output chars to the Output bucket. */
  addToolChars(chars: number): void;
  
  addInputChars(chars: number): void;
  
  addOutputChars(chars: number): void;
  
  addReasoningChars(chars: number): void;
  
  addStreamingToolChars(chars: number): void;
  
  addCompletionToolChars(chars: number): void;
  
  recordUsage(
    usage: { promptTokens?: number; completionTokens?: number; reasoningTokens?: number } | undefined,
  ): void;
  
  advanceRound(options?: { keepReasoning?: boolean }): void;
  
  hasUsage(): boolean;
  
  maybeEmit(onEvent: (event: StreamEvent) => void): void;
  
  flush(onEvent: (event: StreamEvent) => void): void;
  
  snapshot(): BucketTotals & { liveContextTokens: number };
  
  snapshotBuckets(): ContextBucketsSnapshot;
}

export function createContextMeter(input: {
  systemInstruction: string;
  systemSegments?: string[];
  toolDefsChars: number;
  messages: PriceMessage[];
  replayReasoning?: boolean;
  contextLimit?: number | null;
}): ContextMeter {
  let systemWeight = (input.systemInstruction ?? '').length;
  for (const segment of input.systemSegments ?? []) systemWeight += segment.length;

  let toolsWeight = Math.max(0, input.toolDefsChars);
  let inputWeight = 0;
  let historyOutputWeight = 0;
  let historyReasoningWeight = 0;
  const includeHistoryReasoning = input.replayReasoning === true;

  for (const message of input.messages) {
    const weights = measureMessageWeights(message, { includeReasoning: includeHistoryReasoning });
    toolsWeight += weights.tools;
    inputWeight += weights.input;
    historyOutputWeight += weights.output;
    historyReasoningWeight += weights.reasoning;
  }

  const totals: BucketTotals = { system: 0, tools: 0, input: 0, output: 0, reasoning: 0, total: 0 };
  let hasProviderUsage = false;
  let usageCoversCurrentRound = false;
  let pendingOutputChars = 0;
  let pendingReasoningChars = 0;
  let streamingToolChars = 0;
  let pendingCompletionToolChars = 0;
  let toolsDeltaSinceUsage = 0;
  let inputDeltaSinceUsage = 0;
  let outputDeltaSinceUsage = 0;
  let justAdvancedRound = false;
  let lastAdvanceToolCallChars = 0;
  let lastRoundReasoningTokens = 0;
  let droppedRoundReasoningTokens = 0;
  let lastEmit = 0;

  const estTokens = (chars: number): number => (chars > 0 ? Math.ceil(chars / CHARS_PER_TOKEN) : 0);

  const toBucketsSnapshot = (): ContextBucketsSnapshot => {
    const roundToolCallChars = Math.max(streamingToolChars, pendingCompletionToolChars);
    if (!hasProviderUsage) {
      const systemTokens = estTokens(systemWeight);
      const toolsTokens = estTokens(toolsWeight);
      const inputTokens = estTokens(inputWeight);
      const outputTokens = estTokens(historyOutputWeight + pendingOutputChars + roundToolCallChars);
      const reasoningTokens = estTokens(historyReasoningWeight + pendingReasoningChars);
      return {
        systemTokens,
        toolsTokens,
        inputTokens,
        outputTokens,
        reasoningTokens,
        totalTokens: systemTokens + toolsTokens + inputTokens + outputTokens + reasoningTokens,
      };
    }
    if (usageCoversCurrentRound) {
      return {
        systemTokens: totals.system,
        toolsTokens: totals.tools,
        inputTokens: totals.input,
        outputTokens: totals.output,
        reasoningTokens: totals.reasoning,
        totalTokens: totals.total,
      };
    }
    const systemTokens = totals.system;
    const toolsTokens = totals.tools + estTokens(toolsDeltaSinceUsage);
    const inputTokens = totals.input + estTokens(inputDeltaSinceUsage);
    const outputTokens =
      totals.output + estTokens(outputDeltaSinceUsage + pendingOutputChars + roundToolCallChars);
    const reasoningTokens =
      Math.max(0, totals.reasoning - droppedRoundReasoningTokens) + estTokens(pendingReasoningChars);
    return {
      systemTokens,
      toolsTokens,
      inputTokens,
      outputTokens,
      reasoningTokens,
      totalTokens: systemTokens + toolsTokens + inputTokens + outputTokens + reasoningTokens,
    };
  };

  const emit = (onEvent: (event: StreamEvent) => void): void => {
    const snap = toBucketsSnapshot();
    onEvent({
      type: 'context_live',
      ...snap,
      ...(typeof input.contextLimit === 'number' && input.contextLimit > 0
        ? { contextLimit: input.contextLimit }
        : {}),
    });
    lastEmit = Date.now();
  };

  const addToolOutputWeight = (chars: number): void => {
    const delta = Math.max(0, chars);
    historyOutputWeight += delta;
    if (hasProviderUsage) outputDeltaSinceUsage += delta;
  };

  const meter: ContextMeter = {
    addSystemSegments(text) {
      systemWeight += (text ?? '').length;
    },
    repriceToolMessages(count) {
      addToolOutputWeight(Math.max(0, count) * CALL_FRAME_CHAR_WEIGHT);
    },
    addToolDefsChars(chars) {
      const delta = Math.max(0, chars);
      toolsWeight += delta;
      if (hasProviderUsage) toolsDeltaSinceUsage += delta;
    },
    addToolOutputChars(chars) {
      addToolOutputWeight(chars);
    },
    addToolChars(chars) {
      addToolOutputWeight(chars);
    },
    addInputChars(chars) {
      const delta = Math.max(0, chars);
      inputWeight += delta;
      if (hasProviderUsage) inputDeltaSinceUsage += delta;
    },
    addOutputChars(chars) {
      justAdvancedRound = false;
      lastAdvanceToolCallChars = 0;
      pendingOutputChars += Math.max(0, chars);
    },
    addReasoningChars(chars) {
      justAdvancedRound = false;
      lastAdvanceToolCallChars = 0;
      pendingReasoningChars += Math.max(0, chars);
    },
    addStreamingToolChars(chars) {
      justAdvancedRound = false;
      lastAdvanceToolCallChars = 0;
      streamingToolChars += Math.max(0, chars);
    },
    addCompletionToolChars(chars) {
      const clean = Math.max(0, chars);
      if (justAdvancedRound) {
        const delta = Math.max(0, clean - lastAdvanceToolCallChars);
        historyOutputWeight += delta;
        lastAdvanceToolCallChars += delta;
        return;
      }
      pendingCompletionToolChars += clean;
    },
    recordUsage(usage) {
      const providerPrompt = Math.max(0, Math.round(usage?.promptTokens ?? 0));
      const providerCompletion = Math.max(0, Math.round(usage?.completionTokens ?? 0));
      const providerReasoning = Math.max(0, Math.round(usage?.reasoningTokens ?? 0));

      if (providerPrompt === 0 && providerCompletion === 0) return;

      hasProviderUsage = true;
      usageCoversCurrentRound = true;
      toolsDeltaSinceUsage = 0;
      inputDeltaSinceUsage = 0;
      outputDeltaSinceUsage = 0;
      justAdvancedRound = false;
      lastAdvanceToolCallChars = 0;
      droppedRoundReasoningTokens = 0;

      const promptShares = apportionBuckets(
        providerPrompt,
        {
          system: systemWeight,
          tools: toolsWeight,
          input: inputWeight,
          output: historyOutputWeight,
          reasoning: historyReasoningWeight,
        },
        'input',
      );

      let roundReasoning = 0;
      let roundOutput = 0;
      const effOutputChars = pendingOutputChars + Math.max(streamingToolChars, pendingCompletionToolChars);
      if (providerReasoning > 0) {
        roundReasoning = Math.min(providerCompletion, providerReasoning);
        roundOutput = Math.max(0, providerCompletion - roundReasoning);
      } else {
        const compShares = apportionBuckets(
          providerCompletion,
          {
            output: effOutputChars,
            reasoning: pendingReasoningChars,
          },
          'output',
        );
        roundOutput = compShares.output;
        roundReasoning = compShares.reasoning;
      }

      totals.system = promptShares.system;
      totals.tools = promptShares.tools;
      totals.input = promptShares.input;
      totals.output = promptShares.output + roundOutput;
      totals.reasoning = promptShares.reasoning + roundReasoning;
      totals.total = sumTotals(totals);
      lastRoundReasoningTokens = roundReasoning;
    },
    advanceRound(options) {
      const roundToolCallChars = Math.max(streamingToolChars, pendingCompletionToolChars);
      historyOutputWeight += pendingOutputChars + roundToolCallChars;
      lastAdvanceToolCallChars = roundToolCallChars;
      justAdvancedRound = true;
      if (options?.keepReasoning) historyReasoningWeight += pendingReasoningChars;
      else if (hasProviderUsage && lastRoundReasoningTokens > 0) {
        droppedRoundReasoningTokens += lastRoundReasoningTokens;
      }
      lastRoundReasoningTokens = 0;
      pendingOutputChars = 0;
      pendingReasoningChars = 0;
      streamingToolChars = 0;
      pendingCompletionToolChars = 0;
      usageCoversCurrentRound = false;
    },
    hasUsage() {
      return hasProviderUsage;
    },
    maybeEmit(onEvent) {
      const now = Date.now();
      if (now - lastEmit >= EMIT_INTERVAL_MS) emit(onEvent);
    },
    flush(onEvent) {
      emit(onEvent);
    },
    snapshot() {
      const snap = toBucketsSnapshot();
      return {
        system: snap.systemTokens,
        tools: snap.toolsTokens,
        input: snap.inputTokens,
        output: snap.outputTokens,
        reasoning: snap.reasoningTokens,
        total: snap.totalTokens,
        liveContextTokens: snap.totalTokens,
      };
    },
    snapshotBuckets() {
      return toBucketsSnapshot();
    },
  };
  return meter;
}

export interface TurnUsageAccumulator {
  record(round: RoundUsageInput | undefined, billedTotalOverride?: number): void;
  flush(onEvent: (event: StreamEvent) => void, meter?: ContextMeter): void;
}

export function createTurnUsageAccumulator(): TurnUsageAccumulator {
  let sumPromptTokens = 0;
  let sumCompletionTokens = 0;
  let sumBilledTokens = 0;
  let sumCacheReadTokens = 0;
  let sawAnyUsage = false;
  let flushed = false;
  let lastRound: RoundUsageInput | undefined;

  return {
    record(round, billedTotalOverride) {
      if (!round) return;
      sawAnyUsage = true;
      flushed = false;
      lastRound = round;
      sumPromptTokens += round.promptTokens ?? 0;
      sumCompletionTokens += round.completionTokens ?? 0;
      sumBilledTokens +=
        billedTotalOverride ??
        round.totalTokens ??
        (round.promptTokens ?? 0) + (round.completionTokens ?? 0);
      sumCacheReadTokens += round.cacheReadTokens ?? 0;
    },
    flush(onEvent, meter) {
      if (!sawAnyUsage || flushed) return;
      flushed = true;
      onEvent({
        type: 'usage',
        promptTokens: sumPromptTokens > 0 ? sumPromptTokens : undefined,
        completionTokens: sumCompletionTokens,
        totalTokens: sumBilledTokens,
        cacheReadTokens: sumCacheReadTokens > 0 ? sumCacheReadTokens : undefined,
        lastPromptTokens: lastRound?.promptTokens,
        lastCompletionTokens: lastRound?.completionTokens,
        lastReasoningTokens: lastRound?.reasoningTokens,
        ...(meter?.hasUsage() ? { lastBuckets: meter.snapshotBuckets() } : {}),
      });
    },
  };
}

export { MESSAGE_FRAME_TOKENS };
