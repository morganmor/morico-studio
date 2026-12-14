import {
  drainSessionLiveNotices,
  getSessionEnforcementOverride,
  getSessionMuteOutputOverride,
  getSessionProbationOverride,
  onSessionEnforcementChange,
  onSessionProbationChange,
  type LiveEnforcementState,
  type LiveProbationState,
} from '../agents/harness-state.js';
import {
  buildLiveEnforcementNotice,
  buildLiveProbationNotice,
  buildLiveWorkspacePeersNotice,
  LIVE_MUTE_OUTPUT_ACTIVATED_NOTICE,
  LIVE_MUTE_OUTPUT_RELEASED_NOTICE,
} from '../agents/systemPrompt.js';
import { collectActiveWorkPanelSnapshot } from '../agents/tools/reviewUser.js';
import type { ContextMeter } from '../mcp/contextMeter.js';
import type { StreamHandler, StreamParams } from '../sse.js';

export const MUTE_DISCARDED_ASSISTANT_NOTE =
  '[DISCARDED BY HARNESS — MUTE OUTPUT ACTIVE: prose output was dropped; tool call required]';

export const FROZEN_DISCARDED_ASSISTANT_NOTE =
  '[DISCARDED BY HARNESS — OUTPUT FREEZE ACTIVE: prose output was suppressed; call agent__harness_choice]';

export interface AdapterOutputGate {
  isMuted(): boolean;
  isFrozen(): boolean;
  shouldForceTool(): boolean;
  pollLiveNotice(): string | null;
  emitText(delta: string, options?: { maybeEmitMeter?: boolean }): string;
  sawAnyText(): boolean;
  resetRound(): void;
  onGateBlock(input: {
    iteration: number;
    finishReason?: string;
    discardedText: string;
    gateBlock: { reason: 'open_todos' | 'review_required'; prompt: string };
  }): void;
  onToolCallRound(): void;
  blockedAssistantText(rawText: string, fallback?: string): string;
  toolRoundAssistantText(rawText: string): string;
}

export interface LiveHarnessMonitor {
  isTerminated(): boolean;
  isInterrupted(): boolean;
  consumeInterrupt(): boolean;
  consumeCatalogueRefresh(): boolean;
  consumeFreezeChoiceReset(): boolean;
  isFrozen(): boolean;
  enforcementLevel(): 0 | 1 | 2 | 3 | 4 | 5;
  enforcementLevel3Plus(): 3 | 4 | 5 | undefined;
  enforcementReason(): string;
  probationLevel(): 1 | 2 | 3 | 4 | 5 | undefined;
  webAccess(): boolean;
  dispose(): void;
}

function resolveEffectiveEnforcement(
  params: Pick<StreamParams, 'sessionId' | 'settings'>,
): LiveEnforcementState {
  if (params.sessionId) {
    const live = getSessionEnforcementOverride(params.sessionId);
    if (live !== undefined) return live;
  }
  const level: 0 | 1 | 2 | 3 | 4 | 5 =
    params.settings.enforcement?.level ?? (params.settings.lockdown?.active ? 4 : 0);
  const mode: 'manual' | 'auto' =
    params.settings.enforcement?.mode === 'auto' ? 'auto' : 'manual';
  const message =
    params.settings.enforcement?.message ?? params.settings.lockdown?.message ?? '';
  return { level, mode, message };
}

function resolveEffectiveProbation(
  params: Pick<StreamParams, 'sessionId' | 'settings'>,
): LiveProbationState {
  if (params.sessionId) {
    const live = getSessionProbationOverride(params.sessionId);
    if (live !== undefined) return live;
  }
  const trust = params.settings.trust;
  const enabled =
    params.settings.probation !== undefined
      ? params.settings.probation.enabled === true
      : Boolean(trust && (trust.level > 1 || trust.outputFrozen));
  return {
    enabled,
    level: trust?.level ?? 1,
    outputFrozen: trust?.outputFrozen === true,
    ...(trust?.evadeAt !== undefined ? { evadeAt: trust.evadeAt } : {}),
    ...(trust?.continueCount !== undefined ? { continueCount: trust.continueCount } : {}),
    ...(trust?.continueSeized !== undefined ? { continueSeized: trust.continueSeized } : {}),
  };
}

export function isStreamOutputFrozen(
  params: Pick<StreamParams, 'sessionId' | 'settings' | 'isCompaction'>,
): boolean {
  if (params.isCompaction === true) return false;
  const enf = resolveEffectiveEnforcement(params);
  if (enf.level >= 5) return true;
  if (params.sessionId) {
    const liveProb = getSessionProbationOverride(params.sessionId);
    if (liveProb !== undefined) {
      return liveProb.enabled && liveProb.outputFrozen;
    }
  }
  return params.settings.trust?.outputFrozen === true;
}

/**
 * Adapter-level text output gate with Probation Tier 4 EOS-blocking parity
 * and explicit System Prompt disclosure, while keeping the full workspace tool
 * catalogue intact.
 */
export function isStreamOutputMuted(
  params: Pick<StreamParams, 'sessionId' | 'settings' | 'isCompaction'>,
): boolean {
  if (params.isCompaction === true) return false;
  if (params.sessionId) {
    const live = getSessionMuteOutputOverride(params.sessionId);
    if (live !== undefined) return live;
  }
  return params.settings.muteOutput === true;
}

function probationSig(state: LiveProbationState): string {
  return `${state.enabled ? 1 : 0}:${state.level}:${state.outputFrozen ? 1 : 0}:${state.continueSeized ? 1 : 0}`;
}

function enforcementSig(state: LiveEnforcementState): string {
  return `${state.level}:${state.message}`;
}

export function createLiveHarnessMonitor(
  params: Pick<StreamParams, 'sessionId' | 'settings' | 'isCompaction'>,
  onInterrupt: () => void,
): LiveHarnessMonitor {
  let interrupted = false;
  let catalogueRefresh = false;
  let freezeChoiceReset = false;

  const initialEnf = resolveEffectiveEnforcement(params);
  let prevCatalogueMode = `${initialEnf.level >= 3 ? initialEnf.level : 0}:${isStreamOutputFrozen(params) ? 1 : 0}`;
  let prevFrozen = isStreamOutputFrozen(params);

  const checkEscalation = (): void => {
    if (params.isCompaction === true) return;
    const enf = resolveEffectiveEnforcement(params);
    const prob = resolveEffectiveProbation(params);
    const frozenNow = isStreamOutputFrozen(params);
    const nextCatalogueMode = `${enf.level >= 3 ? enf.level : 0}:${frozenNow ? 1 : 0}`;

    if (frozenNow && !prevFrozen) {
      freezeChoiceReset = true;
    }
    if (nextCatalogueMode !== prevCatalogueMode) {
      catalogueRefresh = true;
      // Interrupt active stream immediately when escalating into lockdown (L3+) or output freeze
      if (enf.level >= 3 || (frozenNow && !prevFrozen)) {
        interrupted = true;
        onInterrupt();
      }
      prevCatalogueMode = nextCatalogueMode;
    }
    prevFrozen = frozenNow;

    if (prob.enabled && prob.level >= 5) {
      interrupted = true;
      onInterrupt();
    }
  };

  const unsubProb =
    params.sessionId && params.isCompaction !== true
      ? onSessionProbationChange(params.sessionId, () => {
          checkEscalation();
        })
      : null;
  const unsubEnf =
    params.sessionId && params.isCompaction !== true
      ? onSessionEnforcementChange(params.sessionId, () => {
          checkEscalation();
        })
      : null;

  return {
    isTerminated() {
      if (params.isCompaction === true) return false;
      const prob = resolveEffectiveProbation(params);
      return prob.enabled && prob.level >= 5;
    },
    isInterrupted() {
      return interrupted || this.isTerminated();
    },
    consumeInterrupt() {
      const flag = interrupted;
      interrupted = false;
      return flag;
    },
    consumeCatalogueRefresh() {
      const flag = catalogueRefresh;
      catalogueRefresh = false;
      return flag;
    },
    consumeFreezeChoiceReset() {
      const flag = freezeChoiceReset;
      freezeChoiceReset = false;
      return flag;
    },
    isFrozen() {
      return isStreamOutputFrozen(params);
    },
    enforcementLevel() {
      return resolveEffectiveEnforcement(params).level;
    },
    enforcementLevel3Plus() {
      const lvl = resolveEffectiveEnforcement(params).level;
      return lvl >= 3 ? (lvl as 3 | 4 | 5) : undefined;
    },
    enforcementReason() {
      return resolveEffectiveEnforcement(params).message;
    },
    probationLevel() {
      const prob = resolveEffectiveProbation(params);
      return prob.enabled ? prob.level : undefined;
    },
    webAccess() {
      if (resolveEffectiveEnforcement(params).level >= 2) return false;
      return params.settings.webAccess === true;
    },
    dispose() {
      unsubProb?.();
      unsubEnf?.();
    },
  };
}

export function createAdapterOutputGate(
  params: Pick<StreamParams, 'sessionId' | 'settings' | 'isCompaction'>,
  onEvent: StreamHandler,
  meter: ContextMeter,
): AdapterOutputGate {
  let sawText = false;
  let forceNextTool = false;
  let lastMutedState = isStreamOutputMuted(params);
  let lastProbationSig = probationSig(resolveEffectiveProbation(params));
  let lastEnforcementSig = enforcementSig(resolveEffectiveEnforcement(params));
  let lastPeerSig = params.isCompaction === true ? '' : buildLiveWorkspacePeersNotice(params.sessionId).sig;
  return {
    isMuted() {
      return isStreamOutputMuted(params);
    },
    isFrozen() {
      return isStreamOutputFrozen(params);
    },
    shouldForceTool() {
      return isStreamOutputMuted(params) || forceNextTool;
    },
    pollLiveNotice() {
      if (params.isCompaction === true) return null;
      const notices: string[] = [];

      const liveMuted = isStreamOutputMuted(params);
      if (liveMuted !== lastMutedState) {
        lastMutedState = liveMuted;
        const notice = liveMuted ? LIVE_MUTE_OUTPUT_ACTIVATED_NOTICE : LIVE_MUTE_OUTPUT_RELEASED_NOTICE;
        onEvent({
          type: 'harness_injection',
          id: liveMuted ? 'mute-output' : 'mute-output-released',
          title: liveMuted ? 'System prompt · MUTE OUTPUT · ACTIVE' : 'System prompt · MUTE OUTPUT RELEASED',
          content: notice,
        });
        notices.push(notice);
      }

      const liveProb = resolveEffectiveProbation(params);
      const nextProbSig = probationSig(liveProb);
      if (nextProbSig !== lastProbationSig) {
        lastProbationSig = nextProbSig;
        const built = buildLiveProbationNotice(liveProb);
        onEvent({
          type: 'harness_injection',
          id: built.id,
          title: built.title,
          content: built.notice,
        });
        notices.push(built.notice);
      }

      const liveEnf = resolveEffectiveEnforcement(params);
      const nextEnfSig = enforcementSig(liveEnf);
      if (nextEnfSig !== lastEnforcementSig) {
        lastEnforcementSig = nextEnfSig;
        const built = buildLiveEnforcementNotice(liveEnf);
        onEvent({
          type: 'harness_injection',
          id: built.id,
          title: built.title,
          content: built.notice,
        });
        notices.push(built.notice);
      }

      const queuedNotices = drainSessionLiveNotices(params.sessionId);
      for (const item of queuedNotices) {
        onEvent({
          type: 'harness_injection',
          id: item.id,
          title: item.title,
          content: item.content,
        });
        notices.push(item.content);
      }

      const livePeers = buildLiveWorkspacePeersNotice(params.sessionId);
      if (livePeers.sig !== lastPeerSig) {
        const hadPeersBefore = lastPeerSig.length > 0;
        lastPeerSig = livePeers.sig;
        if (livePeers.notice) {
          onEvent({
            type: 'harness_injection',
            id: 'workspace-peers-live',
            title: 'Context injection · Workspace peer activity (LIVE)',
            content: livePeers.notice,
          });
          notices.push(livePeers.notice);
        } else if (hadPeersBefore) {
          const clearedNotice =
            '[HARNESS LIVE NOTICE — WORKSPACE PEER ACTIVITY]\nAll peer sessions in this workspace have now finished.';
          onEvent({
            type: 'harness_injection',
            id: 'workspace-peers-live',
            title: 'Context injection · Workspace peer activity (LIVE)',
            content: clearedNotice,
          });
          notices.push(clearedNotice);
        }
      }

      return notices.length > 0 ? notices.join('\n\n') : null;
    },
    emitText(delta, options) {
      if (!delta) return '';
      sawText = true;
      const frozen = isStreamOutputFrozen(params);
      const muted = isStreamOutputMuted(params);
      meter.addOutputChars(delta.length);
      if (options?.maybeEmitMeter) {
        meter.maybeEmit(onEvent);
      }
      if (frozen) {
        onEvent({ type: 'frozen_text', delta });
      } else if (muted) {
        onEvent({ type: 'muted_text', delta });
      } else {
        onEvent({ type: 'text', delta });
      }
      return delta;
    },
    sawAnyText() {
      return sawText;
    },
    resetRound() {
      sawText = false;
    },
    onGateBlock({ iteration, finishReason, discardedText, gateBlock }) {
      if (isStreamOutputMuted(params) || gateBlock.reason === 'open_todos') {
        forceNextTool = true;
        emitMutedEosKick(onEvent, {
          sessionId: params.sessionId,
          iteration,
          finishReason,
          discardedText,
          gateReason: gateBlock.reason,
          gatePrompt: gateBlock.prompt,
        });
      }
    },
    onToolCallRound() {
      if (!isStreamOutputMuted(params)) forceNextTool = false;
    },
    blockedAssistantText(rawText, fallback = '') {
      if (isStreamOutputFrozen(params)) return FROZEN_DISCARDED_ASSISTANT_NOTE;
      if (isStreamOutputMuted(params)) return MUTE_DISCARDED_ASSISTANT_NOTE;
      return rawText.trim() ? rawText : fallback;
    },
    toolRoundAssistantText(rawText) {
      if (isStreamOutputFrozen(params) || isStreamOutputMuted(params)) return '';
      return rawText || '';
    },
  };
}

/**
 * Emits a visible red harness-kick step (`tool_call` + `tool_result` with `ok: false`)
 * whenever a muted model attempts to end the turn with EOS / prose instead of calling
 * a tool. This paints a red bar in the RunPill ribbon and a red `muteEosBlocked` row
 * between the offending Reasoning block and the next forced Reasoning block.
 */
export function emitMutedEosKick(
  onEvent: StreamHandler,
  params: {
    sessionId?: string;
    iteration: number;
    finishReason?: string;
    discardedText: string;
    gateReason: 'open_todos' | 'review_required';
    gatePrompt: string;
  },
): void {
  const toolCallId = `mute_eos_kick_${params.iteration}_${Date.now()}`;
  const compactProse = params.discardedText.replace(/\s+/g, ' ').trim();
  const snapshot = collectActiveWorkPanelSnapshot(params.sessionId);
  const firstActiveItem = snapshot.headlineItems[0] ?? '';
  const workBadge =
    snapshot.totalOpenCount > 0
      ? `${snapshot.openStandaloneCount} todo(s), ${snapshot.runningGoalCount} goal(s) active`
      : params.gateReason;
  const targetPreview =
    snapshot.totalOpenCount > 0 && firstActiveItem
      ? `EOS kicked (${workBadge}) · ${firstActiveItem.slice(0, 64)}${firstActiveItem.length > 64 ? '...' : ''}`
      : compactProse
        ? `EOS kicked (${workBadge}) · "${compactProse.slice(0, 64)}${compactProse.length > 64 ? '...' : ''}"`
        : `EOS kicked (${workBadge}) · empty stop attempt — forced to continue`;
  const args = JSON.stringify({
    target: targetPreview,
    finish_reason: params.finishReason ?? 'stop',
    gate_reason: params.gateReason,
    open_todos_count: snapshot.openStandaloneCount,
    running_goals_count: snapshot.runningGoalCount,
    ...(snapshot.headlineItems.length > 0 ? { active_work_items: snapshot.headlineItems } : {}),
    discarded_chars: params.discardedText.length,
    ...(compactProse ? { discarded_prose: params.discardedText.trim().slice(0, 2000) } : {}),
  });
  onEvent({
    type: 'tool_call',
    toolCallId,
    serverName: 'Harness',
    toolName: 'mute_eos_blocked',
    args,
  });
  onEvent({
    type: 'tool_result',
    toolCallId,
    serverName: 'Harness',
    toolName: 'mute_eos_blocked',
    ok: false,
    summary: params.gatePrompt,
  });
}
