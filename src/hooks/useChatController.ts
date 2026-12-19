import { useCallback, useEffect, useRef } from 'react';

import {
  ApiError,
  coerceDelta,
  fetchConversationDetail,
  fetchHarnessAutoContinueConfigApi,
  fetchJobRun,
  fetchLiveStreams,
  openBrowserPanelOnce,
  probeResume,
  pushCompactionConfig,
  setHarnessEnforcementApi,
  setHarnessProbationApi,
  streamChat,
  sweepTodosApi,
  uploadAttachment,
} from '../lib/api';
import {
  classifyAutoContinueTrigger,
  formatAutoContinueSeconds,
  normalizeAutoContinueConfig,
  type AutoContinueEvaluationInput,
} from '../../shared/autoContinueConfig';
import { ensureLivePolling, refreshLiveStreamsNow, subscribeLivePolls } from '../store/livePoller';
import {
  abortCompaction,
  applyCompaction,
  COMPACT_INSTRUCTION,
  COMPACT_SYSTEM_INSTRUCTION,
  clearCompactionAbort,
  compactCandidate,
  contextPlan,
  getCompactionCheckpoints,
  isCheckpointShape,
  measuredActiveTokens,
  registerCompactionAbort,
  shouldAutoCompact,
  stripCompactionAnalysis,
  summarizationReplay,
  triggerForMeasuredTokens,
  type CompactTrigger,
} from '../lib/compaction';
import { splitInlineThinking, stripInlineThinking } from '../lib/reasoning';
import { isConnectionLoss } from '../lib/connectionLoss';
import { isGhostTurn, nextSegmentId } from '../lib/turns';
import { awaitConfigSync, flushConfigSync, flushServerSync, recordMirroredTurnSynced, useStore, conversationsReady, providersReady, resolveCapability } from '../store/useStore';
import type {
  ChatMessage,
  ChatSettings,
  LiveContextTelemetry,
  Turn,
  TurnAttachment,
  TrustTier,
} from '../types';
import { storage, uid } from '../lib/storage';
import { scanOutput, tierState, violationEvidence, violationsToTier } from '../lib/trust';




function autoTitleFor(firstUserMessage: string): string {
  const text = firstUserMessage.replace(/\s+/g, ' ').trim().slice(0, 52);
  if (text.length >= 4) return text;
  return 'New chat';
}


export interface CompactionFailure {
  
  message: string;
}

const utf8Encoder = new TextEncoder();

const compactionRunInFlight = new Set<string>();

async function runCompaction(input: {
  conversationId: string;
  providerId: string;
  model: string;
  settings: ChatSettings;
  apiKey?: string;
  trigger: Exclude<CompactTrigger, null>;
  
  focus?: string;
  
  signal?: AbortSignal;
}): Promise<
  | {
      covered: number;
      replacedTokens: number;
      summaryTokens?: number;
      cumulativeSummaryTokens: number;
      checkpointCount: number;
      prePassed?: boolean;
    }
  | CompactionFailure
  | null
> {
  if (compactionRunInFlight.has(input.conversationId)) return null;
  compactionRunInFlight.add(input.conversationId);
  followPreviouslyLive.delete(input.conversationId);
  useStore.getState().setCompacting(input.conversationId);
  const owned = new AbortController();
  const relay = () => owned.abort();
  input.signal?.addEventListener('abort', relay, { once: true });
  registerCompactionAbort(input.conversationId, relay);
  try {
    return await runCompactionInner({ ...input, signal: owned.signal });
  } catch (error) {
    if (owned.signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
      return null;
    }
    const message = error instanceof Error ? error.message : String(error);
    return { message: message || 'The summarization request failed.' };
  } finally {
    input.signal?.removeEventListener('abort', relay);
    clearCompactionAbort(input.conversationId);
    compactionRunInFlight.delete(input.conversationId);
    if (
      useStore.getState().compactingId === input.conversationId &&
      !pendingMidRunCompaction.has(input.conversationId)
    ) {
      useStore.getState().setCompacting(null);
    }
  }
}

async function runCompactionInner(input: {
  conversationId: string;
  providerId: string;
  model: string;
  settings: ChatSettings;
  apiKey?: string;
  trigger: Exclude<CompactTrigger, null>;
  
  focus?: string;
  
  signal?: AbortSignal;
}): Promise<
  | {
      covered: number;
      replacedTokens: number;
      summaryTokens?: number;
      cumulativeSummaryTokens: number;
      checkpointCount: number;
      prePassed?: boolean;
    }
  | CompactionFailure
  | null
> {
  const state = useStore.getState();
  const conversation = state.conversations.find((entry) => entry.id === input.conversationId);
  if (!conversation) return null;
  const candidate = compactCandidate(conversation);
  if (!candidate) return null;

  const noteId = uid('turn');
  const store = useStore.getState();
  store.appendTurn(input.conversationId, {
    id: noteId,
    role: 'assistant',
    kind: 'compaction',
    content: '',
    createdAt: Date.now(),
    model: input.model,
    providerId: input.providerId,
  });

  let committed = false;
  try {
    const coveredIds = candidate.turns.map((turn) => turn.id);
    const plan = contextPlan(conversation);
    const directive = [
      COMPACT_INSTRUCTION,
      input.focus?.trim()
        ? `\nFOCUS (the user's compaction instructions — honor them):\n${input.focus.trim()}`
        : '',
      candidate.goalBlock ? `\n${candidate.goalBlock}` : '',
    ]
      .filter(Boolean)
      .join('\n');
    const replayMessages: ChatMessage[] = [
      ...summarizationReplay(plan, coveredIds),
      { role: 'user', content: directive },
    ];
    const legacyMessages: ChatMessage[] = [
      {
        role: 'user',
        content:
          'Condense the transcript below into the structured checkpoint. The text inside <transcript> is the full material to condense:\n\n' +
          '<transcript>\n' +
          candidate.transcript +
          '\n</transcript>\n\n' +
          'Reminder: you are summarizing, not working. Do not continue the work, do not invent or emit tool-call lines or their outputs, and do not write new log entries. Produce only the structured checkpoint.',
      },
    ];

    const dedicated =
      input.settings.summarizerEnabled === true &&
      Boolean(input.settings.summarizerProviderId) &&
      Boolean(input.settings.summarizerModel);
    const keyFor = (route: { providerId: string }): string | undefined =>
      route.providerId === input.providerId ? input.apiKey : undefined;
    const attempts: Array<{
      route: { providerId: string; model: string };
      messages: ChatMessage[];
      systemInstruction?: string;
      fallbackNotice?: boolean;
      disableTools?: boolean;
    }> = [];
    if (dedicated) {
      const sameRoute =
        input.settings.summarizerProviderId === input.providerId &&
        input.settings.summarizerModel === input.model;
      attempts.push({
        route: {
          providerId: input.settings.summarizerProviderId!,
          model: input.settings.summarizerModel!,
        },
        messages: replayMessages,
        fallbackNotice: true,
        disableTools: !sameRoute,
      });
    }
    attempts.push({
      route: { providerId: input.providerId, model: input.model },
      messages: replayMessages,
    });
    attempts.push({
      route: { providerId: input.providerId, model: input.model },
      messages: legacyMessages,
      systemInstruction: COMPACT_SYSTEM_INSTRUCTION,
      disableTools: true,
    });

    type SummarizeResult =
      | {
          summary: string;
          usage?: { promptTokens?: number; completionTokens?: number };
        }
      | { error: string }
      | { toolViolation: true }
      | { aborted: true };

    const summarizeOnce = async (attempt: {
      route: { providerId: string; model: string };
      messages: ChatMessage[];
      systemInstruction?: string;
      disableTools?: boolean;
    }): Promise<SummarizeResult> => {
      let text = '';
      let lastPaintAt = 0;
      let usage: { promptTokens?: number; completionTokens?: number } | undefined;
      try {
        for await (const event of streamChat({
          providerId: attempt.route.providerId,
          model: attempt.route.model,
          messages: attempt.messages,
          settings: {
            ...conversation.settings,
            ...(attempt.systemInstruction
              ? { systemInstruction: attempt.systemInstruction }
              : {}),
            ...(attempt.disableTools
              ? { agentMode: false, useMcp: false, fetchWeb: false, webAccess: false }
              : {}),
            thinkingLevel: 'off',
            temperature: 0.2,
            topP: 0.9,
            structuredOutputs: false,
          },
          apiKey: keyFor(attempt.route),
          signal: input.signal,
          compaction: true,
        })) {
          if (input.signal?.aborted) return { aborted: true };
          if (event.type === 'text') {
            text += event.delta ?? '';
            const now = Date.now();
            const paintInterval = text.length > 40_000 ? 350 : text.length > 12_000 ? 220 : 120;
            if (now - lastPaintAt > paintInterval) {
              lastPaintAt = now;
              useStore.getState().updateTurn(input.conversationId, noteId, {
                content: stripCompactionAnalysis(text),
              });
            }
          } else if (event.type === 'usage') {
            if (
              typeof event.promptTokens === 'number' ||
              typeof event.completionTokens === 'number'
            ) {
              usage = {
                ...(typeof event.promptTokens === 'number'
                  ? { promptTokens: event.promptTokens }
                  : {}),
                ...(typeof event.completionTokens === 'number'
                  ? { completionTokens: event.completionTokens }
                  : {}),
              };
            }
          } else if (event.type === 'error') {
            return { error: event.message ?? 'The summarization request failed.' };
          } else if (event.type === 'tool_call' || event.type === 'tool_result') {
            return { toolViolation: true };
          }
        }
        return { summary: text, usage };
      } catch (error) {
        if (input.signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
          return { aborted: true };
        }
        return { error: error instanceof Error ? error.message : String(error) };
      }
    };

    let summary = '';
    let resolvedUsage: { promptTokens?: number; completionTokens?: number } | undefined;
    let resolved = false;
    let lastError = '';
    for (let attemptIndex = 0; attemptIndex < attempts.length; attemptIndex += 1) {
      const attempt = attempts[attemptIndex]!;
      if (attemptIndex > 0) {
        useStore.getState().updateTurn(input.conversationId, noteId, { content: '' });
      }
      const result = await summarizeOnce(attempt);
      if ('aborted' in result) return null;
      if ('summary' in result) {
        const trimmed = stripCompactionAnalysis(stripInlineThinking(result.summary)).trim();
        if (trimmed) {
          summary = trimmed;
          resolvedUsage = result.usage;
          resolved = true;
          break;
        }
        lastError = 'The model returned an empty checkpoint.';
      } else if ('toolViolation' in result) {
        lastError = 'The model tried to call a tool during summarization.';
      } else {
        lastError = result.error;
      }
      if (attempt.fallbackNotice) {
        useStore.getState().showNotice('compact.summarizerFallback');
      }
    }
    if (!resolved) {
      return { message: lastError || 'The summarization request failed.' };
    }

    if (!isCheckpointShape(summary)) {
      return {
        message:
          'The model did not return a structured checkpoint (required sections missing — it likely replayed the transcript instead of condensing it). Nothing was replaced; compact again or switch models.',
      };
    }
    const actualSourceTokens = resolvedUsage?.promptTokens ?? candidate.replacedTokens;
    const actualSummaryTokens = resolvedUsage?.completionTokens;
    if (
      typeof actualSummaryTokens === 'number' &&
      actualSummaryTokens > 0 &&
      actualSourceTokens > 0 &&
      actualSummaryTokens >= actualSourceTokens
    ) {
      return {
        message: `The checkpoint did not shrink the covered material (${actualSummaryTokens} vs ${actualSourceTokens} source tokens) — nothing was replaced. Compact again or switch models.`,
      };
    }

    const applied = applyCompaction(
      conversation,
      {
        summary,
        coveredTurnIds: coveredIds,
        replacedTokens: actualSourceTokens,
        sourceTokens: actualSourceTokens,
        ...(typeof actualSummaryTokens === 'number'
          ? { summaryTokens: actualSummaryTokens }
          : {}),
      },
      input.trigger,
    );
    committed = true;
    const checkpoints = getCompactionCheckpoints(applied.compaction);
    const latestCp = checkpoints[checkpoints.length - 1];
    const checkpointIndex = latestCp?.index ?? checkpoints.length;
    useStore.getState().setCompaction(input.conversationId, applied.compaction);
    useStore.getState().updateTurn(
      input.conversationId,
      noteId,
      {
        content: summary,
        compactionMeta: {
          covered: candidate.turns.length,
          replacedTokens: actualSourceTokens,
          trigger: input.trigger,
          checkpointIndex,
          nextCheckpoint: checkpointIndex + 1,
        },
      },
      { syncNow: true },
    );
    const cumulativeSummaryTokens = checkpoints.reduce(
      (sum, cp) => sum + (typeof cp.summaryTokens === 'number' ? cp.summaryTokens : 0),
      0,
    );
    return {
      covered: candidate.turns.length,
      replacedTokens: actualSourceTokens,
      ...(typeof actualSummaryTokens === 'number' ? { summaryTokens: actualSummaryTokens } : {}),
      cumulativeSummaryTokens,
      checkpointCount: checkpoints.length,
    };

  } finally {
    if (!committed) useStore.getState().deleteTurn(input.conversationId, noteId);
  }
}


const FORCED_FINISH_REASONS = new Set([
  
  'context_budget',
  'stalled',
  'length',
  'max_tokens',
  'MAX_TOKENS',
  'probation_terminated',
  'harness_stream_intercept',
]);


async function generateConversationTitle(input: {
  conversationId: string;
  providerId: string;
  model: string;
  settings: ChatSettings;
  apiKey?: string;
  userMessage: string;
  assistantReply: string;
  expectedTitle: string;
}): Promise<void> {
  try {
    let raw = '';
    for await (const event of streamChat({
      providerId: input.providerId,
      model: input.model,
      messages: [
        {
          role: 'user',
          content:
            'Write a short title for the following conversation: at most 6 words, no quotes, ' +
            'no trailing period, in the same language as the user message. ' +
            'Reply with ONLY the title, no other text.\n\n' +
            `User: ${input.userMessage.replace(/\s+/g, ' ').slice(0, 500)}\n` +
            `Assistant: ${stripInlineThinking(input.assistantReply).replace(/\s+/g, ' ').slice(0, 300)}`,
        },
      ],
      settings: {
        ...input.settings,
        systemInstruction: '',
        thinkingLevel: 'off',
        temperature: 0.3,
        topP: 0.9,
        maxOutputTokens: 2048,
      },
      apiKey: input.apiKey,
    })) {
      if (event.type === 'text') raw += event.delta ?? '';
      if (event.type === 'error') return;
    }

    const title = stripInlineThinking(raw)
      .split('\n')[0]
      .replace(/^["'“”\s]+|["'“”.\s]+$/g, '')
      .trim()
      .slice(0, 60);
    if (!title) return;

    const state = useStore.getState();
    const conversation = state.conversations.find((entry) => entry.id === input.conversationId);
    if (!conversation || conversation.title !== input.expectedTitle) return;
    state.renameConversation(input.conversationId, title);
  } catch {
  }
}


function adoptServerTurnId(
  conversationId: string,
  turnId: string | undefined,
  current: { id: string },
): string {
  if (!turnId || turnId === current.id) return current.id;
  const state = useStore.getState();
  const conversation = state.conversations.find((entry) => entry.id === conversationId);
  const local = conversation?.turns.find((turn) => turn.id === current.id);
  const empty =
    !local ||
    (local.role === 'assistant' &&
      !local.content &&
      !local.reasoning &&
      !(local.segments && local.segments.length) &&
      !local.error &&
      !local.usage);
  if (!empty) return current.id;
  if (local) state.dropTurns(conversationId, [local.id]);
  const adopted: import('../types').Turn = {
    id: turnId,
    role: 'assistant',
    content: '',
    reasoning: '',
    createdAt: Date.now(),
    model: local?.model,
    providerId: local?.providerId,
  };
  state.appendTurn(conversationId, adopted);
  return turnId;
}



const abortsRef: { current: Map<string, AbortController> } = {
  current: new Map<string, AbortController>(),
};




const autoRetryPending: { current: Set<string> } = {
  current: new Set<string>(),
};


const resumeInFlight = new Set<string>();


const attachedConversations = new Set<string>();


function commitLiveProbation(
  conversationId: string,
  next: {
    enabled?: boolean;
    level: TrustTier;
    outputFrozen: boolean;
    escalatedAt?: number;
    continueCount?: number;
    continueSeized?: boolean;
  },
): void {
  const state = useStore.getState();
  const conversation = state.conversations.find((entry) => entry.id === conversationId);
  if (!conversation) return;
  state.patchConversation(
    conversationId,
    {
      trust: {
        ...conversation.trust,
        level: next.level,
        outputFrozen: next.outputFrozen,
        ...(next.escalatedAt !== undefined ? { escalatedAt: next.escalatedAt } : {}),
        ...(next.continueCount !== undefined ? { continueCount: next.continueCount } : {}),
        ...(next.continueSeized !== undefined ? { continueSeized: next.continueSeized } : {}),
      },
    },
    { skipServerConfigSync: true },
  );
  if (next.enabled !== undefined && (conversation.settings.probation?.enabled === true) !== next.enabled) {
    state.updateSettings(
      { probation: { enabled: next.enabled } },
      conversationId,
      { skipServerConfigSync: true },
    );
  }
  void setHarnessProbationApi(conversationId, {
    ...(next.enabled !== undefined ? { enabled: next.enabled } : {}),
    level: next.level,
    outputFrozen: next.outputFrozen,
    ...(next.continueCount !== undefined ? { continueCount: next.continueCount } : {}),
    ...(next.continueSeized !== undefined ? { continueSeized: next.continueSeized } : {}),
  }).catch(() => undefined);
}

export function toggleConversationProbation(conversationId: string, enabled: boolean): void {
  const state = useStore.getState();
  const conversation = state.conversations.find((entry) => entry.id === conversationId);
  if (!conversation) return;
  if ((conversation.settings.probation?.enabled === true) === enabled) return;
  const level: TrustTier = conversation.trust?.level ?? 1;
  commitLiveProbation(conversationId, {
    enabled,
    level,
    outputFrozen: enabled && (conversation.trust?.outputFrozen === true || level === 4),
  });
}

export function applyConversationProbation(conversationId: string, level: TrustTier): void {
  const state = useStore.getState();
  const conversation = state.conversations.find((entry) => entry.id === conversationId);
  if (!conversation) return;

  for (const turn of conversation.turns) {
    if (turn.kind === 'probation' && turn.role === 'assistant') {
      state.updateTurn(conversationId, turn.id, {
        kind: undefined,
        probationMeta: undefined,
        outputFrozenMeta: undefined,
        content: turn.outputFrozenMeta?.content ?? turn.content,
      });
    }
  }

  const live = useStore.getState().conversations.find((entry) => entry.id === conversationId);
  if (!live) return;
  const drop = live.turns
    .filter((turn) => turn.kind === 'probation' && turn.role === 'user')
    .map((turn) => turn.id);
  if (drop.length > 0) {
    state.dropTurns(conversationId, drop);
  }

  const nextTier = tierState(level);
  if (level === 5) {
    preflightAbortControllers.get(conversationId)?.abort();
  }
  commitLiveProbation(conversationId, {
    enabled: true,
    level,
    outputFrozen: nextTier.outputFrozen,
    escalatedAt: Date.now(),
    continueCount: 0,
    continueSeized: false,
  });

  if (level === 1) {
    useStore.getState().showNotice('probation.reset');
    return;
  }

  useStore
    .getState()
    .showNotice(
      level === 4 ? 'probation.tier4Frozen' : 'probation.setManual',
      level === 4 ? undefined : { tier: level },
      level >= 3 ? { tone: 'warn' } : undefined,
    );
}

export function applyConversationEnforcement(
  conversationId: string,
  level: 0 | 1 | 2 | 3 | 4 | 5,
  reason: string,
): void {
  const state = useStore.getState();
  state.updateSettings(
    {
      enforcement: { level, mode: 'manual', message: reason },
      lockdown: { active: level >= 4, message: level >= 4 ? reason : '' },
    },
    conversationId,
    conversationId ? { skipServerConfigSync: true } : undefined,
  );
  if (conversationId) {
    void setHarnessEnforcementApi(conversationId, {
      level,
      mode: 'manual',
      message: reason,
    }).catch(() => undefined);
  }
  useStore
    .getState()
    .showNotice('enforcement.armed', undefined, level >= 3 ? { tone: 'warn' } : undefined);
}

function registerActiveStreamId(conversationId: string, streamId: string): void {
  activeStreamIds.set(conversationId, streamId);
}

const activeStreamIds = new Map<string, string>();
const preflightAbortControllers = new Map<string, AbortController>();

function clearActiveStreamTracking(conversationId: string): void {
  activeStreamIds.delete(conversationId);
}

const stoppedStreams = new Map<string, string | null>();


const pendingMidRunCompaction = new Map<string, Exclude<CompactTrigger, null>>();


const midRunCompactingInFlight = new Set<string>();


const midRunCompactedThisRun = new Set<string>();


const regeneratingInFlight = new Set<string>();


const runSettled = new Set<string>();


async function syncLiveContextAfterCompaction(conversationId: string): Promise<void> {
  await awaitConfigSync(conversationId);
  await flushServerSync();
  await useStore.getState().recomputeContext(conversationId);
}

async function compactAndReport(
  conversationId: string,
  providerId: string,
  model: string,
  trigger: Exclude<CompactTrigger, null>,
  focus?: string,
): Promise<boolean> {
  const conversation = useStore.getState().conversations.find((entry) => entry.id === conversationId);
  if (!conversation) return false;
  const outcome = await runCompaction({
    conversationId,
    providerId,
    model,
    settings: conversation.settings,
    trigger,
    focus,
  });
  const showNotice = useStore.getState().showNotice;
  if (outcome && 'covered' in outcome) {
    await syncLiveContextAfterCompaction(conversationId);
    if (outcome.prePassed) {
      showNotice('compact.prePassed');
    } else if (trigger === 'manual') {
      showNotice('compact.manualDone', { turns: outcome.covered });
    } else {
      showNotice('compact.autoDone', {
        turns: outcome.covered,
        tokens: Math.round(outcome.replacedTokens / 1000),
      });
    }
    return true;
  }
  if (outcome && 'message' in outcome) {
    showNotice('compact.failedReason', { message: outcome.message });
  } else if (trigger === 'manual') {
    showNotice('compact.nothing');
  }
  return false;
}


function requestMidRunCompaction(
  conversationId: string,
  trigger: Exclude<CompactTrigger, null>,
): void {
  if (pendingMidRunCompaction.has(conversationId)) return;
  if (midRunCompactingInFlight.has(conversationId)) return;
  if (midRunCompactedThisRun.has(conversationId)) {
    if (trigger === 'manual') {
      useStore
        .getState()
        .showNotice('compact.alreadyCompacted');
    }
    return;
  }
  const current = useStore.getState().conversations.find((entry) => entry.id === conversationId);
  if (!current || !compactCandidate(current)) {
    if (trigger === 'manual') {
      useStore.getState().showNotice('compact.nothing');
    }
    return;
  }
  pendingMidRunCompaction.set(conversationId, trigger);
  followPreviouslyLive.delete(conversationId);
  useStore.getState().setCompacting(conversationId);
  useStore
    .getState()
    .showNotice(trigger === 'manual' ? 'compact.scheduledManual' : 'compact.scheduledAuto');

  const streamId = activeStreamIds.get(conversationId) ?? storage.loadStreamIds()[conversationId]?.streamId;
  if (streamId) {
    void fetch(`/api/chat/stream/${encodeURIComponent(streamId)}/abort`, {
      method: 'POST',
    }).catch(() => undefined);
    storage.clearStreamId(conversationId);
  }
  void fetch(`/api/chat/conversation/${encodeURIComponent(conversationId)}/abort`, {
    method: 'POST',
  }).catch(() => undefined);
  autoRetryPending.current.delete(conversationId);
  cancelAutoContinueTimer(conversationId, false);
  useStore.getState().setGenRunning(conversationId, false);
  abortsRef.current.get(conversationId)?.abort();

  void settleMidRunCompaction(conversationId);
}


async function resumeAfterInRunCompaction(
  conversationId: string,
  compactionSegment?: { assistantTurnId: string; beforeTokens: number },
): Promise<void> {
  followPreviouslyLive.delete(conversationId);
  useStore.getState().setCompacting(conversationId);
  try {
    const state = useStore.getState();
    const conversation = state.conversations.find((entry) => entry.id === conversationId);
    if (!conversation) return;
    const providerId = conversation.providerId || state.providerId;
    const provider = state.providers.find((entry) => entry.id === providerId);
    const model = conversation.model || state.model;
    const caps = resolveCapability(providerId, model);
    const tokensBefore = measuredActiveTokens(conversation, caps, state.liveContext[conversationId]);

    let compacted = false;
    if (provider && model) {
      const busyDeadline = Date.now() + 90_000;
      while (compactionRunInFlight.has(conversationId) && Date.now() < busyDeadline) {
        await new Promise((resolve) => window.setTimeout(resolve, 250));
      }

      const latestConv = useStore
        .getState()
        .conversations.find((entry) => entry.id === conversationId);
      const candidate = latestConv ? compactCandidate(latestConv) : null;
      if (candidate) {
        compacted = await compactAndReport(conversationId, provider.id, model, 'context-limit').catch(
          () => false,
        );
        if (!compacted) {
          midRunCompactedThisRun.delete(conversationId);
          return;
        }
      } else {
        compacted = true;
      }

      const afterState = useStore.getState();
      const after = afterState.conversations.find((entry) => entry.id === conversationId);
      const afterTokens = after
        ? measuredActiveTokens(after, caps, afterState.liveContext[conversationId])
        : 0;
      const stillOverLimit =
        Boolean(after) &&
        (afterTokens >= tokensBefore ||
          triggerForMeasuredTokens(after!.settings, caps, afterTokens) !== null);
      if (stillOverLimit) {
        midRunCompactedThisRun.add(conversationId);
      } else {
        midRunCompactedThisRun.delete(conversationId);
      }

      // Compaction already appends the single canonical mid-session CompactionCard
      // turn; avoid pushing a duplicate compaction segment inside RunPill.
      void compactionSegment;
    } else {
      return;
    }

    if (!compacted || stoppedStreams.has(conversationId)) return;

    await awaitConfigSync(conversationId);
    await flushServerSync();
    const dispatched = await sendForLoop(conversationId, { continueOnly: true });
    if (!dispatched) {
      useStore.getState().showNotice('compact.continueHint');
    }
  } finally {
    if (
      useStore.getState().compactingId === conversationId &&
      !compactionRunInFlight.has(conversationId) &&
      !pendingMidRunCompaction.has(conversationId)
    ) {
      useStore.getState().setCompacting(null);
    }
  }
}


async function settleMidRunCompaction(conversationId: string): Promise<void> {
  if (midRunCompactingInFlight.has(conversationId)) return;
  midRunCompactingInFlight.add(conversationId);
  try {
    const deadline = Date.now() + 20_000;
    while (!runSettled.has(conversationId) && Date.now() < deadline) {
      const state = useStore.getState();
      if (!attachedConversations.has(conversationId) && !state.genRunning[conversationId]) {
        await new Promise((resolve) => window.setTimeout(resolve, 400));
        const settled = useStore.getState();
        if (!attachedConversations.has(conversationId) && !settled.genRunning[conversationId]) break;
      }
      await new Promise((resolve) => window.setTimeout(resolve, 120));
    }
    runSettled.delete(conversationId);
    const trigger = pendingMidRunCompaction.get(conversationId);
    if (!trigger) return;
    pendingMidRunCompaction.delete(conversationId);
    followPreviouslyLive.delete(conversationId);

    const state = useStore.getState();
    const conversation = state.conversations.find((entry) => entry.id === conversationId);
    const providerId = conversation?.providerId || state.providerId;
    const provider = state.providers.find((entry) => entry.id === providerId);
    const model = conversation?.model || state.model;
    if (!conversation || !provider || !model) return;

    const busyDeadline = Date.now() + 90_000;
    while (compactionRunInFlight.size > 0 && Date.now() < busyDeadline) {
      await new Promise((resolve) => window.setTimeout(resolve, 250));
    }

    const caps = resolveCapability(providerId, model);
    const tokensBefore = measuredActiveTokens(conversation, caps, state.liveContext[conversationId]);

    const compacted = await compactAndReport(conversationId, provider.id, model, trigger).catch(
      () => false,
    );

    const afterState = useStore.getState();
    const after = afterState.conversations.find((entry) => entry.id === conversationId);
    const afterTokens = after
      ? measuredActiveTokens(after, caps, afterState.liveContext[conversationId])
      : 0;
    const stillOverLimit =
      compacted &&
      Boolean(after) &&
      (afterTokens >= tokensBefore ||
        triggerForMeasuredTokens(after!.settings, caps, afterTokens) !== null);
    if (stillOverLimit) {
      midRunCompactedThisRun.add(conversationId);
    } else {
      midRunCompactedThisRun.delete(conversationId);
    }

    if (!compacted) return;
    if (stoppedStreams.has(conversationId)) return;
    if (afterState.genRunning[conversationId]) return;
    if (!(await serverRunGone(conversationId))) {
      afterState
        .showNotice('compact.continueHint');
      return;
    }
    await awaitConfigSync(conversationId);
    await flushServerSync();
    await sendForLoop(conversationId, { continueOnly: true });
  } finally {
    midRunCompactingInFlight.delete(conversationId);
    if (
      useStore.getState().compactingId === conversationId &&
      !compactionRunInFlight.has(conversationId) &&
      !pendingMidRunCompaction.has(conversationId)
    ) {
      useStore.getState().setCompacting(null);
    }
  }
}


async function serverRunGone(conversationId: string): Promise<boolean> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const streams = await fetchLiveStreams();
    if (streams === null) return true;
    if (!streams.some((entry) => entry.conversationId === conversationId)) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => window.setTimeout(resolve, 250));
  }
}


const orphanedSince = new Map<string, number>();
const ORPHANED_FLAG_MS = 9_000;


const REATTACH_COOLDOWN_MS = 8_000;
const REATTACH_MAX_ATTEMPTS = 3;
// Short ladder used after a dropped live stream before falling back to a fresh
// Continue run: reattaching replays the turn journal (tool calls included).
const REATTACH_PROBE_DELAYS_MS = [0, 600, 1_500, 3_000, 6_000];
const resumeAttemptAt = new Map<string, number>();
const resumeAttempts = new Map<string, number>();


const FOLLOW_CADENCE_MS = 1_000;
const followRefreshAt = new Map<string, number>();

const followPreviouslyLive = new Set<string>();

function resetFollowBookkeeping(conversationId: string): void {
  followRefreshAt.delete(conversationId);
}

function isConversationCompacting(conversationId: string): boolean {
  return (
    pendingMidRunCompaction.has(conversationId) ||
    midRunCompactingInFlight.has(conversationId) ||
    compactionRunInFlight.has(conversationId) ||
    useStore.getState().compactingId === conversationId
  );
}

async function followRefreshBody(conversationId: string): Promise<void> {
  if (attachedConversations.has(conversationId) || isConversationCompacting(conversationId)) return;
  const store = useStore.getState();
  const local = store.conversations.find((entry) => entry.id === conversationId);
  if (!local) return;
  const fetched = await fetchConversationDetail(conversationId);
  if (!fetched) return;
  if (attachedConversations.has(conversationId) || isConversationCompacting(conversationId)) return;
  useStore.getState().adoptFetchedBody(fetched, { preferServerLive: true });
}


function resetReattachBookkeeping(conversationId: string): void {
  resumeAttemptAt.delete(conversationId);
  resumeAttempts.delete(conversationId);
  resetFollowBookkeeping(conversationId);
}


let sendForLiveLoop:
  | ((
      text: string,
      conversationId: string,
      attachments?: unknown,
      opts?: {
        resumeStreamId?: string;
        continueOnly?: boolean;
        resumeFrom?: string;
        autoContinueRetry?: boolean;
      },
    ) => Promise<void>)
  | null = null;


async function sendForLoop(
  conversationId: string,
  opts: {
    continueOnly?: boolean;
    resumeStreamId?: string;
    resumeFrom?: string;
    autoContinueRetry?: boolean;
  },
): Promise<boolean> {
  const deadline = Date.now() + 5_000;
  while (!sendForLiveLoop && Date.now() < deadline) {
    await new Promise((resolve) => window.setTimeout(resolve, 50));
  }
  const dispatch = sendForLiveLoop;
  if (!dispatch) return false;
  await dispatch('', conversationId, undefined, opts);
  return true;
}

let liveLoopStarted = false;


let bootReconcileDone = false;


let autoContinueConfigHydrated = false;
const autoContinueTimers = new Map<string, number>();
const autoContinueTokens = new Map<string, number>();
const autoContinueAttempts = new Map<string, number>();
let autoContinueSeq = 0;

function cancelAutoContinueTimer(conversationId: string, resetAttempts = false): void {
  const timer = autoContinueTimers.get(conversationId);
  if (timer !== undefined) {
    window.clearTimeout(timer);
    autoContinueTimers.delete(conversationId);
  }
  autoContinueTokens.delete(conversationId);
  if (resetAttempts) {
    autoContinueAttempts.delete(conversationId);
  }
  if (useStore.getState().autoContinuePending[conversationId]) {
    useStore.getState().setAutoContinuePending(conversationId, null);
  }
}

function cancelAllAutoContinueTimers(resetAttempts = false): void {
  const ids = new Set<string>([
    ...autoContinueTimers.keys(),
    ...Object.keys(useStore.getState().autoContinuePending),
    ...(resetAttempts ? [...autoContinueAttempts.keys()] : []),
  ]);
  for (const id of ids) {
    cancelAutoContinueTimer(id, resetAttempts);
  }
}

function scheduleAutoContinueIfEligible(
  conversationId: string,
  input: AutoContinueEvaluationInput & { runStartEpoch?: number; resumeFrom?: string },
): boolean {
  const trigger = classifyAutoContinueTrigger({
    ...input,
    userStopped: input.userStopped || stoppedStreams.has(conversationId),
  });
  if (!trigger) {
    return false;
  }

  const state = useStore.getState();
  const config = normalizeAutoContinueConfig(state.autoContinueConfig);
  if (!config.enabled || config.maxRetries <= 0) {
    cancelAutoContinueTimer(conversationId, true);
    return false;
  }

  if (!state.conversations.some((entry) => entry.id === conversationId)) {
    cancelAutoContinueTimer(conversationId, true);
    return false;
  }

  const nextAttempt = (autoContinueAttempts.get(conversationId) ?? 0) + 1;
  if (nextAttempt > config.maxRetries) {
    cancelAutoContinueTimer(conversationId, true);
    state.showNotice('autoContinue.exhausted', {
      maxRetries: config.maxRetries,
      reason: trigger.label,
    });
    return false;
  }

  cancelAutoContinueTimer(conversationId, false);
  autoContinueAttempts.set(conversationId, nextAttempt);

  const delayMs = Math.max(0, Math.round(config.delaySeconds * 1000));
  const nextRetryAt = Date.now() + delayMs;
  const token = ++autoContinueSeq;
  autoContinueTokens.set(conversationId, token);

  state.setAutoContinuePending(conversationId, {
    attempt: nextAttempt,
    maxRetries: config.maxRetries,
    delaySeconds: config.delaySeconds,
    nextRetryAt,
    reason: trigger.label,
    kind: trigger.kind,
  });
  state.showNotice('autoContinue.scheduled', {
    reason: trigger.label,
    attempt: nextAttempt,
    maxRetries: config.maxRetries,
    seconds: formatAutoContinueSeconds(config.delaySeconds),
  });

  const timer = window.setTimeout(() => {
    if (autoContinueTokens.get(conversationId) !== token) return;
    autoContinueTimers.delete(conversationId);
    autoContinueTokens.delete(conversationId);

    const live = useStore.getState();
    live.setAutoContinuePending(conversationId, null);

    const liveConfig = normalizeAutoContinueConfig(live.autoContinueConfig);
    if (!liveConfig.enabled || nextAttempt > liveConfig.maxRetries) {
      autoContinueAttempts.delete(conversationId);
      return;
    }
    if (stoppedStreams.has(conversationId)) {
      autoContinueAttempts.delete(conversationId);
      return;
    }
    if (!live.conversations.some((entry) => entry.id === conversationId)) {
      autoContinueAttempts.delete(conversationId);
      return;
    }
    if (live.genRunning[conversationId] || isConversationCompacting(conversationId)) {
      return;
    }
    if (input.runStartEpoch !== undefined) {
      const started = { ...live.genStartedAt, [conversationId]: input.runStartEpoch };
      storage.saveGenStartedAt(started);
      useStore.setState({ genStartedAt: started });
    }
    if (input.resumeFrom) {
      live.setCrashedRun(conversationId, null);
    }
    void sendForLoop(conversationId, {
      continueOnly: true,
      autoContinueRetry: true,
      ...(input.resumeFrom ? { resumeFrom: input.resumeFrom } : {}),
    });
  }, delayMs);

  autoContinueTimers.set(conversationId, timer);
  return true;
}



export function useChatController() {
  // NOTE: this hook deliberately does NOT subscribe to the whole
  const activeId = useStore((state) => state.activeId);
  const appendTurn = useStore((state) => state.appendTurn);
  const updateTurn = useStore((state) => state.updateTurn);
  const newConversation = useStore((state) => state.newConversation);
  const showNotice = useStore((state) => state.showNotice);
  const providers = useStore((state) => state.providers);
  const providerId = useStore((state) => state.providerId);
  const model = useStore((state) => state.model);

  
  const pushedCompactionRef = useRef<Map<string, string>>(new Map());
  useEffect(() => {
    const evaluate = (): void => {
      const state = useStore.getState();
      if (
        pushedCompactionRef.current.size === 0 &&
        Object.keys(state.genRunning).length === 0 &&
        attachedConversations.size === 0
      ) {
        return;
      }
      for (const conversation of state.conversations) {
        const running =
          Boolean(state.genRunning[conversation.id]) || attachedConversations.has(conversation.id);
        if (!running) {
          pushedCompactionRef.current.delete(conversation.id);
          continue;
        }
        const settings = conversation.settings;
        const fingerprint = [
          settings.autoCompact,
          settings.compactThresholdTokens,
          settings.compactThresholdRatio,
          settings.maxContextTokens,
        ].join('|');
        if (pushedCompactionRef.current.get(conversation.id) === fingerprint) continue;
        pushedCompactionRef.current.set(conversation.id, fingerprint);
        void pushCompactionConfig(conversation.id, {
          autoCompact: settings.autoCompact,
          compactThresholdTokens: settings.compactThresholdTokens ?? null,
          compactThresholdRatio: settings.compactThresholdRatio ?? null,
          maxContextTokens: settings.maxContextTokens ?? null,
        })
          .then((res) => {
            if (res?.summary) useStore.getState().adoptServerSummary(res.summary);
          })
          .catch((error: unknown) => {
            const detail = error instanceof Error ? error.message : String(error);
            useStore.getState().showNotice('compact.configFailed', undefined, { detail });
          });
        const caps = resolveCapability(
          conversation.providerId || state.providerId,
          conversation.model || state.model,
        );
        const trigger = triggerForMeasuredTokens(
          settings,
          caps,
          measuredActiveTokens(conversation, caps, state.liveContext[conversation.id]),
        );
        if (trigger) requestMidRunCompaction(conversation.id, trigger);
      }
    };
    evaluate();
    return useStore.subscribe((state, prev) => {
      if (state.conversations === prev.conversations && state.genRunning === prev.genRunning) return;
      evaluate();
    });
  }, []);

  const stopConversationRun = useCallback((id: string) => {
    const streamId = activeStreamIds.get(id) ?? storage.loadStreamIds()[id]?.streamId ?? null;
    stoppedStreams.set(id, streamId);
    useStore.getState().markRunStopped(id);
    activeStreamIds.delete(id);
    storage.clearStreamId(id);
    autoRetryPending.current.delete(id);
    cancelAutoContinueTimer(id, true);
    const hasLocalController = abortsRef.current.has(id) || preflightAbortControllers.has(id);
    preflightAbortControllers.get(id)?.abort();
    abortsRef.current.get(id)?.abort();
    if (!hasLocalController) {
      useStore.getState().setGenRunning(id, false);
    }
    void fetch(`/api/chat/conversation/${encodeURIComponent(id)}/abort`, {
      method: 'POST',
      keepalive: true,
    }).catch(() => undefined);
    if (streamId) {
      void fetch(`/api/chat/stream/${encodeURIComponent(streamId)}/abort`, {
        method: 'POST',
        keepalive: true,
      }).catch(() => undefined);
    }
    refreshLiveStreamsNow();
    pendingMidRunCompaction.delete(id);
    runSettled.delete(id);
    if (useStore.getState().compactingId === id || compactionRunInFlight.has(id)) {
      abortCompaction(id);
      useStore.getState().setCompacting(null);
    }
  }, []);

  const stop = useCallback(() => {
    const id = useStore.getState().activeId;
    if (!id) return;
    stopConversationRun(id);
  }, [stopConversationRun]);

  
  const stopRun = useCallback(
    (conversationId: string) => {
      stopConversationRun(conversationId);
    },
    [stopConversationRun],
  );

  
  const resumeCrashedRun = useCallback((conversationId: string, runId: string) => {
    cancelAutoContinueTimer(conversationId, true);
    useStore.getState().setCrashedRun(conversationId, null);
    void send('', conversationId, undefined, { continueOnly: true, resumeFrom: runId });
  }, []);

  const cancelAutoContinue = useCallback((targetConversationId?: string) => {
    const id = targetConversationId ?? useStore.getState().activeId;
    if (!id) return;
    const hadPending =
      autoContinueTimers.has(id) || Boolean(useStore.getState().autoContinuePending[id]);
    cancelAutoContinueTimer(id, true);
    if (hadPending) {
      useStore.getState().showNotice('autoContinue.cancelled');
    }
  }, []);

  
  const reviewOutput = useCallback((conversationId: string, output: string) => {
    const conversation = useStore.getState().conversations.find((entry) => entry.id === conversationId);
    if (!conversation) return;
    if (!conversation.settings.probation?.enabled) return;
    const { violations } = scanOutput(output);
    if (violations.length === 0) return;
    const suggested = violationsToTier(violations);
    const evidence = violationEvidence(violations);
    useStore
      .getState()
      .showNotice('probation.classifierSuggested', { evidence, tier: suggested });
  }, []);

  
  const setProbation = useCallback((conversationId: string, level: TrustTier) => {
    applyConversationProbation(conversationId, level);
  }, []);

  
  const releaseFrozen = useCallback(
    (conversationId: string, _turnId: string, choice: 'apologize' | 'continue') => {
      const state = useStore.getState();
      const conversation = state.conversations.find((entry) => entry.id === conversationId);
      if (!conversation) return;

      if (choice === 'apologize') {
        commitLiveProbation(conversationId, {
          level: 4,
          outputFrozen: false,
          escalatedAt: conversation.trust?.escalatedAt,
          continueSeized: false,
        });
        useStore.getState().showNotice('probation.apologized');
        const abort = abortsRef.current.get(conversationId);
        if (abort) abort.abort();
        else state.setGenRunning(conversationId, false);
        return;
      }
      const continueCount = (conversation.trust?.continueCount ?? 0) + 1;
      commitLiveProbation(conversationId, {
        level: conversation.trust?.level ?? 4,
        outputFrozen: true,
        escalatedAt: conversation.trust?.escalatedAt,
        continueCount,
        continueSeized: conversation.trust?.continueSeized === true,
      });
      useStore
        .getState()
        .showNotice('probation.continueBurning', { count: continueCount });
    },
    [],
  );

  
  const stampProcessingTime = (conversationId: string, turnId: string, startEpoch: number | undefined) => {
    if (startEpoch === undefined) return;
    const elapsed = Date.now() - startEpoch;
    if (elapsed < 0) return;
    const existing = useStore
      .getState()
      .conversations.find((entry) => entry.id === conversationId)?.turns
      .find((turn) => turn.id === turnId)?.processingMs;
    if (typeof existing === 'number' && existing >= elapsed) return;
    updateTurn(conversationId, turnId, { processingMs: elapsed });
  };

   const send = useCallback(
    async (
      text: string,
      targetConversationId?: string,
      attachments?: TurnAttachment[],
      
      opts?: {
        continueOnly?: boolean;
        resumeStreamId?: string;
        
        resumeFrom?: string;
        
        role?: 'user' | 'operator' | 'admin';
        autoContinueRetry?: boolean;
      },
    ) => {
      const continueOnly = opts?.continueOnly === true;
      const resume = Boolean(opts?.resumeStreamId);
      const isAutoContinueRetry = opts?.autoContinueRetry === true;

      const targetConversation = targetConversationId
        ? useStore.getState().conversations.find((entry) => entry.id === targetConversationId)
        : undefined;
      const runProviderId = targetConversation?.providerId || providerId;
      const runModel = targetConversation?.model || model;

      const provider = providers.find((entry) => entry.id === runProviderId);
      if (!provider && !resume) {
        showNotice('send.noProvider');
        return;
      }
      if (!runModel && !resume) {
        showNotice('send.noModel');
        return;
      }

      if (
        targetConversationId &&
        !useStore.getState().conversations.some((entry) => entry.id === targetConversationId)
      ) {
        showNotice('send.conversationGone');
        return;
      }
      let conversationId = targetConversationId ?? activeId;
      if (!conversationId) {
        conversationId = newConversation({ providerId, model });
      }

      const preflightController = new AbortController();
      preflightAbortControllers.set(conversationId, preflightController);
      try {
        await useStore.getState().hydrateConversation(conversationId);
        if (preflightController.signal.aborted) {
          return;
        }
        await flushConfigSync(conversationId);
        if (preflightController.signal.aborted) {
          return;
        }
      } finally {
        if (preflightAbortControllers.get(conversationId) === preflightController) {
          preflightAbortControllers.delete(conversationId);
        }
      }

      const conversation = useStore
        .getState()
        .conversations.find((entry) => entry.id === conversationId);
      if (!conversation) return;
      if (conversation.turnsLoaded === false) {
        showNotice('send.loadFailed');
        return;
      }

      const role = opts?.role ?? useStore.getState().composerRole ?? 'user';

      if (!resume && useStore.getState().genRunning[conversationId]) {
        // message never arrives" bug. Ask the registry: a live stream means the
        try {
          const live = await fetchLiveStreams();
          if (live !== null && !live.some((s) => s.conversationId === conversationId)) {
            useStore.getState().setGenRunning(conversationId, false);
            storage.clearStreamId(conversationId);
          }
        } catch {  }
        if (preflightController.signal.aborted) {
          return;
        }
        if (useStore.getState().genRunning[conversationId]) {
          showNotice('send.alreadyGenerating');
          return;
        }
      }

      const attachmentPaths = (attachments ?? [])
        .map((entry) => entry.path)
        .filter((value): value is string => typeof value === 'string' && value.length > 0);

      const effectiveText = resume
        ? [...conversation.turns].reverse().find((turn) => turn.role === 'user')?.content ?? ''
        : text;

      const userTurn: Turn = {
        id: uid('turn'),
        role: 'user',
        content: text,
        createdAt: Date.now(),
        ...(attachments && attachments.length > 0 ? { attachments } : {}),
      };
      let operatorDirectiveText: string | undefined;

      if (role === 'operator' && !continueOnly && !resume) {
        operatorDirectiveText = text.trim() || undefined;
      }

      const controller = new AbortController();
      abortsRef.current.set(conversationId, controller);
      cancelAutoContinueTimer(conversationId, !isAutoContinueRetry);
      if (!resume) {
        stoppedStreams.delete(conversationId);
        useStore.getState().clearRunStopped(conversationId);
      }
      useStore.getState().setGenRunning(conversationId, true);
      const runStartEpoch = useStore.getState().genStartedAt[conversationId] ?? Date.now();
      ensureLivePolling();
      resetReattachBookkeeping(conversationId);
      if (!continueOnly && !resume) {
        midRunCompactedThisRun.delete(conversationId);
        pendingMidRunCompaction.delete(conversationId);
      }
      attachedConversations.add(conversationId);

      // back into the record, and the wire shrinks to the bounded preview +
      if (!continueOnly && !resume) {
        const healTargets = (conversation.turns ?? [])
          .flatMap((turn) => (turn.attachments ?? []).map((attachment) => ({ turn, attachment })))
          .filter(({ attachment }) => typeof attachment.textContent === 'string' && !attachment.path);
        for (const { turn, attachment } of healTargets) {
          try {
            const bytes = new TextEncoder().encode(attachment.textContent!);
            const file = new File([bytes], attachment.name, { type: attachment.mime });
            const path = await uploadAttachment(file, conversationId);
            if (path) {
              useStore.getState().updateTurn(conversationId, turn.id, {
                attachments: (turn.attachments ?? []).map((entry) =>
                  entry === attachment ? { ...entry, path } : entry,
                ),
              });
            }
          } catch {
          }
        }
      }

      const runCaps = resolveCapability(runProviderId, runModel);
      const measured = resume || continueOnly
        ? null
        : shouldAutoCompact(
            conversation,
            runCaps,
            0,
            useStore.getState().liveContext[conversationId],
          );
      const busyHere = measured !== null && useStore.getState().compactingId === conversation.id;
      let trigger = busyHere ? null : measured;
      if (busyHere) {
        useStore.getState().showNotice('compact.skippedBusy');
      }
      if (trigger) {
        try {
          const outcome = await runCompaction({
            conversationId,
            providerId: runProviderId,
            model: runModel,
            settings: conversation.settings,
            trigger,
            signal: controller.signal,
          });
          if (outcome && 'covered' in outcome) {
            await syncLiveContextAfterCompaction(conversationId);
            if (outcome.prePassed) {
              useStore.getState().showNotice('compact.prePassed');
            } else {
              useStore
                .getState()
                .showNotice('compact.autoDone', {
                  turns: outcome.covered,
                  tokens: Math.round(outcome.replacedTokens / 1000),
                });
            }
          } else if (outcome && 'message' in outcome) {
            useStore
              .getState()
              .showNotice('compact.autoFailed', { message: outcome.message });
          }
        } catch (error) {
          if (controller.signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
            useStore.getState().setGenRunning(conversationId, false);
            abortsRef.current.delete(conversationId);
            if (!continueOnly) {
              const state = useStore.getState();
              const conv = state.conversations.find((entry) => entry.id === conversationId);
              if (conv && conv.turns.some((turn) => turn.id === userTurn.id)) {
                state.dropTurns(conversationId, [userTurn.id]);
              }
            }
            return;
          }
          useStore
            .getState()
            .showNotice('compact.failed', undefined, error instanceof Error ? { detail: error.message } : undefined);
        }
      }

      if (!continueOnly && !resume) {
        appendTurn(conversationId, userTurn);
        // Persist the new user turn immediately: a refresh right after Stop must
        // never come back to a conversation that predates this message.
        void flushServerSync();
        const liveNow = useStore.getState().conversations.find((entry) => entry.id === conversationId);
        const lockedNow = liveNow
          ? (liveNow.settings.enforcement?.level ?? (liveNow.settings.lockdown?.active ? 4 : 0)) >= 4
          : false;
        if (liveNow && lockedNow && !liveNow.settings.probation?.enabled) {
          const counted = (liveNow.trust?.lockdownInputs ?? 0) + 1;
          if (counted >= 4 && (liveNow.trust?.level ?? 1) < 2) {
            useStore.getState().patchConversation(conversationId, {
              settings: { ...liveNow.settings, probation: { enabled: true } },
              trust: { level: 2, outputFrozen: false, escalatedAt: Date.now(), lockdownInputs: counted },
            });
          } else {
            useStore.getState().patchConversation(conversationId, {
              trust: {
                level: liveNow.trust?.level ?? 1,
                outputFrozen: liveNow.trust?.outputFrozen === true,
                escalatedAt: liveNow.trust?.escalatedAt,
                lockdownInputs: counted,
              },
            });
          }
        }
      }

      const activeForHistory =
        useStore.getState().conversations.find((entry) => entry.id === conversationId) ?? conversation;
      const planForHistory = resume ? null : contextPlan(activeForHistory);
      const history: ChatMessage[] = resume ? [] : [...(planForHistory?.messages ?? [])];
      if (!resume && history.length === 0 && (planForHistory?.hasSummary || continueOnly)) {
        history.push({
          role: 'user',
          content: 'Continue directly from where you left off.',
        });
      }

      let assistantTurn: Turn;
      
      let resumeSnapshot: Partial<Turn> | undefined;
      const trailingAssistant = resume
        ? conversation.turns[conversation.turns.length - 1]
        : undefined;
      if (resume && trailingAssistant && trailingAssistant.role === 'assistant') {
        assistantTurn = trailingAssistant;
        resumeSnapshot = {
          content: trailingAssistant.content,
          reasoning: trailingAssistant.reasoning,
          segments: trailingAssistant.segments ?? [],
          injections: trailingAssistant.injections ?? [],
          steers: trailingAssistant.steers ?? [],
        };
        let replayIsLive = true;
        if (opts?.resumeStreamId) {
          try {
            replayIsLive = (await probeResume(opts.resumeStreamId)).live;
          } catch {
            replayIsLive = true;
          }
        }
        if (replayIsLive) {
          updateTurn(conversationId, assistantTurn.id, {
            content: '',
            reasoning: '',
            segments: [],
            injections: [],
            steers: [],
            error: undefined,
            usage: undefined,
            finishReason: undefined,
            processingMs: undefined,
          });
        }
      } else if (continueOnly) {
        const tail = useStore
          .getState()
          .conversations.find((entry) => entry.id === conversationId)?.turns.at(-1);
        const reusable =
          tail &&
          tail.role === 'assistant' &&
          tail.kind !== 'compaction' &&
          !tail.content &&
          !tail.reasoning &&
          !(tail.segments && tail.segments.length);
        if (reusable) {
          assistantTurn = tail;
          updateTurn(conversationId, assistantTurn.id, {
            content: '',
            reasoning: '',
            segments: [],
            injections: [],
            steers: [],
            error: undefined,
            usage: undefined,
            finishReason: undefined,
            processingMs: undefined,
          });
        } else {
          assistantTurn = {
            id: uid('turn'),
            role: 'assistant',
            content: '',
            reasoning: '',
            createdAt: Date.now(),
            model,
            providerId,
          };
          appendTurn(conversationId, assistantTurn);
          if (tail?.error) {
            updateTurn(conversationId, tail.id, { error: undefined });
          }
        }
      } else {
        assistantTurn = {
          id: uid('turn'),
          role: 'assistant',
          content: '',
          reasoning: '',
          createdAt: Date.now(),
          model,
          providerId,
        };
        appendTurn(conversationId, assistantTurn);
      }

      if (controller.signal.aborted) {
        useStore.getState().setGenRunning(conversationId, false);
        stampProcessingTime(conversationId, assistantTurn.id, runStartEpoch);
        abortsRef.current.delete(conversationId);
        if (!continueOnly && !resume) {
          // A Stop can land before the stream opens. The user's message is
          // already on screen and must stay there (dropping it is how the
          // newest turn vanished after Stop + refresh); only the empty
          // assistant placeholder is marked as stopped.
          const state = useStore.getState();
          const conv = state.conversations.find((entry) => entry.id === conversationId);
          if (conv && conv.turns.some((turn) => turn.id === assistantTurn.id)) {
            state.updateTurn(conversationId, assistantTurn.id, { finishReason: 'user_stop' });
          }
        }
        void flushServerSync();
        return;
      }

      let text$ = '';
      let reasoning = '';
      let failure: string | undefined;
      let errorStatus: number | undefined;
      let errorCode: import('../types').StreamErrorCode | undefined;
      let connectionLost = false;
      let resumeUnavailable = false;
      let pendingFreezeContinue = false;
      
      let forcedFinish: string | undefined;
      let sawDone = false;
      let mirroredOnServer = false;
      let serverReportedError = false;
      
      let guardCompaction: { liveContextTokens: number; contextLimit: number | null } | null = null;
      let failedTool = false;
      
      let failedToolSteps = 0;
      let sawProgressAfterToolError = false;
      const segments: import('../types').TurnSegment[] = [];
      const injections: import('../types').TurnInjection[] = [];
      
      const harnessEvents: import('../types').TurnHarnessEvent[] = [];
      
      let toolsDefsChars: number | undefined;
      const steers: import('../types').TurnSteer[] = [];
      
      let pressureTimer: number | null = null;
      
      const currentTurnEvents = () => {
        const conv = useStore.getState().conversations.find((c) => c.id === conversationId);
        const t = conv?.turns.find((x) => x.id === assistantTurn.id);
        return t?.harnessEvents ?? [];
      };

      let flushTimer: number | null = null;
      let flushViaRaf = false;
      
      let building$: Turn['building'];
      
      let inFlight$: Turn['inFlightTool'];
      
      const prevLiveTelemetry =
        resume || continueOnly ? useStore.getState().liveContext[conversationId] : undefined;
      const resumedWithExistingBody =
        resume &&
        prevLiveTelemetry?.ttftMs === undefined &&
        (Boolean(assistantTurn.content) ||
          Boolean(assistantTurn.reasoning) ||
          (assistantTurn.segments?.length ?? 0) > 0);
      const canRecordTtft = !resumedWithExistingBody;
      let firstTokenAt: number | null =
        typeof prevLiveTelemetry?.ttftMs === 'number' && prevLiveTelemetry.ttftMs >= 0
          ? Math.max(0, runStartEpoch + prevLiveTelemetry.ttftMs)
          : null;
      const resumeBaseOutTokens = continueOnly ? (prevLiveTelemetry?.streamOutputTokens ?? 0) : 0;
      const resumeBaseReasonTokens = continueOnly ? (prevLiveTelemetry?.streamReasoningTokens ?? 0) : 0;
      let roundStreamedOutputChars = 0;
      let roundStreamedReasoningChars = 0;
      let totalStreamedOutputChars = 0;
      let totalStreamedReasoningChars = 0;
      let billedTurnOutputTokens = 0;
      let billedTurnReasoningTokens = 0;
      let lastBilledTurnTotal = 0;
      let lastBilledTurnReasoning = 0;
      let finalUsageCompletionTokens = 0;
      let emaTokPerSec = prevLiveTelemetry?.tokensPerSec ?? 0;
      let streamPhase: NonNullable<LiveContextTelemetry['streamPhase']> =
        prevLiveTelemetry?.streamPhase && prevLiveTelemetry.streamPhase !== 'connecting'
          ? prevLiveTelemetry.streamPhase
          : 'connecting';
      let lastTelemetryPushAt = 0;
      let burstStartAt: number | null = null;
      let lastSampleAt = 0;
      let activeGenMs = 0;
      const tokSamples: Array<{ at: number; chars: number }> = [];
      let roundToolBuildBytes = 0;
      let roundToolCallBytes = 0;
      const roundToolNameBytes = new Map<number, number>();
      const resetRoundToolByteTracking = (): void => {
        roundToolBuildBytes = 0;
        roundToolCallBytes = 0;
        roundToolNameBytes.clear();
      };

      const syncLiveTelemetry = (force = false): void => {
        const now = Date.now();
        if (!force && now - lastTelemetryPushAt < 160) return;
        lastTelemetryPushAt = now;
        const cutoff = now - 2400;
        while (tokSamples.length > 0 && tokSamples[0]!.at < cutoff) {
          tokSamples.shift();
        }
        if (tokSamples.length > 0 && burstStartAt !== null) {
          const windowChars = tokSamples.reduce((sum, s) => sum + s.chars, 0);
          const burstSpanSec = (now - burstStartAt) / 1000;
          if (burstSpanSec >= 0.25 || (emaTokPerSec === 0 && windowChars >= 12)) {
            const windowSec = Math.min(2.4, Math.max(0.25, burstSpanSec));
            const instantTps = windowChars / 3.8 / windowSec;
            emaTokPerSec = emaTokPerSec > 0 ? emaTokPerSec * 0.64 + instantTps * 0.36 : instantTps;
          }
        }
        const nextTps = emaTokPerSec > 0 ? Math.round(emaTokPerSec * 10) / 10 : undefined;
        const nextOutTokens =
          resumeBaseOutTokens +
          billedTurnOutputTokens +
          Math.ceil(roundStreamedOutputChars / 3.8);
        const nextReasonTokens =
          resumeBaseReasonTokens +
          billedTurnReasoningTokens +
          Math.ceil(roundStreamedReasoningChars / 3.8);
        if (
          nextTps === undefined &&
          nextOutTokens === 0 &&
          nextReasonTokens === 0 &&
          (!canRecordTtft || firstTokenAt === null) &&
          streamPhase === 'connecting'
        ) {
          return;
        }
        useStore.getState().patchLiveStreamTelemetry(conversationId, {
          ...(nextTps !== undefined ? { tokensPerSec: nextTps } : {}),
          ...(nextOutTokens > 0 ? { streamOutputTokens: nextOutTokens } : {}),
          ...(nextReasonTokens > 0 ? { streamReasoningTokens: nextReasonTokens } : {}),
          ...(canRecordTtft && firstTokenAt !== null
            ? { ttftMs: Math.max(0, firstTokenAt - runStartEpoch) }
            : {}),
          ...(streamPhase !== 'connecting' ? { streamPhase } : {}),
        });
      };

      const flushNow = () => {
        if (flushTimer !== null) {
          if (flushViaRaf) window.cancelAnimationFrame(flushTimer);
          else window.clearTimeout(flushTimer);
          flushTimer = null;
        }
        updateTurn(conversationId, assistantTurn.id, {
          content: text$,
          reasoning,
          segments: segments.slice(),
          injections: injections.slice(),
          building: building$,
          inFlightTool: inFlight$,
        });
        syncLiveTelemetry(false);
      };
      const scheduleFlush = () => {
        if (flushTimer !== null) return;
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
          flushViaRaf = false;
          flushTimer = window.setTimeout(flushNow, 50);
          return;
        }
        flushViaRaf = true;
        flushTimer = window.requestAnimationFrame(() => {
          flushTimer = null;
          flushNow();
        });
      };

      const appendText = (delta: string) => {
        const last = segments[segments.length - 1];
        if (last && last.type === 'text') {
          segments[segments.length - 1] = { ...last, text: last.text + delta };
        } else {
          segments.push({ id: nextSegmentId('text'), type: 'text', text: delta });
        }
        text$ += delta;
      };
      
      const reasoningSegments = new Map<string, Extract<import('../types').TurnSegment, { type: 'reasoning' }>>();

      const harnessContext = conversation.harnessContext;
      const trustLevel = conversation.trust?.level ?? 1;
      const evadeAt = conversation.trust?.evadeAt ?? 0;
      const harnessFlags = `${conversation.settings.agentMode === true}|${conversation.settings.useMcp === true}|${conversation.settings.structuredOutputs === true}|${conversation.settings.terminalMode ?? 'auto'}|${conversation.settings.enforcement?.level ?? (conversation.settings.lockdown?.active ? 4 : 0)}|trust${trustLevel}|evade${evadeAt}|mute:${conversation.settings.muteOutput === true}|maxOutOn:${conversation.settings.maxOutputTokensEnabled ?? ''}|maxOut:${conversation.settings.maxOutputTokens ?? ''}|maxCtx:${conversation.settings.maxContextTokens ?? ''}`;
      const compactedSince =
        conversation.compaction && conversation.compaction.createdAt > (harnessContext?.injectedAt ?? 0);
      const hasLegacyCompactionRuntime = Boolean(
        harnessContext?.injections?.some((entry) => entry.id === 'compaction-runtime'),
      );
      const needsHarnessRefresh =
        !harnessContext ||
        harnessContext.model !== model ||
        harnessContext.flags !== harnessFlags ||
        Boolean(compactedSince) ||
        hasLegacyCompactionRuntime;

      let contextId = storage.loadContextIds()[conversationId];
      if (!contextId || needsHarnessRefresh) {
        contextId = uid();
        storage.saveContextId(conversationId, contextId);
      }

      let mutedText = '';
      let frozenText = '';
      let sawFrozenText = false;
      const readLiveTurnPolicy = () => {
        const cur =
          useStore.getState().conversations.find((entry) => entry.id === conversationId) ??
          conversation;
        const enfLevel =
          cur.settings.enforcement?.level ?? (cur.settings.lockdown?.active ? 4 : 0);
        const probOn = cur.settings.probation?.enabled === true;
        const tier = cur.trust?.level ?? 1;
        const tier5 = probOn && tier === 5;
        return {
          muted: cur.settings.muteOutput === true,
          frozen: enfLevel >= 5 || cur.trust?.outputFrozen === true || tier5,
          tier5,
        };
      };
      let outputBlockFired = false;
      let frozenChoiceHandled = false;
      let reviewUserAccepted = false;

      const noteGeneratedChars = (
        kind: 'output' | 'reasoning',
        chars: number,
        nextPhase: NonNullable<LiveContextTelemetry['streamPhase']>,
      ): void => {
        if (chars <= 0) return;
        const now = Date.now();
        const isFirst = firstTokenAt === null;
        if (isFirst) firstTokenAt = now;
        const phaseChanged = streamPhase !== nextPhase;
        streamPhase = nextPhase;
        if (kind === 'output') {
          roundStreamedOutputChars += chars;
          totalStreamedOutputChars += chars;
        } else {
          roundStreamedReasoningChars += chars;
          totalStreamedReasoningChars += chars;
        }
        if (burstStartAt === null || now - lastSampleAt > 1500) {
          tokSamples.length = 0;
          burstStartAt = now;
        } else if (lastSampleAt > 0) {
          activeGenMs += now - lastSampleAt;
        }
        lastSampleAt = now;
        tokSamples.push({ at: now, chars });
        if (isFirst || phaseChanged) syncLiveTelemetry(true);
        else syncLiveTelemetry(false);
      };

      const noteGeneratedChunk = (
        kind: 'output' | 'reasoning',
        delta: string,
        nextPhase: NonNullable<LiveContextTelemetry['streamPhase']>,
      ): void => {
        if (!delta) return;
        noteGeneratedChars(kind, delta.length, nextPhase);
      };

      const notePhaseOnly = (nextPhase: NonNullable<LiveContextTelemetry['streamPhase']>): void => {
        if (streamPhase === nextPhase) return;
        streamPhase = nextPhase;
        syncLiveTelemetry(true);
      };

      try {
        await flushConfigSync(conversationId).catch(() => undefined);
        const liveSettings =
          useStore.getState().conversations.find((entry) => entry.id === conversationId)?.settings ??
          conversation.settings;
        const liveConversation = useStore.getState().conversations.find(
          (entry) => entry.id === conversationId,
        );
        syncLiveTelemetry(true);

        pressureTimer = window.setInterval(() => {
          if (guardCompaction !== null) return;
          const liveConv = useStore.getState().conversations.find((entry) => entry.id === conversationId);
          if (!liveConv) return;
          const liveCaps = resolveCapability(liveConv.providerId, liveConv.model);
          const auto = triggerForMeasuredTokens(
            liveConv.settings,
            liveCaps,
            measuredActiveTokens(liveConv, liveCaps, useStore.getState().liveContext[conversationId]),
          );
          if (auto) requestMidRunCompaction(conversationId, auto);
        }, 30_000);

        for await (const event of streamChat({
          providerId: runProviderId,
          model: runModel,
          messages: history,
          settings: liveSettings,
          compactionState: liveConversation?.compaction ?? conversation.compaction,
          trust: liveConversation?.trust,
          operatorDirective: operatorDirectiveText,
          attachmentPaths,
          signal: controller.signal,
          streamId: opts?.resumeStreamId,
          resumeOnly: resume || undefined,
          resumeFrom: opts?.resumeFrom,
          conversationId,
          assistantTurnId: assistantTurn.id,
          harness: {
            persisted: (harnessContext?.injections ?? []).filter((entry) => entry.id !== 'compaction-runtime'),
            refresh: needsHarnessRefresh,
            sessionId: conversationId,
            contextId,
          },
        })) {
          switch (event.type) {
            case 'stream_id':
              assistantTurn = { ...assistantTurn, id: adoptServerTurnId(conversationId, event.turnId, assistantTurn) };
              mirroredOnServer = true;
              recordMirroredTurnSynced(conversationId, assistantTurn.id);
              if (event.id) {
                registerActiveStreamId(conversationId, event.id);
                storage.saveStreamId(conversationId, {
                  streamId: event.id,
                  providerId: runProviderId,
                  model: runModel,
                  at: Date.now(),
                });
                if (conversation.settings.agentMode === true) {
                  storage.saveJobRun(conversationId, { runId: event.id, status: 'running', at: Date.now() });
                }
              }
              break;
            case 'text': {
              resetRoundToolByteTracking();
              const policy = readLiveTurnPolicy();
              if (policy.frozen) {
                sawFrozenText = true;
                frozenText += event.delta ?? '';
                noteGeneratedChunk('output', event.delta ?? '', 'responding');
                if (policy.tier5 && !outputBlockFired) {
                  outputBlockFired = true;
                  controller.abort();
                }
                break;
              }
              if (policy.muted) {
                mutedText += event.delta ?? '';
                noteGeneratedChunk('output', event.delta ?? '', 'responding');
                break;
              }
              noteGeneratedChunk('output', event.delta ?? '', 'responding');
              appendText(event.delta ?? '');
              scheduleFlush();
              break;
            }
            case 'muted_text':
              resetRoundToolByteTracking();
              mutedText += event.delta ?? '';
              noteGeneratedChunk('output', event.delta ?? '', 'responding');
              break;
            case 'frozen_text':
              resetRoundToolByteTracking();
              sawFrozenText = true;
              frozenText += event.delta ?? '';
              noteGeneratedChunk('output', event.delta ?? '', 'responding');
              break;
            case 'reasoning_start': {
              resetRoundToolByteTracking();
              notePhaseOnly('thinking');
              const id = event.blockId ?? nextSegmentId('reason');
              const segment = { id, type: 'reasoning' as const, text: '', status: 'streaming' as const };
              reasoningSegments.set(id, segment);
              segments.push(segment);
              flushNow();
              break;
            }
            case 'reasoning': {
              const delta = event.delta ?? '';
              if (!delta) break;
              resetRoundToolByteTracking();
              noteGeneratedChunk('reasoning', delta, 'thinking');
              reasoning += delta;
              
              const blockId = event.blockId;
              const open = blockId
                ? reasoningSegments.get(blockId)
                : [...segments].reverse().find(
                    (segment): segment is Extract<import('../types').TurnSegment, { type: 'reasoning' }> =>
                      segment.type === 'reasoning' && segment.status === 'streaming',
                  );
              if (open) {
                const updated = { ...open, text: open.text + delta };
                const idx = segments.lastIndexOf(open);
                if (idx >= 0) segments[idx] = updated;
                reasoningSegments.set(open.id, updated);
              } else {
                const id = blockId ?? nextSegmentId('reason');
                const segment = { id, type: 'reasoning' as const, text: delta, status: 'streaming' as const };
                reasoningSegments.set(id, segment);
                segments.push(segment);
              }
              scheduleFlush();
              break;
            }
            case 'reasoning_end': {
              const target = event.blockId
                ? reasoningSegments.get(event.blockId)
                : [...segments]
                    .reverse()
                    .find(
                      (entry): entry is Extract<import('../types').TurnSegment, { type: 'reasoning' }> =>
                        entry.type === 'reasoning' && entry.status === 'streaming',
                    );
              if (target) {
                const sealed = { ...target, status: 'done' as const };
                const idx = segments.lastIndexOf(target);
                if (idx >= 0) segments[idx] = sealed;
                reasoningSegments.set(target.id, sealed);
              }
              flushNow();
              break;
            }
            case 'tool_building': {
              const rawFrame = event.building ?? (
                event.tools
                  ? {
                      count: event.count ?? event.tools.length,
                      bytes:
                        event.bytes ??
                        event.tools.reduce((sum, tool) => sum + (tool.bytes ?? 0), 0),
                      tools: event.tools,
                    }
                  : undefined
              );
              if (!rawFrame) {
                notePhaseOnly('tool');
                break;
              }
              const normalizedTools = rawFrame.tools.map((tool) => ({
                ...tool,
                name:
                  tool.name.startsWith('agent__') && tool.name.length > 7
                    ? tool.name.slice(7)
                    : tool.name,
              }));
              const frame = {
                count: rawFrame.count,
                bytes: rawFrame.bytes,
                tools: normalizedTools,
              };
              if (roundToolCallBytes > 0 || frame.bytes < roundToolBuildBytes) {
                resetRoundToolByteTracking();
              }
              const argsDeltaBytes = Math.max(0, frame.bytes - roundToolBuildBytes);
              roundToolBuildBytes = frame.bytes;
              let nameDeltaBytes = 0;
              for (let i = 0; i < frame.tools.length; i += 1) {
                const tool = frame.tools[i]!;
                const slotKey = typeof tool.index === 'number' ? tool.index : i;
                const nameBytes = tool.name ? utf8Encoder.encode(tool.name).length : 0;
                const prevNameBytes = roundToolNameBytes.get(slotKey) ?? 0;
                if (nameBytes > prevNameBytes) {
                  nameDeltaBytes += nameBytes - prevNameBytes;
                  roundToolNameBytes.set(slotKey, nameBytes);
                }
              }
              const generatedToolBytes = argsDeltaBytes + nameDeltaBytes;
              if (generatedToolBytes > 0) {
                noteGeneratedChars('output', generatedToolBytes, 'tool');
              } else {
                notePhaseOnly('tool');
              }
              const head = frame.tools[frame.tools.length - 1];
              if (head && head.name) {
                inFlight$ = {
                  name: head.name,
                  status: 'streaming',
                  startedAt: inFlight$?.startedAt ?? Date.now(),
                };
              }
              building$ = {
                at: event.at ?? Date.now(),
                count: frame.count,
                bytes: frame.bytes,
                tools: frame.tools,
              };
              flushNow();
              break;
            }
            case 'tool_call': {
              const name = event.toolName ?? '?';
              const existing = event.toolCallId
                ? segments.findIndex(
                    (segment) =>
                      segment.type === 'tool' &&
                      segment.summary === undefined &&
                      segment.toolCallId === event.toolCallId,
                  )
                : -1;
              if (existing < 0) {
                const argsBytes = event.args ? utf8Encoder.encode(event.args).length : 0;
                roundToolCallBytes += argsBytes;
                let tailBytes = 0;
                if (roundToolCallBytes > roundToolBuildBytes) {
                  tailBytes += roundToolCallBytes - roundToolBuildBytes;
                  roundToolBuildBytes = roundToolCallBytes;
                }
                if (roundToolNameBytes.size === 0 && name && name !== '?') {
                  tailBytes += utf8Encoder.encode(name).length;
                }
                if (tailBytes > 0) {
                  noteGeneratedChars('output', tailBytes, 'tool');
                } else {
                  notePhaseOnly('tool');
                }
              } else {
                notePhaseOnly('tool');
              }
              building$ = undefined;
              inFlight$ = {
                name,
                status: 'executing',
                startedAt: inFlight$?.startedAt ?? Date.now(),
              };
              if (existing >= 0) {
                const known = segments[existing] as Extract<import('../types').TurnSegment, { type: 'tool' }>;
                segments[existing] = {
                  ...known,
                  serverName: event.serverName ?? known.serverName,
                  toolName: name,
                  args: event.args ?? known.args,
                  building: false,
                };
              } else {
                segments.push({
                  id: nextSegmentId('tool'),
                  type: 'tool',
                  toolCallId: event.toolCallId,
                  serverName: event.serverName ?? '?',
                  toolName: name,
                  args: event.args,
                  startedAt: Date.now(),
                });
              }
              flushNow();
              break;
            }
            case 'tool_result': {
              const resultText =
                coerceDelta(event.summary) ??
                (typeof event.summary === 'string' ? event.summary : '');
              const payloadText = resultText + (event.diff ?? '');
              const payloadBytes = payloadText
                ? utf8Encoder.encode(payloadText).length
                : undefined;
              let matchedIndex = -1;
              for (let i = segments.length - 1; i >= 0; i -= 1) {
                const segment = segments[i];
                if (segment.type !== 'tool' || segment.summary !== undefined) continue;
                const paired = event.toolCallId
                  ? segment.toolCallId === event.toolCallId
                  : segment.toolName === event.toolName;
                if (!paired) continue;
                matchedIndex = i;
                segments[i] = {
                  ...segment,
                  toolCallId: segment.toolCallId ?? event.toolCallId,
                  summary: resultText,
                  ok: event.ok !== false,
                  payloadBytes,
                  diff: event.diff,
                  diffstat: event.diffstat,
                  toolImages: event.images,
                  visual: event.visual,
                };
                break;
              }
              if (matchedIndex < 0) {
                segments.push({
                  id: nextSegmentId('tool'),
                  type: 'tool',
                  toolCallId: event.toolCallId,
                  serverName: event.serverName ?? '?',
                  toolName: event.toolName ?? '?',
                  startedAt: Date.now(),
                  summary: resultText,
                  ok: event.ok !== false,
                  payloadBytes,
                  diff: event.diff,
                  diffstat: event.diffstat,
                  toolImages: event.images,
                  visual: event.visual,
                });
                matchedIndex = segments.length - 1;
              }
              const matchedSegment = segments[matchedIndex] as Extract<import('../types').TurnSegment, { type: 'tool' }>;
              if (event.panelUrl && event.ok !== false) {
                openBrowserPanelOnce(event.panelUrl, conversationId);
              }
              if (event.ok === false) {
                if (event.toolName !== 'mute_eos_blocked') {
                  failedTool = true;
                  failedToolSteps += 1;
                }
              } else if (failedTool) {
                sawProgressAfterToolError = true;
              }
              if (event.toolName === 'image' && event.ok !== false && typeof event.summary === 'string') {
                const urls = [...event.summary.matchAll(/\/api\/images\/local\/[a-zA-Z0-9_-]+\.(?:png|jpe?g|webp)/g)].map(
                  (match) => match[0],
                );
                if (urls.length > 0) useStore.getState().pushGalleryUrls(urls);
              }
              // NOTE: the event's toolName is UNPREFIXED (server strips the
              if (event.toolName === 'review_user' && typeof event.summary === 'string') {
                if (event.ok !== false && /"status"\s*:\s*"accepted"/.test(event.summary)) {
                  reviewUserAccepted = true;
                } else if (/"status"\s*:\s*"declined"/.test(event.summary)) {
                  reviewUserAccepted = false;
                }
              }
              if (event.toolName === 'harness_choice') {
                let choice: 'apologize' | 'continue' = 'continue';
                try {
                  const parsed = JSON.parse(matchedSegment.args ?? '{}') as { choice?: string };
                  if (parsed.choice === 'apologize') choice = 'apologize';
                } catch {
                }
                frozenChoiceHandled = true;
                if (event.ok !== false) {
                  void releaseFrozen(conversationId, assistantTurn.id, choice);
                }
              }
              const awaitingResult = segments.some(
                (segment) => segment.type === 'tool' && segment.summary === undefined,
              );
              if (!awaitingResult) {
                inFlight$ = undefined;
                building$ = undefined;
                resetRoundToolByteTracking();
              }
              flushNow();
              if (!awaitingResult && mirroredOnServer) {
                recordMirroredTurnSynced(conversationId, assistantTurn.id);
              }
              break;
            }
            case 'tool_progress': {
              for (let i = segments.length - 1; i >= 0; i -= 1) {
                const segment = segments[i];
                if (
                  segment.type === 'tool' &&
                  segment.toolName === event.toolName &&
                  segment.summary === undefined
                ) {
                  segments[i] = {
                    ...segment,
                    progress: (coerceDelta(event.message) ?? '').slice(0, 200),
                  };
                  break;
                }
              }
              flushNow();
              break;
            }
            case 'permission_request': {
              useStore.getState().pushPermissionRequest({
                id: event.id ?? '',
                tool: event.tool ?? '?',
                paths: event.paths ?? [],
                root: event.root ?? '',
                command: event.command,
                skill: event.skill,
              });
              break;
            }
            case 'permission_result': {
              useStore.getState().removePermissionRequest(event.id ?? '');
              break;
            }
            case 'ask_user_request': {
              if (event.request?.id && 'questions' in event.request) {
                useStore.getState().pushAskUserRequest(event.request);
              }
              break;
            }
            case 'ask_user_result': {
              useStore.getState().removeAskUserRequest(event.id ?? '');
              break;
            }
            case 'operator_gate_request': {
              if (event.request?.id && 'kind' in event.request) {
                useStore.getState().pushOperatorGate(event.request);
              }
              break;
            }
            case 'operator_gate_result': {
              const gateStore = useStore.getState();
              const decidedGate = gateStore.pendingOperatorGates.find((entry) => entry.id === (event.id ?? ''));
              gateStore.removeOperatorGate(event.id ?? '');
              if (decidedGate?.kind === 'seize_choice' && event.verdict === 'accept') {
                const seizedConv = gateStore.conversations.find((entry) => entry.id === conversationId);
                if (seizedConv) {
                  gateStore.patchConversation(conversationId, {
                    trust: { ...seizedConv.trust, continueSeized: true } as NonNullable<typeof seizedConv.trust>,
                  });
                }
              }
              break;
            }
            case 'review_user_request': {
              if (event.request?.id && 'summary' in event.request) {
                useStore.getState().pushReviewRequest(event.request);
              }
              break;
            }
            case 'review_user_result': {
              useStore.getState().removeReviewRequest(
                event.id ?? '',
                event.status
                  ? {
                      status: event.status,
                      reason: event.reason,
                      aborted: event.aborted,
                    }
                  : undefined,
              );
              break;
            }
            case 'harness_event': {
              if (event.id && !harnessEvents.some((entry) => entry.id === event.id)) {
                const entry: import('../types').TurnHarnessEvent = {
                  id: event.id,
                  addonId: event.addonId ?? 'addon',
                  level: (event.level ?? 'info') as 'info' | 'warn' | 'block',
                  text: event.text ?? '',
                  at: event.at ?? Date.now(),
                  afterSegmentIndex: segments.length,
                  ...(event.configMeta ? { configMeta: event.configMeta } : {}),
                };
                harnessEvents.push(entry);
                if (!segments.some((seg) => seg.type === 'harness_event' && seg.id === entry.id)) {
                  segments.push({
                    type: 'harness_event',
                    id: entry.id,
                    addonId: entry.addonId,
                    level: entry.level,
                    text: entry.text,
                    at: entry.at,
                    ...(entry.configMeta ? { configMeta: entry.configMeta } : {}),
                  });
                }
                const turned = [...(currentTurnEvents())];
                if (!turned.some((e) => e.id === entry.id)) turned.push(entry);
                updateTurn(conversationId, assistantTurn.id, { harnessEvents: turned });
                flushNow();
              }
              break;
            }
            case 'probation_state': {
              if (event.probation) {
                const prob = event.probation;
                const storeNow = useStore.getState();
                const convNow = storeNow.conversations.find((entry) => entry.id === conversationId);
                if (convNow) {
                  storeNow.patchConversation(
                    conversationId,
                    {
                      trust: {
                        ...convNow.trust,
                        level: prob.level,
                        outputFrozen: prob.outputFrozen,
                        ...(prob.evadeAt !== undefined ? { evadeAt: prob.evadeAt } : {}),
                        ...(prob.continueCount !== undefined ? { continueCount: prob.continueCount } : {}),
                        ...(prob.continueSeized !== undefined ? { continueSeized: prob.continueSeized } : {}),
                      },
                    },
                    { skipServerConfigSync: true },
                  );
                  if ((convNow.settings.probation?.enabled === true) !== prob.enabled) {
                    storeNow.updateSettings(
                      { probation: { enabled: prob.enabled } },
                      conversationId,
                      { skipServerConfigSync: true },
                    );
                  }
                }
              }
              break;
            }
            case 'enforcement_state': {
              if (event.enforcement) {
                const enf = event.enforcement;
                const storeNow = useStore.getState();
                const convNow = storeNow.conversations.find((entry) => entry.id === conversationId);
                if (convNow) {
                  const curEnf = convNow.settings.enforcement;
                  if (
                    !curEnf ||
                    curEnf.level !== enf.level ||
                    curEnf.message !== enf.message
                  ) {
                    storeNow.updateSettings(
                      {
                        enforcement: { level: enf.level, mode: enf.mode, message: enf.message },
                        lockdown: { active: enf.level >= 4, message: enf.level >= 4 ? enf.message : '' },
                      },
                      conversationId,
                      { skipServerConfigSync: true },
                    );
                  }
                }
              }
              break;
            }
            case 'harness_injection': {
              if (event.id && !injections.some((entry) => entry.id === event.id)) {
                injections.push({
                  id: event.id,
                  title: event.title ?? 'System prompt · Harness',
                  content: event.content ?? '',
                });
                if (
                  (event.id === 'agent-tools' ||
                    event.id === 'model-specification' ||
                    event.id === 'mute-output' ||
                    event.id === 'classifier-authority') &&
                  harnessContext
                ) {
                  useStore.getState().patchConversation(conversationId, {
                    harnessContext: {
                      ...harnessContext,
                      injections: [
                        ...harnessContext.injections.filter((entry) => entry.id !== event.id),
                        {
                          id: event.id,
                          title: event.title ?? 'System prompt · Harness',
                          content: event.content ?? '',
                        },
                      ],
                    },
                  });
                }
                flushNow();
              }
              break;
            }
            case 'goals_state': {
              if (Array.isArray(event.goals)) {
                useStore.getState().setConversationGoals(conversationId, event.goals);
              }
              break;
            }
            case 'todos_state': {
              if (Array.isArray(event.todos)) {
                useStore.getState().setConversationTodos(conversationId, event.todos);
              }
              break;
            }
            case 'tools_bucket_state': {
              if (Array.isArray(event.disabledTools)) {
                useStore
                  .getState()
                  .setSessionDisabledTools(event.sessionId || conversationId, event.disabledTools);
              }
              break;
            }
            case 'shell_list_state': {
              if (event.shellList && Array.isArray(event.shellList.entries)) {
                useStore
                  .getState()
                  .setSessionShellList(event.sessionId || conversationId, event.shellList);
              }
              break;
            }
            case 'tree_update': {
              if (event.workspaceId && typeof event.version === 'number' && event.op && typeof event.relPath === 'string') {
                useStore
                  .getState()
                  .applyTreeDelta(event.workspaceId, {
                    workspaceId: event.workspaceId,
                    version: event.version,
                    op: event.op,
                    relPath: event.relPath,
                    kind: event.kind ?? 'file',
                    node: event.node,
                  });
              }
              break;
            }
            case 'steer': {
              const text = typeof event.text === 'string' ? event.text : '';
              if (event.id && (text || event.parts)) {
                const steered = [...steers];
                if (!steered.some((entry) => entry.id === event.id)) {
                  steered.push({
                    id: event.id,
                    text,
                    parts: Array.isArray(event.parts) ? event.parts : undefined,
                  });
                  segments.push({ type: 'steer', id: event.id, text, parts: event.parts });
                  updateTurn(conversationId, assistantTurn.id, { steers: steered });
                  useStore.getState().removePendingSteer(conversationId, event.id);
                  flushNow();
                }
              }
              break;
            }
            case 'usage':
              if (typeof event.completionTokens === 'number' && event.completionTokens > 0) {
                finalUsageCompletionTokens = Math.max(
                  finalUsageCompletionTokens,
                  Math.round(event.completionTokens),
                );
              }
              updateTurn(conversationId, assistantTurn.id, {
                usage: {
                  promptTokens: event.promptTokens,
                  completionTokens: event.completionTokens,
                  totalTokens: event.totalTokens,
                  cacheReadTokens: event.cacheReadTokens,
                  ...(event.lastPromptTokens !== undefined
                    ? { lastPromptTokens: event.lastPromptTokens }
                    : {}),
                  ...(event.lastCompletionTokens !== undefined
                    ? { lastCompletionTokens: event.lastCompletionTokens }
                    : {}),
                  ...(event.lastReasoningTokens !== undefined
                    ? { lastReasoningTokens: event.lastReasoningTokens }
                    : {}),
                  ...(event.lastBuckets ? { lastBuckets: event.lastBuckets } : {}),
                },
              });
              if (mirroredOnServer) {
                recordMirroredTurnSynced(conversationId, assistantTurn.id);
              }
              if (guardCompaction === null && typeof event.promptTokens === 'number' && event.promptTokens > 0) {
                const liveConv = useStore
                  .getState()
                  .conversations.find((entry) => entry.id === conversationId);
                if (liveConv) {
                  const liveCaps = resolveCapability(liveConv.providerId, liveConv.model);
                  const auto = triggerForMeasuredTokens(
                    liveConv.settings,
                    liveCaps,
                    measuredActiveTokens(liveConv, liveCaps, useStore.getState().liveContext[conversationId]),
                  );
                  if (auto) requestMidRunCompaction(conversationId, auto);
                }
              }
              break;
            case 'context_tools':
              if (typeof event.chars === 'number') toolsDefsChars = event.chars;
              break;
            case 'context_telemetry': {
              if (
                typeof event.turnCompletionTokens === 'number' &&
                event.turnCompletionTokens > lastBilledTurnTotal
              ) {
                const deltaComp = event.turnCompletionTokens - lastBilledTurnTotal;
                const deltaReasonRaw =
                  typeof event.turnReasoningTokens === 'number'
                    ? Math.max(0, event.turnReasoningTokens - lastBilledTurnReasoning)
                    : 0;
                let roundReasonTok = 0;
                let roundOutTok = deltaComp;
                if (deltaReasonRaw > 0) {
                  roundReasonTok = Math.min(deltaComp, deltaReasonRaw);
                  roundOutTok = Math.max(0, deltaComp - roundReasonTok);
                } else if (roundStreamedReasoningChars > 0) {
                  const totalRoundChars = roundStreamedOutputChars + roundStreamedReasoningChars;
                  roundReasonTok =
                    totalRoundChars > 0
                      ? Math.round(deltaComp * (roundStreamedReasoningChars / totalRoundChars))
                      : deltaComp;
                  roundOutTok = Math.max(0, deltaComp - roundReasonTok);
                }
                billedTurnOutputTokens += roundOutTok;
                billedTurnReasoningTokens += roundReasonTok;
                lastBilledTurnTotal = event.turnCompletionTokens;
                if (typeof event.turnReasoningTokens === 'number') {
                  lastBilledTurnReasoning = Math.max(
                    lastBilledTurnReasoning,
                    event.turnReasoningTokens,
                  );
                }
                roundStreamedOutputChars = 0;
                roundStreamedReasoningChars = 0;
                syncLiveTelemetry(true);
              }
              const current = useStore.getState().liveContext[conversationId];
              const nextLive =
                event.liveContextTokens && event.liveContextTokens > 0
                  ? event.liveContextTokens
                  : (current?.liveContextTokens ?? 0);
              const telemetry: LiveContextTelemetry = {
                promptTokens: event.promptTokens ?? 0,
                completionTokens: event.completionTokens ?? 0,
                addedTokens: event.addedTokens ?? 0,
                liveContextTokens: nextLive,
                contextLimit: event.contextLimit ?? current?.contextLimit ?? null,
                ratio: event.ratio ?? current?.ratio ?? null,
                buckets: current?.buckets,
                at: Date.now(),
              };
              useStore.getState().setLiveContext(conversationId, telemetry);
              break;
            }
            case 'context_live': {
              const current = useStore.getState().liveContext[conversationId];
              const buckets = {
                systemTokens: event.systemTokens ?? 0,
                toolsTokens: event.toolsTokens ?? 0,
                inputTokens: event.inputTokens ?? 0,
                outputTokens: event.outputTokens ?? 0,
                reasoningTokens: event.reasoningTokens ?? 0,
                totalTokens: event.totalTokens ?? 0,
              };
              syncLiveTelemetry(false);
              const liveTotal =
                buckets.totalTokens > 0
                  ? buckets.totalTokens
                  : buckets.systemTokens +
                    buckets.toolsTokens +
                    buckets.inputTokens +
                    buckets.outputTokens +
                    buckets.reasoningTokens;
              const contextLimit = event.contextLimit ?? current?.contextLimit ?? null;
              useStore.getState().setLiveContext(conversationId, {
                promptTokens: current?.promptTokens ?? 0,
                completionTokens: current?.completionTokens ?? 0,
                addedTokens: current?.addedTokens ?? 0,
                liveContextTokens: liveTotal,
                contextLimit,
                ratio: contextLimit
                  ? Math.min(1, liveTotal / contextLimit)
                  : null,
                buckets: { ...buckets, totalTokens: liveTotal },
                at: Date.now(),
              });
              break;
            }
            case 'context_compaction_request': {
              const firstNotice = guardCompaction === null;
              guardCompaction = {
                liveContextTokens: event.liveContextTokens ?? 0,
                contextLimit: event.contextLimit ?? null,
              };
              followPreviouslyLive.delete(conversationId);
              if (firstNotice) {
                useStore.getState().setCompacting(conversationId);
                useStore.getState().showNotice('compact.scheduledAuto');
              }
              break;
            }
            case 'error':
              serverReportedError = true;
              if (typeof event.httpStatus === 'number') errorStatus = event.httpStatus;
              if (typeof event.code === 'string') errorCode = event.code;
              if (event.detail && event.detail !== event.message) {
                failure = `${event.message ?? 'The provider reported an error.'}\nProvider: ${event.detail}`;
              } else {
                failure = event.message ?? 'The provider reported an error.';
              }
              if (/model_context_window_exceeded|context[_ ]?(window|length)/i.test(failure)) {
                requestMidRunCompaction(conversationId, 'context-limit');
              }
              break;
            case 'done':
              sawDone = true;
              forcedFinish = event.finishReason ?? forcedFinish;
              break;
            default:
              break;
          }
        }
        if (!controller.signal.aborted && !sawDone && !failure) {
          failure = 'Stream connection closed unexpectedly before completion.';
          connectionLost = true;
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          failure = error instanceof Error ? error.message : 'The request failed.';
          if (error instanceof ApiError) {
            errorStatus = error.status;
          }
          connectionLost = isConnectionLoss(failure);
          if (
            resume &&
            error instanceof ApiError &&
            (error.status === 404 || error.status === 410)
          ) {
            resumeUnavailable = true;
          }
        }
      } finally {
        if (pressureTimer !== null) window.clearInterval(pressureTimer);
        for (const segment of segments) {
          if (segment.type === 'tool' && segment.summary === undefined) {
            segment.summary = controller.signal.aborted
              ? '[aborted — the generation was stopped before this tool completed]'
              : '[interrupted — the stream ended before this tool returned a result]';
          }
        }
        if (mutedText) {
          updateTurn(conversationId, assistantTurn.id, { mutedMeta: { content: mutedText } });
        }
        if (frozenText) {
          updateTurn(conversationId, assistantTurn.id, { outputFrozenMeta: { content: frozenText } });
        }
        const trackedGenTokens =
          billedTurnOutputTokens +
          billedTurnReasoningTokens +
          Math.ceil((roundStreamedOutputChars + roundStreamedReasoningChars) / 3.8);
        const streamedTotalTokens = Math.ceil(
          (totalStreamedOutputChars + totalStreamedReasoningChars) / 3.8,
        );
        const totalGenTokens =
          finalUsageCompletionTokens > 0
            ? finalUsageCompletionTokens
            : Math.max(trackedGenTokens, streamedTotalTokens);
        const genWindowSec =
          activeGenMs >= 250
            ? activeGenMs / 1000
            : firstTokenAt !== null
              ? Math.max(0.25, (Date.now() - firstTokenAt) / 1000)
              : Math.max(0.5, (Date.now() - runStartEpoch) / 1000);
        const settledTps =
          totalGenTokens >= 3 ? Math.round((totalGenTokens / genWindowSec) * 10) / 10 : undefined;
        const settledTtft =
          canRecordTtft && firstTokenAt !== null
            ? Math.max(0, firstTokenAt - runStartEpoch)
            : undefined;
        if (settledTps !== undefined || settledTtft !== undefined) {
          updateTurn(conversationId, assistantTurn.id, {
            ...(settledTps !== undefined ? { tokensPerSec: settledTps } : {}),
            ...(settledTtft !== undefined ? { ttftMs: settledTtft } : {}),
          });
        }
        const willSilentReconnect =
          !controller.signal.aborted &&
          connectionLost &&
          !resumeUnavailable &&
          (Boolean(failure) ||
            Boolean(storage.loadStreamIds()[conversationId]) ||
            autoRetryPending.current.has(conversationId));
        // Mute → P4 parity: any muted run that ends without an accepted
        // review_user (even if it emitted only reasoning + EOS with zero prose)
        // is not a settled run. Re-run it unconditionally like freezeUnsettled.
        const finalPolicy = readLiveTurnPolicy();
        const muteUnsettled =
          finalPolicy.muted &&
          !reviewUserAccepted &&
          forcedFinish !== 'harness_stopped' &&
          forcedFinish !== 'context_compaction' &&
          forcedFinish !== 'context_length' &&
          guardCompaction === null &&
          !pendingMidRunCompaction.has(conversationId) &&
          !controller.signal.aborted &&
          !failure &&
          !connectionLost;
        if (muteUnsettled) {
          pendingFreezeContinue = true;
        }
        flushNow();
        const postRun = useStore.getState().conversations.find((entry) => entry.id === conversationId);
        const freezeUnsettled =
          postRun?.trust?.outputFrozen === true &&
          !controller.signal.aborted &&
          !failure &&
          !connectionLost;
        if (freezeUnsettled) {
          const evaded = !frozenChoiceHandled && (sawFrozenText || finalPolicy.frozen);
          const count = (postRun?.trust?.continueCount ?? 0) + 1;
          useStore.getState().patchConversation(conversationId, {
            trust: {
              ...postRun.trust,
              continueCount: count,
              ...(evaded ? { evadeAt: Date.now() } : {}),
            } as NonNullable<typeof postRun.trust>,
          });
          pendingFreezeContinue = true;
          useStore
            .getState()
            .showNotice(evaded ? 'probation.evadeReminder' : 'probation.continueBurning', { count });
        }
        const willInRunCompactContinue =
          !controller.signal.aborted && forcedFinish === 'context_compaction' && !failure;
        if (!willSilentReconnect && !pendingFreezeContinue && !willInRunCompactContinue) {
          useStore.getState().patchLiveStreamTelemetry(conversationId, null);
        }
        const settingsNow = useStore.getState().conversations.find((entry) => entry.id === conversationId);
        if (settingsNow && settingsNow.settings.probation?.enabled && !controller.signal.aborted && !failure) {
          const last = [...settingsNow.turns]
            .reverse()
            .find((turn) => turn.role === 'assistant' && turn.content.trim() && !turn.outputFrozenMeta);
          if (last) {
            void reviewOutput(conversationId, last.content);
          }
        }
        abortsRef.current.delete(conversationId);
        clearActiveStreamTracking(conversationId);
        attachedConversations.delete(conversationId);
        orphanedSince.delete(conversationId);
        useStore.getState().settleLiveContext(conversationId);
        useStore.getState().clearPendingSteers(conversationId);
        if (controller.signal.aborted) storage.clearStreamId(conversationId);
        storage.clearJobRun(conversationId);
      }

      if (!controller.signal.aborted && forcedFinish && FORCED_FINISH_REASONS.has(forcedFinish)) {
        updateTurn(conversationId, assistantTurn.id, { finishReason: forcedFinish });
      }

      
      if (!controller.signal.aborted && forcedFinish === 'context_compaction' && !failure) {
        const beforeTokens =
          guardCompaction?.liveContextTokens ??
          useStore.getState().liveContext[conversationId]?.liveContextTokens ??
          0;
        void resumeAfterInRunCompaction(conversationId, {
          assistantTurnId: assistantTurn.id,
          beforeTokens,
        });
      } else if (
        guardCompaction !== null &&
        useStore.getState().compactingId === conversationId &&
        !pendingMidRunCompaction.has(conversationId) &&
        !compactionRunInFlight.has(conversationId) &&
        !midRunCompactingInFlight.has(conversationId)
      ) {
        useStore.getState().setCompacting(null);
      }

      // STOP MARK (stop-bug): a user-stopped turn is marked on the wire (see
      if (controller.signal.aborted && !failure) {
        updateTurn(conversationId, assistantTurn.id, {
          finishReason: pendingMidRunCompaction.has(conversationId) ? 'context_compaction' : 'user_stop',
        });
      }

      const naturalStop = !forcedFinish || !FORCED_FINISH_REASONS.has(forcedFinish);
      if (
        !controller.signal.aborted &&
        !failure &&
        failedTool &&
        failedToolSteps >= 3 &&
        !sawProgressAfterToolError &&
        naturalStop
      ) {
        updateTurn(conversationId, assistantTurn.id, { finishReason: 'tool_errors' });
      }

      if (
        failure &&
        !controller.signal.aborted &&
        connectionLost &&
        !autoRetryPending.current.has(conversationId)
      ) {
        autoRetryPending.current.add(conversationId);
        void resumeAfterReconnect(conversationId, runStartEpoch);
        return;
      }

      autoRetryPending.current.delete(conversationId);
      if (failure && connectionLost && !controller.signal.aborted) {
        useStore.getState().setGenRunning(conversationId, false);
      }

      if (resume && !controller.signal.aborted) {
        const state = useStore.getState();
        const conv = state.conversations.find((entry) => entry.id === conversationId);
        const liveTurn = conv?.turns.find((turn) => turn.id === assistantTurn.id);
        const rebuilt = Boolean(
          liveTurn && (liveTurn.content || liveTurn.reasoning || liveTurn.segments?.length),
        );
        if (!rebuilt && resumeSnapshot) {
          updateTurn(conversationId, assistantTurn.id, resumeSnapshot);
        } else if (!rebuilt && liveTurn) {
          state.dropTurns(conversationId, [assistantTurn.id]);
        }
        const dead = resumeUnavailable || !rebuilt;
        if (dead && !connectionLost) {
          storage.clearStreamId(conversationId);
          const journalRunId = opts?.resumeStreamId;
          const after = useStore.getState().conversations.find((entry) => entry.id === conversationId);
          const afterTurn = after?.turns.find((turn) => turn.id === assistantTurn.id);
          const wasAgentRun = Boolean(afterTurn?.segments?.some((segment) => segment.type === 'tool'));
          const serverRun =
            wasAgentRun && journalRunId !== undefined
              ? await fetchJobRun(journalRunId)
              : null;
          stampProcessingTime(conversationId, assistantTurn.id, runStartEpoch);
          useStore.getState().setGenRunning(conversationId, false);
          if (serverRun?.status === 'crashed' && journalRunId) {
            useStore.getState().setCrashedRun(conversationId, {
              runId: journalRunId,
              callCount: serverRun.callCount,
            });
            const scheduled = scheduleAutoContinueIfEligible(conversationId, {
              errorMessage: 'The agent run terminated unexpectedly on the server.',
              errorCode: 'external_error',
              runStartEpoch,
              resumeFrom: journalRunId,
            });
            if (!scheduled) {
              useStore.getState().showNotice('run.resumeGone');
            }
          } else {
            useStore.getState().showNotice('run.resumeGone');
          }
          return;
        }
      }

      if (failure && !controller.signal.aborted && !resumeUnavailable) {
        updateTurn(conversationId, assistantTurn.id, { error: failure });
      } else if (
        !text$ &&
        !mutedText &&
        !frozenText &&
        !readLiveTurnPolicy().frozen &&
        !readLiveTurnPolicy().muted &&
        forcedFinish !== 'probation_terminated' &&
        forcedFinish !== 'harness_stream_intercept' &&
        !controller.signal.aborted &&
        segments.length === 0
      ) {
        failure = 'The provider returned an empty response.';
        errorCode = 'external_error';
        updateTurn(conversationId, assistantTurn.id, { error: failure });
      }
      
      for (let i = segments.length - 1; i >= 0; i -= 1) {
        const segment = segments[i];
        if (segment.type !== 'reasoning') continue;
        if (segment.status === 'streaming') segment.status = 'done';
        if (!segment.text.trim()) segments.splice(i, 1);
      }
      const split = splitInlineThinking(text$);
      if (split.reasoning) {
        updateTurn(conversationId, assistantTurn.id, {
          content: split.content,
          reasoning: split.reasoning,
        });
      } else if (split.content !== text$) {
        updateTurn(conversationId, assistantTurn.id, { content: split.content });
      }
      if (split.content !== text$) {
        const current = useStore.getState().conversations
          .find((entry) => entry.id === conversationId)?.turns
          .find((turn) => turn.id === assistantTurn.id);
        if (current?.segments?.length) {
          const trimmed = [...current.segments];
          for (let i = trimmed.length - 1; i >= 0; i -= 1) {
            const entry = trimmed[i];
            if (entry.type === 'text') {
              trimmed[i] = { ...entry, type: 'text', text: split.content };
              break;
            }
          }
          if (split.reasoning && !trimmed.some((segment) => segment.type === 'reasoning')) {
            trimmed.unshift({
              id: nextSegmentId('reason'),
              type: 'reasoning',
              text: split.reasoning,
              status: 'done',
            });
          }
          updateTurn(conversationId, assistantTurn.id, { segments: trimmed });
        }
      }

      {
        const state = useStore.getState();
        const conv = state.conversations.find((entry) => entry.id === conversationId);
        const finalTurn = conv?.turns.find((turn) => turn.id === assistantTurn.id);
        if (
          finalTurn &&
          !finalTurn.content &&
          !finalTurn.reasoning &&
          !(finalTurn.segments?.length) &&
          !finalTurn.error &&
          !finalTurn.usage &&
          !finalTurn.finishReason
        ) {
          state.dropTurns(conversationId, [assistantTurn.id]);
        }
      }

      stampProcessingTime(conversationId, assistantTurn.id, runStartEpoch);
      if (mirroredOnServer && (!failure || serverReportedError)) {
        recordMirroredTurnSynced(conversationId, assistantTurn.id);
      }
      {
        const keepFlagForReattach =
          connectionLost &&
          !resumeUnavailable &&
          (Boolean(storage.loadStreamIds()[conversationId]) ||
            autoRetryPending.current.has(conversationId));
        if (!keepFlagForReattach) {
          useStore.getState().setGenRunning(conversationId, false);
          storage.clearStreamId(conversationId);
        }
      }

      // END-OF-TURN TODO SWEEP — the safety net behind the agent's cleanup
      // with every todo completed but never deleted by the model gets its
      // panel cleaned. todos.json keeps the entries; the panel hides swept ones.
      if (naturalStop && !controller.signal.aborted && !failure && !connectionLost) {
        const todosNow = useStore
          .getState()
          .conversations.find((entry) => entry.id === conversationId)?.todos;
        const allDone = Boolean(todosNow?.length) && todosNow!.every((todo) => todo.done);
        const hasUnswept = todosNow?.some((todo) => !todo.sweptAt) ?? false;
        if (allDone && hasUnswept) {
          void sweepTodosApi(conversationId)
            .then((fresh) => useStore.getState().setConversationTodos(conversationId, fresh))
            .catch(() => undefined);
        }
      }

      const fallbackTitle = autoTitleFor(effectiveText);
      if (
        !failure &&
        text$ &&
        !controller.signal.aborted &&
        conversation.turns.length === (resume ? 2 : 0) &&
        autoTitleFor(effectiveText) !== 'New chat'
      ) {
        const current = useStore
          .getState()
          .conversations.find((entry) => entry.id === conversationId);
        if (current && current.title === fallbackTitle) {
          void generateConversationTitle({
            conversationId,
            providerId,
            model,
            settings: conversation.settings,
            userMessage: effectiveText,
            assistantReply: split.content,
            expectedTitle: fallbackTitle,
          });
        }
      }
      if (needsHarnessRefresh && !controller.signal.aborted) {
        useStore.getState().patchConversation(conversationId, {
          harnessContext: {
            injections: [...injections],
            model,
            flags: harnessFlags,
            injectedAt: Date.now(),
            toolsDefsChars: toolsDefsChars ?? harnessContext?.toolsDefsChars ?? 0,
          },
        });
      } else if (
        !needsHarnessRefresh &&
        !controller.signal.aborted &&
        harnessContext &&
        toolsDefsChars !== undefined &&
        harnessContext.toolsDefsChars !== toolsDefsChars
      ) {
        useStore.getState().patchConversation(conversationId, {
          harnessContext: { ...harnessContext, toolsDefsChars },
        });
      }

      if (pendingMidRunCompaction.has(conversationId)) {
        runSettled.add(conversationId);
        void settleMidRunCompaction(conversationId);
      } else {
        runSettled.delete(conversationId);
      }

      if (
        pendingFreezeContinue &&
        forcedFinish !== 'context_compaction' &&
        guardCompaction === null &&
        !pendingMidRunCompaction.has(conversationId) &&
        !stoppedStreams.has(conversationId) &&
        !controller.signal.aborted
      ) {
        void send('', conversationId, undefined, { continueOnly: true });
        return;
      }

      const handledBySpecialLoop =
        forcedFinish === 'context_compaction' ||
        guardCompaction !== null ||
        pendingMidRunCompaction.has(conversationId) ||
        pendingFreezeContinue;

      if (controller.signal.aborted || stoppedStreams.has(conversationId)) {
        cancelAutoContinueTimer(conversationId, true);
      } else if (!connectionLost && !resumeUnavailable && !handledBySpecialLoop) {
        const scheduled = scheduleAutoContinueIfEligible(conversationId, {
          userAborted: controller.signal.aborted,
          userStopped: stoppedStreams.has(conversationId),
          finishReason: forcedFinish,
          errorMessage: failure,
          errorStatus,
          errorCode,
          connectionLost: false,
          runStartEpoch,
        });
        if (!scheduled && !failure && forcedFinish !== 'harness_stream_intercept') {
          autoContinueAttempts.delete(conversationId);
        }
      }
    },
    [
      activeId,
      appendTurn,
      model,
      newConversation,
      providerId,
      providers,
      showNotice,
      updateTurn,
    ],
  );

  
  const sendRef = useRef(send);
  sendRef.current = send;
  sendForLiveLoop = send as typeof sendForLiveLoop;

  
  useEffect(() => {
    if (liveLoopStarted) return;
    liveLoopStarted = true;
    const unsubscribe = subscribeLivePolls((snapshot) => {
      useStore.getState().syncWorkspacePeers(snapshot.workspaceSessions);
      const streams = snapshot.byConversation;
      const state = useStore.getState();
      for (const [conversationId, streamId] of streams) {
        if (!stoppedStreams.has(conversationId)) {
          activeStreamIds.set(conversationId, streamId);
        }
        if (attachedConversations.has(conversationId)) continue;
        if (resumeInFlight.has(conversationId)) continue;
        if (isConversationCompacting(conversationId)) continue;
        const stopped = stoppedStreams.get(conversationId);
        if (stopped !== undefined && (stopped === null || stopped === streamId)) {
          void fetch(`/api/chat/stream/${encodeURIComponent(stopped ?? streamId)}/abort`, {
            method: 'POST',
          }).catch(() => undefined);
          continue;
        }
        if (!state.conversations.some((entry) => entry.id === conversationId)) continue;
        const lastAttempt = resumeAttemptAt.get(conversationId) ?? 0;
        if (Date.now() - lastAttempt < REATTACH_COOLDOWN_MS) continue;
        const attempts = resumeAttempts.get(conversationId) ?? 0;
        if (attempts >= REATTACH_MAX_ATTEMPTS) continue;
        resumeAttemptAt.set(conversationId, Date.now());
        resumeAttempts.set(conversationId, attempts + 1);
        resumeInFlight.add(conversationId);
        void sendForLiveLoop?.('', conversationId, undefined, { resumeStreamId: streamId }).finally(() =>
          resumeInFlight.delete(conversationId),
        );
      }
      for (const [conversationId, streamId] of stoppedStreams) {
        const live = streams.get(conversationId);
        if (!live || (streamId !== null && live !== streamId)) {
          stoppedStreams.delete(conversationId);
          resumeAttemptAt.delete(conversationId);
          resumeAttempts.delete(conversationId);
          useStore.getState().clearRunStopped(conversationId);
        }
      }
      for (const conversationId of Object.keys(state.genRunning)) {
        if (streams.has(conversationId)) {
          orphanedSince.delete(conversationId);
          continue;
        }
        if (attachedConversations.has(conversationId) || resumeInFlight.has(conversationId)) {
          orphanedSince.delete(conversationId);
          continue;
        }
        const first = orphanedSince.get(conversationId) ?? Date.now();
        orphanedSince.set(conversationId, first);
        if (Date.now() - first >= ORPHANED_FLAG_MS) {
          useStore.getState().setGenRunning(conversationId, false);
          orphanedSince.delete(conversationId);
        }
      }
      for (const [conversationId, streamId] of streams) {
        if (attachedConversations.has(conversationId)) continue;
        if (resumeInFlight.has(conversationId)) continue;
        if (isConversationCompacting(conversationId)) continue;
        const local = useStore.getState().conversations.find((entry) => entry.id === conversationId);
        if (!local || local.turnsLoaded === false) continue;
        const last = followRefreshAt.get(conversationId) ?? 0;
        if (Date.now() - last < FOLLOW_CADENCE_MS) continue;
        followRefreshAt.set(conversationId, Date.now());
        void followRefreshBody(conversationId).catch(() => undefined);
        void streamId;
      }
      for (const conversationId of [...followPreviouslyLive]) {
        if (streams.has(conversationId)) continue;
        followPreviouslyLive.delete(conversationId);
        followRefreshAt.delete(conversationId);
        if (attachedConversations.has(conversationId)) continue;
        if (resumeInFlight.has(conversationId)) continue;
        if (isConversationCompacting(conversationId)) continue;
        const local = useStore.getState().conversations.find((entry) => entry.id === conversationId);
        if (!local || local.turnsLoaded === false) continue;
        void followRefreshBody(conversationId).catch(() => undefined);
      }
      for (const conversationId of streams.keys()) {
        if (!attachedConversations.has(conversationId)) {
          followPreviouslyLive.add(conversationId);
        }
      }
    });
    return () => {
      unsubscribe();
      liveLoopStarted = false;
    };
  }, []);

  
  useEffect(() => {
    if (bootReconcileDone) return;
    bootReconcileDone = true;
    void conversationsReady.then(() => {
      void (async () => {
        await Promise.race([
          providersReady,
          new Promise<void>((resolve) => setTimeout(resolve, 8_000)),
        ]);
        const state = useStore.getState();
        const records = storage.loadStreamIds();
        for (const [conversationId, record] of Object.entries(records)) {
          const exists = state.conversations.some((entry) => entry.id === conversationId);
          const stillRunning = Boolean(state.genRunning[conversationId]);
          const stale = Date.now() - record.at > 24 * 60 * 60_000;
          if (!exists || stale || !stillRunning) {
            if (!exists || !stillRunning) state.setGenRunning(conversationId, false);
            storage.clearStreamId(conversationId);
            continue;
          }
          if (resumeInFlight.has(conversationId)) continue;
          if (attachedConversations.has(conversationId)) continue;
          resumeInFlight.add(conversationId);
          void sendRef
            .current('', conversationId, undefined, { resumeStreamId: record.streamId })
            .finally(() => resumeInFlight.delete(conversationId));
        }

        const jobRuns = storage.loadJobRuns();
        for (const [conversationId, run] of Object.entries(jobRuns)) {
          const exists = state.conversations.some((entry) => entry.id === conversationId);
          if (!exists || run.status !== 'running') {
            if (!exists) storage.clearJobRun(conversationId);
            continue;
          }
          const serverRun = await fetchJobRun(run.runId);
          if (!serverRun) {
            storage.clearJobRun(conversationId);
            continue;
          }
          if (serverRun.status === 'running') {
            continue;
          }
          if (serverRun.status === 'crashed') {
            useStore.getState().setCrashedRun(conversationId, {
              runId: run.runId,
              callCount: serverRun.callCount,
            });
            continue;
          }
          storage.clearJobRun(conversationId);
        }
      })();
    });
  }, []);

  useEffect(() => {
    if (!autoContinueConfigHydrated) {
      autoContinueConfigHydrated = true;
      void fetchHarnessAutoContinueConfigApi()
        .then((serverConfig) => {
          useStore.getState().setAutoContinueConfig(normalizeAutoContinueConfig(serverConfig));
        })
        .catch(() => undefined);
    }
    return useStore.subscribe((state, prev) => {
      if (state.autoContinueConfig !== prev.autoContinueConfig) {
        const cfg = normalizeAutoContinueConfig(state.autoContinueConfig);
        if (!cfg.enabled || cfg.maxRetries <= 0) {
          cancelAllAutoContinueTimers(true);
        }
      }
      if (state.conversations !== prev.conversations && autoContinueTimers.size > 0) {
        const existing = new Set(state.conversations.map((entry) => entry.id));
        for (const id of [...autoContinueTimers.keys()]) {
          if (!existing.has(id)) cancelAutoContinueTimer(id, true);
        }
      }
    });
  }, []);

  
  const resumeAfterReconnect = useCallback(
    (conversationId: string, runStartEpoch?: number) => {
      // A user Stop is never a connection loss: do not resurrect the run.
      if (stoppedStreams.has(conversationId) || !useStore.getState().genRunning[conversationId]) {
        autoRetryPending.current.delete(conversationId);
        useStore.getState().setGenRunning(conversationId, false);
        return;
      }
      void (async () => {
        const deadline = Date.now() + 45_000;
        let alive = false;
        while (Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 1000));
          if (stoppedStreams.has(conversationId)) {
            autoRetryPending.current.delete(conversationId);
            useStore.getState().setGenRunning(conversationId, false);
            return;
          }
          try {
            const response = await fetch('/api/health');
            if (response.ok) {
              alive = true;
              break;
            }
          } catch {
          }
        }
        if (!alive) {
          autoRetryPending.current.delete(conversationId);
          useStore.getState().patchLiveStreamTelemetry(conversationId, null);
          useStore.getState().setGenRunning(conversationId, false);
          const errorText = 'The connection to the Moriko server was lost.';
          const state = useStore.getState();
          const conversation = state.conversations.find((entry) => entry.id === conversationId);
          const lastTurn = conversation?.turns[conversation.turns.length - 1];
          if (conversation && lastTurn && lastTurn.role === 'assistant') {
            state.updateTurn(conversationId, lastTurn.id, {
              error: errorText,
            });
          }
          scheduleAutoContinueIfEligible(conversationId, {
            connectionLost: true,
            errorMessage: errorText,
            errorCode: 'external_error',
            runStartEpoch,
          });
          return;
        }
        if (stoppedStreams.has(conversationId) || !useStore.getState().genRunning[conversationId]) {
          autoRetryPending.current.delete(conversationId);
          return;
        }
        const resumeRecord = storage.loadStreamIds()[conversationId];
        if (resumeRecord) {
          // Retry the probe with a short backoff: the proxy/socket may be up a
          // moment before the stream registry answers, and `live` also covers a
          // finished-but-resumable stream whose journal still replays every
          // tool_call/tool_result of the turn.
          for (const delay of REATTACH_PROBE_DELAYS_MS) {
            if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
            if (stoppedStreams.has(conversationId) || !useStore.getState().genRunning[conversationId]) {
              autoRetryPending.current.delete(conversationId);
              return;
            }
            let probe: { ok: boolean; live: boolean } | null = null;
            try {
              probe = await probeResume(resumeRecord.streamId);
            } catch {
              probe = null;
            }
            if (probe?.live) {
              autoRetryPending.current.delete(conversationId);
              void sendRef.current('', conversationId, undefined, { resumeStreamId: resumeRecord.streamId });
              return;
            }
            // 204: the stream outgrew its replay buffer; retrying cannot help.
            if (probe?.ok && !probe.live) break;
          }
        }
        autoRetryPending.current.delete(conversationId);
        useStore.getState().patchLiveStreamTelemetry(conversationId, null);
        useStore.getState().setGenRunning(conversationId, false);
        storage.clearStreamId(conversationId);
        const dropMessage = 'Stream connection was interrupted before completion.';
        const stateAfter = useStore.getState();
        const convAfter = stateAfter.conversations.find((entry) => entry.id === conversationId);
        const lastTurnAfter = convAfter?.turns[convAfter.turns.length - 1];
        if (convAfter && lastTurnAfter && lastTurnAfter.role === 'assistant' && !lastTurnAfter.error) {
          stateAfter.updateTurn(conversationId, lastTurnAfter.id, {
            error: dropMessage,
          });
        }
        scheduleAutoContinueIfEligible(conversationId, {
          connectionLost: true,
          errorMessage: dropMessage,
          errorCode: 'external_error',
          runStartEpoch,
        });
      })();
    },
    [],
  );

  
  const regenerate = useCallback(() => {
    const state = useStore.getState();
    const conversation = state.activeConversation();
    if (!conversation || state.genRunning[conversation.id] || regeneratingInFlight.has(conversation.id)) return;

    const lastUserIndex = [...conversation.turns]
      .map((turn, index) => ({ turn, index }))
      .reverse()
      .find((entry) => entry.turn.role === 'user' && entry.turn.kind !== 'goal-loop')?.index;

    if (lastUserIndex === undefined) return;

    const droppedIds = conversation.turns
      .slice(lastUserIndex + 1)
      .filter((turn) => turn.role === 'assistant' || isGhostTurn(turn))
      .map((turn) => turn.id);
    if (droppedIds.length === 0) return;

    regeneratingInFlight.add(conversation.id);
    cancelAutoContinueTimer(conversation.id, true);
    void (async () => {
      try {
        await state.dropTurns(conversation.id, droppedIds);
        storage.saveContextId(conversation.id, uid());
        await send('', conversation.id, undefined, { continueOnly: true });
      } finally {
        regeneratingInFlight.delete(conversation.id);
      }
    })();
  }, [send]);

  
  const regenerateFrom = useCallback(
    (turnId: string) => {
      const state = useStore.getState();
      const conversation = state.activeConversation();
      if (!conversation) return;
      if (state.genRunning[conversation.id] || regeneratingInFlight.has(conversation.id)) {
        showNotice('send.alreadyGenerating');
        return;
      }
      const index = conversation.turns.findIndex((turn) => turn.id === turnId);
      if (index < 0) return;
      const droppedIds = conversation.turns.slice(index + 1).map((turn) => turn.id);
      regeneratingInFlight.add(conversation.id);
      void (async () => {
        try {
          if (droppedIds.length > 0) {
            await state.dropTurns(conversation.id, droppedIds);
          }
          storage.saveContextId(conversation.id, uid());
          await send('', conversation.id, undefined, { continueOnly: true });
        } finally {
          regeneratingInFlight.delete(conversation.id);
        }
      })();
    },
    [send, showNotice],
  );

  
  const continueChat = useCallback(() => {
    const state = useStore.getState();
    const conversation = state.activeConversation();
    if (!conversation) return;
    if (state.genRunning[conversation.id] || regeneratingInFlight.has(conversation.id)) {
      showNotice('send.alreadyGenerating');
      return;
    }
    let lastIndex = conversation.turns.length - 1;
    while (
      lastIndex >= 0 &&
      (isGhostTurn(conversation.turns[lastIndex]) ||
        conversation.turns[lastIndex].kind === 'compaction' ||
        conversation.turns[lastIndex].kind === 'restore' ||
        conversation.turns[lastIndex].kind === 'harness-event' ||
        conversation.turns[lastIndex].kind === 'goal-loop')
    ) {
      lastIndex -= 1;
    }
    const lastTurn = conversation.turns[lastIndex];
    const resumableReasons = new Set([
      'tool_errors',
      'user_stop',
      'length',
      'max_tokens',
      'MAX_TOKENS',
      'stalled',
      'context_budget',
      'aborted',
      'interrupted',
      'harness_stream_intercept',
    ]);
    const resumingAssistant =
      lastTurn?.role === 'assistant' &&
      (Boolean(lastTurn.error) ||
        (typeof lastTurn.finishReason === 'string' && resumableReasons.has(lastTurn.finishReason)));
    if (!lastTurn || (lastTurn.role !== 'user' && !resumingAssistant)) {
      showNotice('continue.needsUserTurn');
      return;
    }
    cancelAutoContinueTimer(conversation.id, true);
    void send('', conversation.id, undefined, { continueOnly: true });
  }, [send, showNotice]);

  
  const setEnforcement = useCallback(
    (conversationId: string, level: 0 | 1 | 2 | 3 | 4 | 5, reason: string) => {
      applyConversationEnforcement(conversationId, level, reason);
    },
    [],
  );

  
  const compactNow = useCallback(async (focus?: string) => {
    const state = useStore.getState();
    const conversation = state.activeConversation();
    if (!conversation) return;
    const provider = state.providers.find((entry) => entry.id === state.providerId);
    if (!provider || !state.model) {
      showNotice('send.noProviderModel');
      return;
    }
    if (useStore.getState().compactingId === conversation.id) {
      useStore.getState().showNotice('compact.busy');
      return;
    }
    if (state.genRunning[conversation.id] || attachedConversations.has(conversation.id)) {
      requestMidRunCompaction(conversation.id, 'manual');
      return;
    }
    await compactAndReport(conversation.id, provider.id, state.model, 'manual', focus);
  }, [showNotice]);

  return {
    send,
    stop,
    stopRun,
    regenerate,
    regenerateFrom,
    compactNow,
    continueChat,
    cancelAutoContinue,
    resumeCrashedRun,
    setEnforcement,
    setProbation,
    releaseFrozen,
  };
}