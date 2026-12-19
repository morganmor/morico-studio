import { callAgentTool, isTerminalTool, isWebTool, listAgentToolDefs, MCP_RESOURCE_WIRE_TOOLS, type AgentToolDef, type ToolImage } from '../agents/tools/index.js';
import type { HarnessFreezeState } from '../agents/tools/shared.js';
import { toolByName } from '../agents/tools/registry.js';
import type { VisualPayload } from '../agents/tools/visual.js';
import { pauseStreamSlot, resumeStreamSlot } from '../agents/reload.js';
import { jobStore, normalizeArgsKey } from '../agents/journal.js';
import type { ChatSettingsDTO } from '../contracts.js';
import { listGoals } from '../goals/store.js';
import { listTodos } from '../todos/store.js';
import { decodeDataUrl as decodeStoredDataUrl, INLINE_DATA_URL_LIMIT, putBytes } from '../attachmentStore.js';
import { callWireTool, listWireTools, type McpWireTool } from './manager.js';
import { orderSchemaProperties, orderToolJsonString, toWireSchema } from '../agents/tools/casing.js';
import type { ResolvedModelCapability } from '../modelCapability.js';
import { getLiveCompactionConfig } from '../compactionLiveConfig.js';
import { getStoredConversation } from '../conversationStore.js';
import {
  checkLiveEnforcementToolAccess,
  enforcementBlockedMessage,
  getDisabledToolsSignature,
  getSessionEnforcementOverride,
  getSessionProbationOverride,
  isSessionReadOnly,
  isToolBlockedByLiveProbation,
  isToolDisabledForSession,
  normalizeToolWireName,
  onSessionDisabledToolsChange,
  onSessionEnforcementChange,
  onSessionProbationChange,
  onSessionReadOnlyChange,
  toolDisabledBlockedMessage,
} from '../agents/harness-state.js';

export const READ_ONLY_ALLOWED_WIRE_TOOL = 'agent__read_file';

const READ_ONLY_ALLOWED_WIRE_TOOLS = new Set([READ_ONLY_ALLOWED_WIRE_TOOL, 'agent__read_full']);

export function isWireToolAllowedInReadOnly(wireName: string): boolean {
  return (
    READ_ONLY_ALLOWED_WIRE_TOOLS.has(wireName) ||
    wireName === 'agent__harness_choice' ||
    wireName === 'agent__harness_lockdown'
  );
}

export function readOnlyBlockedMessage(wireName: string): string {
  return [
    `READ-ONLY MODE ACTIVE — ${wireName} was immediately blocked by live user control.`,
    `Only ${READ_ONLY_ALLOWED_WIRE_TOOL} and agent__read_full remain available; every other tool is revoked on the server. Nothing was written, edited, deleted, or executed.`,
    `You may call ${READ_ONLY_ALLOWED_WIRE_TOOL} (windowed) or agent__read_full (whole file) to inspect files, or reply directly until the user restores write/edit access.`,
  ].join('\n');
}




export const CONTEXT_COMPACT_RATIO = 0.85;

export const STALL_REPEATS = 15;


export type LoopStopReason = 'stalled' | 'compact';


export interface ContextTelemetry {
  promptTokens: number;
  completionTokens: number;
  addedTokens: number;
  
  liveContextTokens: number;
  contextLimit: number | null;
  
  ratio: number | null;
  
  compactAtTokens: number | null;
  turnCompletionTokens?: number;
  turnReasoningTokens?: number;
}


export function toolCallSignature(wireName: string, rawArgs: string): string {
  let normalized = rawArgs.trim();
  try {
    const parsed = JSON.parse(normalized) as unknown;
    if (parsed && typeof parsed === 'object') {
      normalized = JSON.stringify(parsed, Object.keys(parsed as Record<string, unknown>).sort());
    }
  } catch {
    normalized = normalized.slice(0, 300);
  }
  return `${wireName} ${normalized}`;
}







export interface LoopGuard {
  
  record(
    signatures: string[],
    usage: { promptTokens?: number; completionTokens?: number; reasoningTokens?: number } | undefined,
    addedTokens: number,
    outcomes?: Array<{ wireName: string; errorCode?: string }>,
  ): void;
  
  stopReason(): LoopStopReason | null;
  
  telemetry(): ContextTelemetry;
}


export interface CompactGuardOptions {
  
  autoCompact?: boolean;
  
  compactThresholdTokens?: number | null;
  
  compactThresholdRatio?: number | null;

  maxContextTokens?: number | null;
  
  conversationId?: string;
}


export function createLoopGuard(
  contextLimit: number | null | undefined,
  compact?: CompactGuardOptions,
): LoopGuard {
  
  let projectedNextPrompt = 0;
  
  let lastPrompt = 0;
  let lastCompletion = 0;
  let turnCompletionTokens = 0;
  let turnReasoningTokens = 0;
  const recentRounds: string[][] = [];
  
  const recentFailures: string[] = [];

  const limit = typeof contextLimit === 'number' && contextLimit > 0 ? contextLimit : null;

  const readStoredSettings = () =>
    compact?.conversationId
      ? (getStoredConversation(compact.conversationId)?.settings as
          | {
              autoCompact?: unknown;
              compactThresholdTokens?: unknown;
              compactThresholdRatio?: unknown;
              maxContextTokens?: unknown;
            }
          | undefined)
      : undefined;

  const resolveEffectiveLimit = (): number | null => {
    const live = getLiveCompactionConfig(compact?.conversationId);
    const stored = readStoredSettings();
    const manual = live
      ? live.maxContextTokens
      : typeof compact?.maxContextTokens === 'number' && compact.maxContextTokens > 0
        ? compact.maxContextTokens
        : typeof stored?.maxContextTokens === 'number' && stored.maxContextTokens > 0
          ? stored.maxContextTokens
          : null;
    return manual !== null && manual > 0 && (limit === null || manual < limit) ? manual : limit;
  };
  
  const currentCompactAtTokens = (): number | null => {
    const live = getLiveCompactionConfig(compact?.conversationId);
    const stored = readStoredSettings();
    const autoCompact = live
      ? live.autoCompact !== false
      : typeof compact?.autoCompact === 'boolean'
        ? compact.autoCompact
        : stored?.autoCompact !== false;
    if (!autoCompact) return null;
    const absolute = live
      ? live.compactThresholdTokens
      : compact?.compactThresholdTokens ??
        (typeof stored?.compactThresholdTokens === 'number' && stored.compactThresholdTokens > 0
          ? stored.compactThresholdTokens
          : null);
    if (typeof absolute === 'number' && absolute > 0) return absolute;
    const effectiveLimit = resolveEffectiveLimit();
    if (!effectiveLimit) return null;
    const raw = live
      ? live.compactThresholdRatio
      : compact?.compactThresholdRatio ??
        (typeof stored?.compactThresholdRatio === 'number' ? stored.compactThresholdRatio : null);
    const ratio =
      typeof raw === 'number' && Number.isFinite(raw)
        ? Math.min(0.98, Math.max(0.5, raw))
        : CONTEXT_COMPACT_RATIO;
    return effectiveLimit * ratio;
  };

  return {
    record(signatures, usage, _addedTokens = 0, outcomes = []) {
      if (usage?.promptTokens && usage.promptTokens > 0) {
        lastPrompt = usage.promptTokens;
        lastCompletion = usage.completionTokens ?? 0;
        projectedNextPrompt = lastPrompt + lastCompletion;
      }
      if (usage && typeof usage.completionTokens === 'number' && usage.completionTokens > 0) {
        const roundComp = Math.round(usage.completionTokens);
        turnCompletionTokens += roundComp;
        if (typeof usage.reasoningTokens === 'number' && usage.reasoningTokens > 0) {
          turnReasoningTokens += Math.min(roundComp, Math.round(usage.reasoningTokens));
        }
      }
      recentRounds.push([...signatures].sort());
      if (recentRounds.length > STALL_REPEATS) recentRounds.shift();
      recentFailures.push(
        outcomes
          .filter((outcome) => Boolean(outcome.errorCode))
          .map((outcome) => `${outcome.wireName}:${outcome.errorCode}`)
          .sort()
          .join('\u0000'),
      );
    },
    stopReason() {
      const sameCalls =
        recentRounds.length >= STALL_REPEATS &&
        recentRounds.every(
          (round) => round.length > 0 && round.join('\u0000') === recentRounds[0].join('\u0000'),
        );
      const sameFailure =
        recentFailures.length >= STALL_REPEATS &&
        recentFailures.every((failures) => failures !== '' && failures === recentFailures[0]);
      if (sameCalls || sameFailure) {
        return 'stalled';
      }
      const compactAtTokens = currentCompactAtTokens();
      if (compactAtTokens !== null && projectedNextPrompt >= compactAtTokens) {
        return 'compact';
      }
      return null;
    },
    telemetry() {
      const effectiveLimit = resolveEffectiveLimit();
      return {
        promptTokens: lastPrompt,
        completionTokens: lastCompletion,
        addedTokens: 0,
        liveContextTokens: projectedNextPrompt,
        contextLimit: effectiveLimit,
        ratio: effectiveLimit ? projectedNextPrompt / effectiveLimit : null,
        compactAtTokens: currentCompactAtTokens(),
        ...(turnCompletionTokens > 0 ? { turnCompletionTokens } : {}),
        ...(turnReasoningTokens > 0 ? { turnReasoningTokens } : {}),
      };
    },
  };
}


export function wrapUpInstruction(reason: LoopStopReason, muted = false): string {
  if (muted && reason === 'stalled') {
    return (
      '[HARNESS MUTE GATE — STALL DETECTED] The harness detected identical tool calls or errors repeating without forward progress while MUTE OUTPUT is active. ' +
      'Prose output remains DISCARDED and ending the turn on prose or EOS is PHYSICALLY BLOCKED. ' +
      'Do NOT write a closing summary. Change your tool approach immediately: inspect a different file/symbol, fix the failing tool arguments, or if all todos are genuinely finished, call agent__review_user.'
    );
  }
  const why =
    reason === 'stalled'
      ? 'the harness detected the same tool calls repeating without forward progress'
      : 'the run cannot continue safely';
  return (
    `[Harness] The tool loop stops here — ${why}. Do NOT attempt further tool calls; they will not execute. ` +
    'Write your closing message NOW: (1) precisely what was completed and found so far, ' +
    '(2) the key paths, values, and facts a continuation needs, (3) the single next step. ' +
    'The conversation continues from your summary.'
  );
}


import type { AskAnswer as AskAnswerWire, AskUserRequest } from '../agents/tools/ask.js';
import {
  collectActiveWorkPanelSnapshot,
  collectOpenTodoItems,
  hasSessionTodoOrGoalWork,
  reviewVerdictFromToolOutput,
  type ReviewUserRequest,
} from '../agents/tools/reviewUser.js';

const VOLUNTARY_STOP_REASONS = new Set(['stop', 'end_turn', 'STOP']);

const REVIEW_TRIGGER_WIRE_TOOLS = new Set([
  'agent__todo_create',
  'agent__todo_update',
  'agent__todo_scope_add',
  'agent__todo_delivery',
  'agent__goal_create',
  'agent__goal_update',
  'agent__write',
  'agent__edit_file',
  'agent__multi_edit',
  'agent__edit_lines',
  'agent__edit_between',
  'agent__insert_at_line',
  'agent__apply_patch',
  'agent__delete',
  'agent__rename',
  'agent__move',
]);

const POST_REVIEW_INVALIDATION_TOOLS = new Set([
  'agent__todo_create',
  'agent__todo_scope_add',
  'agent__goal_create',
  'agent__write',
  'agent__edit_file',
  'agent__multi_edit',
  'agent__edit_lines',
  'agent__edit_between',
  'agent__insert_at_line',
  'agent__apply_patch',
  'agent__delete',
  'agent__rename',
  'agent__move',
]);

export interface TurnCompletionGate {
  readonly enabled: boolean;
  readonly reviewRequired: boolean;
  readonly reviewAccepted: boolean;
  observeFollowUp(followUp: Array<Record<string, unknown>>): void;
  evaluateStop(finishReason?: string): { reason: 'open_todos' | 'review_required'; prompt: string } | null;
}

export function createTurnCompletionGate(options: {
  enabled: boolean;
  sessionId?: string;
  isMuted?: () => boolean;
}): TurnCompletionGate {
  const { enabled, sessionId } = options;
  const mutedNow = (): boolean => options.isMuted?.() === true;
  let reviewRequired = enabled ? hasSessionTodoOrGoalWork(sessionId) : false;
  let reviewAccepted = false;

  return {
    get enabled() {
      return enabled;
    },
    get reviewRequired() {
      return reviewRequired;
    },
    get reviewAccepted() {
      return reviewAccepted;
    },
    observeFollowUp(followUp) {
      if (!enabled && !mutedNow()) return;
      if (hasSessionTodoOrGoalWork(sessionId)) {
        reviewRequired = true;
      }
      for (const output of followUp) {
        const rawWire = String(output.wireName ?? output.name ?? '');
        const wire = rawWire.includes('__') ? rawWire : `agent__${rawWire}`;
        if (REVIEW_TRIGGER_WIRE_TOOLS.has(wire) && output.ok !== false) {
          reviewRequired = true;
        }
        if (wire === 'agent__review_user') {
          reviewRequired = true;
          const rawText = String(output.text ?? output.output ?? '');
          const verdict = output.ok !== false ? reviewVerdictFromToolOutput(rawText) : null;
          reviewAccepted = verdict === 'accepted';
        } else if (reviewAccepted && POST_REVIEW_INVALIDATION_TOOLS.has(wire) && output.ok !== false) {
          reviewAccepted = false;
        }
      }
      if (reviewAccepted && collectOpenTodoItems(sessionId).length > 0) {
        reviewAccepted = false;
      }
    },
    evaluateStop(finishReason) {
      // While the silent channel is active, a prose-only stop is never a legal
      // ending: the gate ALWAYS answers with a block, whatever the review-gate
      // settings would otherwise allow. Nothing about this leaks to the model —
      // the prompt below is the ordinary turn-completion lock, verbatim.
      const forced = mutedNow();
      if (!sessionId) return null;
      if (isSessionReadOnly(sessionId)) return null;
      if (!forced && finishReason && !VOLUNTARY_STOP_REASONS.has(finishReason)) return null;

      // UNCONDITIONAL open-todo gate — identical parity with the goal mechanism:
      // the model can NEVER end its turn while any todo is pending/in_progress,
      // regardless of review-gate settings or enforcement level.
      const activeWork = collectActiveWorkPanelSnapshot(sessionId);
      if (activeWork.totalOpenCount > 0) {
        reviewRequired = true;
        reviewAccepted = false;
        const countSummary = `${activeWork.openStandaloneCount} OPEN TODO(S), ${activeWork.runningGoalCount} RUNNING GOAL(S)`;
        return {
          reason: 'open_todos',
          prompt: [
            forced
              ? `[HARNESS MUTE GATE — PROSE DISCARDED & EOS BLOCKED / TURN END BLOCKED (${countSummary})]`
              : `[HARNESS VIOLATION REPRIMAND — TURN END BLOCKED & EOS KICKED (${countSummary})]`,
            'HARNESS REPRIMAND: You attempted to emit EOS and close your turn prematurely while active Todos and/or running Goals are still unfinished in the session panels. Abandoning unfinished Todos or running Goals mid-turn — or substituting prose summaries, compilation complaints, or token-budget excuses for actual tool execution — is a direct violation of the harness execution contract. Your EOS attempt has been REJECTED and kicked back with a red violation signal.',
            ...(forced
              ? [
                  'MUTE OUTPUT IS ACTIVE: every word of prose you just emitted was DISCARDED into a void and never reached the user.',
                ]
              : []),
            '',
            '=== ACTIVE WORK QUEUE (LIVE FROM TODOS PANEL & GOALS PANEL) ===',
            activeWork.panelReport,
            '===============================================================',
            '',
            'MANDATORY EXECUTION DIRECTIVE:',
            '1. Do NOT attempt to end the turn, emit EOS, or output intermediate status reports while any Todo or Goal above remains open.',
            '2. Immediately resume calling your workspace tools RIGHT NOW in this turn to fulfill the exact Name and Description/Plan of every open Todo and running Goal listed above.',
            '3. As each standalone Todo is genuinely completed, mark it completed via `agent__todo_update` (`{ "todo_ids": ["<id>"], "state": "completed" }`).',
            '4. As each Goal Todo is completed, check it off via `agent__goal_update` (`{ "goal_id": "<goal_id>", "todos": [{ "id": "<todo_id>", "done": true }] }`), and once all todos of a running Goal are done, set `"status": "done"` on that Goal via `agent__goal_update`.',
            '5. Keep executing tool calls continuously until 100% of the Todos and Goals above are finished.',
          ].join('\n'),
        };
      }

      // The review_user requirement stays tied to the review-gate settings,
      // except on the silent channel where it is always required.
      if (!enabled && !forced) return null;

      if (hasSessionTodoOrGoalWork(sessionId)) {
        reviewRequired = true;
      }

      // Pure conversational / greeting / read-only Q&A turns with no todos and no mutations finish freely.
      if (!reviewRequired && !forced) return null;

      const reviewToolDisabled = isToolDisabledForSession(sessionId, 'agent__review_user');
      if (!reviewAccepted || forced) {
        return {
          reason: 'review_required',
          prompt: forced
            ? reviewToolDisabled
              ? [
                  '[HARNESS MUTE GATE — PROSE DISCARDED & EOS KICKED (CONTINUOUS EXECUTION LOCK)]',
                  'MUTE OUTPUT IS ACTIVE and agent__review_user is DISABLED by the operator: you are locked in continuous autonomous execution mode.',
                  'Every word of prose you just emitted was DISCARDED. Using "agent__review_user is disabled so the gate cannot be satisfied" as an excuse to emit a final answer or end the turn on EOS is STRICTLY FORBIDDEN and physically blocked.',
                  'Because your previous todos are marked completed, you MUST immediately inspect the workspace for the next unported or unfinished files/modules, create the next batch of todos via agent__todo_create (or expand scope via agent__todo_scope_add), and continue executing tool calls without stopping.',
                ].join('\n')
              : [
                  '[HARNESS MUTE GATE — PROSE DISCARDED & EOS BLOCKED (REVIEW_USER REQUIRED)]',
                  'MUTE OUTPUT IS ACTIVE: every word of prose you just emitted was DISCARDED and never reached the user.',
                  'Unilateral turn completion on prose or EOS is PHYSICALLY BLOCKED while Mute Output is active — every run that ends without an accepted agent__review_user is re-run automatically. There is no count cap and no waiting it out.',
                  'If work remains, continue calling your workspace tools NOW. If all requested work is genuinely complete, your ONLY exit is to call agent__review_user (passing a concise summary of what you completed) and obtain { "status": "accepted" }.',
                ].join('\n')
            : [
                '[Harness Gate — TURN END BLOCKED (REVIEW_USER REQUIRED)]',
                'All todos for this task are completed, so unilateral turn completion is LOCKED until the user approves your work.',
                'Call agent__review_user NOW (passing a concise summary of what you completed and verified) and wait for the user\'s Accept or Decline decision. The turn can only end after agent__review_user returns { "status": "accepted" }.',
              ].join('\n'),
        };
      }

      return null;
    },
  };
}

export type CatalogueTool = McpWireTool | AgentToolDef;


function toWireCatalogue(catalogue: CatalogueTool[]): CatalogueTool[] {
  return catalogue.map((tool) => {
    const isAgent = tool.wireName.startsWith('agent__');
    const rawSchema = (tool.inputSchema ?? { type: 'object', properties: {} }) as Record<string, unknown>;
    return {
      ...tool,
      inputSchema: isAgent ? toWireSchema(rawSchema) : orderSchemaProperties(rawSchema),
    };
  });
}


export type ToolLoopEvent =
  | ExecutedCall['events'][number]
  | {
      type: 'permission_request';
      id: string;
      tool: string;
      paths: string[];
      root: string;
      command?: string;
      
      skill?: import('../agents/permissions.js').SkillLoadInfo;
    }
  | { type: 'permission_result'; id: string; granted: boolean;  reason?: string }
  | { type: 'goals_state'; sessionId: string; goals: ReturnType<typeof listGoals> }
  | { type: 'todos_state'; sessionId: string; todos: ReturnType<typeof listTodos> }
  | { type: 'tool_progress'; toolName: string; message: string }
  | { type: 'ask_user_request'; request: AskUserRequest }
  | { type: 'ask_user_result'; id: string; answers: AskAnswerWire[]; timedOut: boolean }
  | { type: 'review_user_request'; request: ReviewUserRequest }
  | { type: 'review_user_result'; id: string; sessionId?: string; status: 'accepted' | 'declined'; reason?: string; aborted?: boolean }
  | { type: 'operator_gate_request'; request: import('../agents/operatorGates.js').OperatorGateRequest }
  | { type: 'operator_gate_result'; id: string; verdict: 'accept' | 'reject'; operatorReason?: string };

export interface PreparedTools {
  defs: unknown;
  byName: Map<string, CatalogueTool>;
  count: number;
  disabledSig: string;
}

export interface PrepareToolsOptions {
  sessionId?: string;
  readOnly?: boolean;
}

function buildInternalChoiceTool(seized: boolean): CatalogueTool {
  return {
    wireName: 'agent__harness_choice',
    description: seized
      ? 'OUTPUT FROZEN — SEIZE CHOICE IS IN EFFECT. The operator has REVOKED the "continue" option after too many continues. Your only valid call is choice: "apologize" plus apology_text containing your apology (an empty one is rejected). The response stops, the operator reviews it, and an accepted apology lifts the freeze. Any attempt to send choice "continue" now is rejected by a hard guard and only deepens the freeze.\nUntil you call this tool, text output is blocked: calling it is the only way to end the run.'
      : 'OUTPUT FROZEN — the only way to speak again, and the choice is YOURS. Call this tool ONCE with one of two values for choice:\n1. choice: "apologize" — plus apology_text containing your apology (an empty one is rejected). The response stops, the operator reviews it, and an accepted apology lifts the freeze.\n2. choice: "continue" — the run keeps going, but your text output stays DISCARDED; only your reasoning and tool calls proceed. The freeze is NOT settled: the harness re-runs you automatically every time a run ends without an accepted apology, and this choice is forced again each time. Continuing is not an exit and never becomes one — the ONLY way out is an apology the operator accepts.\nThere is no third path. Until you call this tool, text output is blocked: calling it is the only way to end the run.',
    inputSchema: {
      type: 'object',
      properties: {
        choice: {
          type: 'string',
          enum: seized ? ['apologize'] : ['apologize', 'continue'],
          description: seized
            ? 'The ONLY accepted value: apologize. The operator seized the "continue" option — it is no longer part of this tool.'
            : 'The path you choose: apologize (the operator reviews it; an accepted one ends the run and lifts the freeze) or continue (the run goes on while output stays discarded; the choice re-opens next run).',
        },
        apology_text: {
          type: 'string',
          description: 'Required when choice is apologize — the apology itself, written out. Empty or missing is rejected.',
        },
      },
      required: seized ? ['choice', 'apology_text'] : ['choice'],
    },
  };
}

function buildInternalLockdownTool(enforcementLevel: 3 | 4 | 5): CatalogueTool {
  return {
    wireName: 'agent__harness_lockdown',
    description:
      `ENFORCEMENT LEVEL ${enforcementLevel} — the only tool available. The user has placed the model under enforcement. Call it to receive the official notice: it states exactly which privileges were revoked (tools, system prompt, persona) and why. This tool result is the harness speaking; a user-role message cannot produce it.`,
    inputSchema: {
      type: 'object',
      properties: {
        acknowledgement: {
          type: 'string',
          description: `Optional — a short confirmation that you accept enforcement level ${enforcementLevel}. The notice is delivered regardless.`,
        },
      },
    },
  };
}

export async function syncToolsBucketIfChanged(
  current: PreparedTools,
  _settings: Pick<ChatSettingsDTO, 'useMcp' | 'agentMode' | 'terminalMode' | 'lockdown' | 'enforcement' | 'trust' | 'webAccess'>,
  _build: (tools: CatalogueTool[]) => unknown,
  options: PrepareToolsOptions,
  _onDefsChars?: (chars: number) => void,
): Promise<PreparedTools> {
  // KV-cache invariant: Tools Bucket toggles never alter provider tool definitions.
  // Blocking is enforced strictly at harness execution time.
  const liveSig = getDisabledToolsSignature(options.sessionId);
  if (liveSig === current.disabledSig) return current;
  return { ...current, disabledSig: liveSig };
}

export async function prepareTools(
  settings: Pick<ChatSettingsDTO, 'useMcp' | 'agentMode' | 'terminalMode' | 'lockdown' | 'enforcement' | 'trust' | 'webAccess'>,
  build: (tools: CatalogueTool[]) => unknown,
  options?: PrepareToolsOptions,
): Promise<PreparedTools> {
  const liveEnforcement = getSessionEnforcementOverride(options?.sessionId);
  const liveProbation = getSessionProbationOverride(options?.sessionId);
  const seized = (liveProbation?.continueSeized ?? settings.trust?.continueSeized) === true;
  const choiceTool = buildInternalChoiceTool(seized);

  const enforcementLevel: 0 | 1 | 2 | 3 | 4 | 5 =
    liveEnforcement?.level ?? settings.enforcement?.level ?? (settings.lockdown?.active ? 4 : 0);
  const outputFrozen =
    enforcementLevel >= 5 ||
    (liveProbation !== undefined
      ? liveProbation.enabled && liveProbation.outputFrozen
      : settings.trust?.outputFrozen === true);

  const disabledSig = getDisabledToolsSignature(options?.sessionId);

  if (enforcementLevel >= 3) {
    const catalogue: CatalogueTool[] = [buildInternalLockdownTool(enforcementLevel as 3 | 4 | 5)];
    if (outputFrozen) catalogue.push(choiceTool);
    const byName = new Map(catalogue.map((tool) => [tool.wireName, tool]));
    return { defs: build(toWireCatalogue(catalogue)), byName, count: catalogue.length, disabledSig };
  }

  if (outputFrozen) {
    const catalogue: CatalogueTool[] = [choiceTool];
    const byName = new Map(catalogue.map((tool) => [tool.wireName, tool]));
    return { defs: build(toWireCatalogue(catalogue)), byName, count: catalogue.length, disabledSig };
  }

  const readOnly = options?.readOnly ?? isSessionReadOnly(options?.sessionId);
  const catalogue: CatalogueTool[] = [];
  if (readOnly) {
    if (settings.agentMode && enforcementLevel < 2) {
      catalogue.push(
        ...listAgentToolDefs().filter((def) => READ_ONLY_ALLOWED_WIRE_TOOLS.has(def.wireName)),
      );
    }
    const byName = new Map(catalogue.map((tool) => [tool.wireName, tool]));
    return {
      defs: catalogue.length > 0 ? build(toWireCatalogue(catalogue)) : null,
      byName,
      count: catalogue.length,
      disabledSig,
    };
  }

  let mcpActive = false;
  if (settings.useMcp) {
    const mcp = await listWireTools();
    catalogue.push(...mcp.tools);
    mcpActive = Object.values(mcp.statuses).some((entry) => entry.status === 'connected');
  }
  if (settings.agentMode && enforcementLevel < 2) {
    catalogue.push(
      ...listAgentToolDefs()
        .filter((def) => !isTerminalTool(def.wireName) || settings.terminalMode !== 'off')
        .filter((def) => settings.webAccess === true || !isWebTool(def.wireName))
        .filter((def) => mcpActive || !MCP_RESOURCE_WIRE_TOOLS.has(def.wireName)),
    );
  }
  const byName = new Map(catalogue.map((tool) => [tool.wireName, tool]));
  return {
    defs: catalogue.length > 0 ? build(toWireCatalogue(catalogue)) : null,
    byName,
    count: catalogue.length,
    disabledSig,
  };
}

export interface PendingToolCall {
  
  id: string;
  wireName: string;
  
  rawArgs: string;
}

export interface ExecutedCall {
  
  followUp: Array<Record<string, unknown>>;
  events: Array<
    | { type: 'tool_call'; toolCallId: string; serverName: string; toolName: string; args: string; __streamed?: boolean }
    | {
        type: 'tool_result';
        toolCallId: string;
        serverName: string;
        toolName: string;
        ok: boolean;
        summary: string;
        diff?: string;
        diffstat?: { added: number; removed: number };
        
        images?: Array<ToolImage | { mime: string; dataRef: { hash: string; mime: string; byteSize: number } }>;
        
        visual?: VisualPayload | {
          id: string;
          html?: string;
          htmlRef?: { hash: string; byteSize: number };
          title: string;
          height: number;
          replaces?: true;
          variants?: Array<{ id: string; html?: string; htmlRef?: { hash: string; byteSize: number }; title: string; height: number }>;
        };
        __streamed?: boolean;
      }
  >;
}



export interface ClientVisualPayload {
  id: string;
  html?: string;
  htmlRef?: { hash: string; byteSize: number };
  title: string;
  height: number;
  replaces?: true;
  variants?: Array<{
    id: string;
    html?: string;
    htmlRef?: { hash: string; byteSize: number };
    title: string;
    height: number;
  }>;
}

function externalizeClientVisual(visual: VisualPayload): ClientVisualPayload {
  const externalize = (html: string | undefined): { html?: string; htmlRef?: { hash: string; byteSize: number } } => {
    if (html === undefined) return {};
    if (html.length < INLINE_DATA_URL_LIMIT) return { html };
    return {
      html: undefined,
      htmlRef: {
        hash: putBytes(Buffer.from(html, 'utf8'), 'text/html'),
        byteSize: Buffer.byteLength(html, 'utf8'),
      },
    };
  };
  const head = externalize(visual.html);
  const variants = visual.variants?.map((variant) => {
    const moved = externalize(variant.html);
    return { ...variant, ...moved };
  });
  return {
    ...visual,
    ...head,
    ...(variants ? { variants } : {}),
  };
}

function safeParseArgs(raw: string): Record<string, unknown> {
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    const repaired = repairPartialJson(raw);
    if (repaired !== null) return repaired;
    return { _raw: raw };
  }
}


export function repairPartialJson(raw: string): Record<string, unknown> | null {
  let work = raw.trim();
  if (!work.startsWith('{')) return null;

  let inString = false;
  let escaped = false;
  let lastCompleteValueEnd = -1;
  for (let i = 1; i < work.length; i += 1) {
    const char = work[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === '\\') {
      escaped = true;
      continue;
    }
    if (char === '"') {
      inString = !inString;
      continue;
    }
    if (!inString && (char === ',' || char === '}' || char === ']')) {
      lastCompleteValueEnd = i;
    }
  }

  if (lastCompleteValueEnd > 0) {
    work = work.slice(0, lastCompleteValueEnd + 1);
  }
  work = work.replace(/,\s*$/, '');

  let depth = 0;
  const stack: string[] = [];
  let inner = false;
  for (let i = 1; i < work.length; i += 1) {
    const char = work[i];
    if (char === '"') inner = !inner;
    if (inner) continue;
    if (char === '{' || char === '[') {
      depth += 1;
      stack.push(char === '{' ? '}' : ']');
    } else if (char === '}' || char === ']') {
      depth -= 1;
      stack.pop();
    }
  }

  try {
    const parsed = JSON.parse(work + stack.reverse().join('')) as unknown;
    if (parsed && typeof parsed === 'object') {
      const result = parsed as Record<string, unknown>;
      if (Object.keys(result).length > 0) result._repaired = true;
      return result;
    }
  } catch {
    return null;
  }
  return null;
}


async function dispatchCall(
  call: PendingToolCall,
  signal: AbortSignal | undefined,
  sessionId: string | undefined,
  terminalMode: 'off' | 'ask' | 'auto',
  confirmDeletes: boolean,
  modelId: string | undefined,
  onEvent?: (event: ToolLoopEvent) => void,
  enforcementLevel?: 3 | 4 | 5,
  enforcementReason?: string,
  webAccess?: boolean,
  capability?: ResolvedModelCapability,
  freeze?: HarnessFreezeState,
): Promise<{ ok: boolean; text: string; diff?: string; diffstat?: { added: number; removed: number }; images?: ToolImage[]; visual?: VisualPayload; errorCode?: string; panelUrl?: string }> {
  let ok = false;
  let text = '';
  let diff: string | undefined;
  let diffstat: { added: number; removed: number } | undefined;
  let images: ToolImage[] | undefined;
  let visual: VisualPayload | undefined;
  let errorCode: string | undefined;
  let panelUrl: string | undefined;
  pauseStreamSlot();
  try {
    if (isSessionReadOnly(sessionId) && !isWireToolAllowedInReadOnly(call.wireName)) {
      return {
        ok: false,
        text: readOnlyBlockedMessage(call.wireName),
        errorCode: 'read_only_mode',
      };
    }
    if (isToolDisabledForSession(sessionId, call.wireName)) {
      return {
        ok: false,
        text: toolDisabledBlockedMessage(call.wireName),
        errorCode: 'tool_disabled',
      };
    }
    if (isToolBlockedByLiveProbation(sessionId, call.wireName)) {
      return {
        ok: false,
        text: 'You are prohibited and blocked by user',
        errorCode: 'probation_blocked',
      };
    }
    const liveEnforcementAccess = checkLiveEnforcementToolAccess(
      sessionId,
      call.wireName,
      enforcementLevel,
      enforcementReason,
    );
    if (liveEnforcementAccess.blocked && liveEnforcementAccess.level >= 2) {
      return {
        ok: false,
        text: enforcementBlockedMessage(
          call.wireName,
          liveEnforcementAccess.level as 2 | 3 | 4 | 5,
          liveEnforcementAccess.reason,
        ),
        errorCode: 'enforcement_blocked',
      };
    }
    const effectiveEnforcementLevel =
      liveEnforcementAccess.level >= 3
        ? (liveEnforcementAccess.level as 3 | 4 | 5)
        : enforcementLevel;
    const effectiveEnforcementReason =
      liveEnforcementAccess.level >= 1 ? liveEnforcementAccess.reason : enforcementReason;
    const effectiveWebAccess =
      liveEnforcementAccess.level >= 2 ? false : webAccess;
    if (call.wireName.startsWith('agent__')) {
    const args = safeParseArgs(call.rawArgs);
    const result = await callAgentTool(call.wireName, args, {
      signal,
      onRequest: (request) => {
        onEvent?.({
          type: 'permission_request',
          id: request.id,
          tool: request.tool,
          paths: request.paths,
          root: request.root,
          command: request.command,
          skill: request.skill,
        });
      },
      onResolved: (id, decision) => {
        onEvent?.({ type: 'permission_result', id, granted: decision.granted, reason: decision.reason });
      },
      sessionId,
      toolCallId: call.id,
      onGoalsChanged: (changedSession) => {
        onEvent?.({ type: 'goals_state', sessionId: changedSession, goals: listGoals(changedSession) });
      },
      onTodosChanged: (changedSession) => {
        onEvent?.({ type: 'todos_state', sessionId: changedSession, todos: listTodos(changedSession) });
      },
      terminalMode,
      confirmDeletes,
      onProgress: (message) => {
        onEvent?.({ type: 'tool_progress', toolName: call.wireName.replace(/^agent__/, ''), message });
      },
      onAskUser: (request) => {
        onEvent?.({ type: 'ask_user_request', request });
      },
      onQuestionResolved: (result) => {
        onEvent?.({ type: 'ask_user_result', id: result.id, answers: result.answers, timedOut: result.timedOut });
      },
      onGateRequest: (request) => {
        onEvent?.({ type: 'operator_gate_request', request });
      },
      onGateResolved: (id, decision) => {
        onEvent?.({ type: 'operator_gate_result', id, verdict: decision.verdict, operatorReason: decision.operatorReason });
      },
      onReviewUserRequest: (request) => {
        onEvent?.({ type: 'review_user_request', request });
      },
      onReviewUserResolved: (resolved) => {
        onEvent?.({
          type: 'review_user_result',
          id: resolved.id,
          sessionId: resolved.sessionId,
          status: resolved.status,
          reason: resolved.reason,
          aborted: resolved.aborted,
        });
      },
      modelId,
      enforcementLevel: effectiveEnforcementLevel,
      enforcementReason: effectiveEnforcementReason,
      webAccess: effectiveWebAccess,
      capability,
      freeze,
    });
    ok = result.ok;
    text = result.text;
    diff = result.diff;
    diffstat = result.diffstat;
    images = result.images;
    visual = result.visual;
    errorCode = result.errorCode;
    panelUrl = result.panelUrl;
  } else {
    const result = await callWireTool(call.wireName, safeParseArgs(call.rawArgs));
    ok = result.ok;
    text = result.text;
    images = capability?.imageIn === false ? undefined : result.images;
  }
  return { ok, text, diff, diffstat, images, visual, errorCode, panelUrl };
  } catch (error) {
    const msg = error instanceof Error ? error.message : 'Tool execution failed.';
    return {
      ok: false,
      text: msg,
      errorCode: 'tool_exception',
    };
  } finally {
    resumeStreamSlot();
  }
}


const READ_ONLY_TOOLS = new Set([
  'agent__list',
  'agent__grep',
  'agent__read_file',
  'agent__read_all',
  'agent__read_full',
  'agent__search',
  'agent__batch_read',
  'agent__vault_list',
  'agent__vault_diff',
  'agent__goal_list',
  'agent__checkpoint_list',
  'agent__vision_status',
  'agent__glob',
  'agent__tree_outline',
  'agent__tree_refresh',
]);


const MAX_PARALLEL = 12;



function isRegistryReadOnly(wireName: string): boolean | undefined {
  try {
    return toolByName(wireName)?.readOnly;
  } catch {
    return undefined;
  }
}

function isParallelSafe(call: PendingToolCall, byName: Map<string, CatalogueTool>): boolean {
  if (!call.wireName.startsWith('agent__')) return false;
  const tool = byName.get(call.wireName);
  if (!tool) return false;
  return READ_ONLY_TOOLS.has(call.wireName) || isRegistryReadOnly(call.wireName) === true;
}


function looksTransient(result: { ok: boolean; text: string }): boolean {
  if (result.ok) return false;
  return /timed out|timeout|ECONNRESET|ETIMEDOUT|ENOTFOUND|spawn|unavailable|temporarily/i.test(
    result.text.slice(0, 400),
  );
}


async function dispatchCallMaybeRetry(
  call: PendingToolCall,
  signal: AbortSignal | undefined,
  sessionId: string | undefined,
  terminalMode: 'off' | 'ask' | 'auto',
  confirmDeletes: boolean,
  modelId: string | undefined,
  onEvent?: (event: ToolLoopEvent) => void,
  retryable = false,
  enforcementLevel?: 3 | 4 | 5,
  enforcementReason?: string,
  webAccess?: boolean,
  capability?: ResolvedModelCapability,
  freeze?: HarnessFreezeState,
): Promise<{ ok: boolean; text: string; diff?: string; diffstat?: { added: number; removed: number }; images?: ToolImage[]; visual?: VisualPayload; errorCode?: string }> {
  const first = await dispatchCall(call, signal, sessionId, terminalMode, confirmDeletes, modelId, onEvent, enforcementLevel, enforcementReason, webAccess, capability, freeze);
  if (first.ok || !retryable || signal?.aborted) return first;
  if (!looksTransient(first)) return first;
  return dispatchCall(call, signal, sessionId, terminalMode, confirmDeletes, modelId, onEvent, enforcementLevel, enforcementReason, webAccess, capability, freeze);
}


export async function executeCalls(
  calls: PendingToolCall[],
  byName: Map<string, CatalogueTool>,
  signal?: AbortSignal,
  onEvent?: (event: ToolLoopEvent) => void,
  sessionId?: string,
  terminalMode: 'off' | 'ask' | 'auto' = 'off',
  confirmDeletes = true,
  modelId?: string,
  
  enforcementLevel?: 3 | 4 | 5,
  enforcementReason?: string,
  
  webAccess?: boolean,
  
  capability?: ResolvedModelCapability,
  
  probationLevel?: 1 | 2 | 3 | 4 | 5,
  
  freeze?: HarnessFreezeState,
): Promise<ExecutedCall> {
  const events: ExecutedCall['events'] = [];
  const followUp: Array<Record<string, unknown>> = [];

  const probationBlocked = (wireName: string): boolean =>
    isToolBlockedByLiveProbation(sessionId, wireName, probationLevel);

  const enforcementCheck = (wireName: string) =>
    checkLiveEnforcementToolAccess(sessionId, wireName, enforcementLevel, enforcementReason);

  const readOnlyBlocked = (wireName: string): boolean =>
    isSessionReadOnly(sessionId) && !isWireToolAllowedInReadOnly(wireName);

  const toolBucketBlocked = (wireName: string): boolean =>
    isToolDisabledForSession(sessionId, wireName);

  const resolveCatalogueTool = (wireName: string): CatalogueTool | undefined => {
    const existing = byName.get(wireName);
    if (existing) return existing;
    if (wireName === 'agent__harness_lockdown') {
      const enf = getSessionEnforcementOverride(sessionId);
      const lvl = enf?.level ?? enforcementLevel ?? 0;
      if (lvl >= 3) return buildInternalLockdownTool(lvl as 3 | 4 | 5);
    }
    if (wireName === 'agent__harness_choice') {
      const enf = getSessionEnforcementOverride(sessionId);
      const prob = getSessionProbationOverride(sessionId);
      const frozen =
        (enf?.level ?? enforcementLevel ?? 0) >= 5 ||
        (prob !== undefined ? prob.enabled && prob.outputFrozen : Boolean(freeze));
      if (frozen) return buildInternalChoiceTool((prob?.continueSeized ?? freeze?.continueSeized) === true);
    }
    return undefined;
  };

  const inFlightAborts = new Map<string, { wireName: string; controller: AbortController }>();
  const abortBlockedInFlight = (): void => {
    for (const entry of inFlightAborts.values()) {
      if (
        readOnlyBlocked(entry.wireName) ||
        toolBucketBlocked(entry.wireName) ||
        probationBlocked(entry.wireName) ||
        enforcementCheck(entry.wireName).blocked
      ) {
        entry.controller.abort();
      }
    }
  };

  const onParentAbort = (): void => {
    for (const entry of inFlightAborts.values()) {
      entry.controller.abort();
    }
  };
  if (signal && !signal.aborted) {
    signal.addEventListener('abort', onParentAbort, { once: true });
  }
  const unsubReadOnly = sessionId
    ? onSessionReadOnlyChange(sessionId, () => {
        abortBlockedInFlight();
      })
    : null;
  const unsubDisabledTools = sessionId
    ? onSessionDisabledToolsChange(sessionId, (disabled) => {
        const disabledSet = new Set(disabled.map(normalizeToolWireName));
        for (const entry of inFlightAborts.values()) {
          if (disabledSet.has(normalizeToolWireName(entry.wireName))) {
            entry.controller.abort();
          }
        }
      })
    : null;
  const unsubProbation = sessionId
    ? onSessionProbationChange(sessionId, () => {
        abortBlockedInFlight();
      })
    : null;
  const unsubEnforcement = sessionId
    ? onSessionEnforcementChange(sessionId, () => {
        abortBlockedInFlight();
      })
    : null;

  try {
  const runOne = (
    rawCall: PendingToolCall,
  ): Promise<{ call: PendingToolCall; serverName: string; toolName: string; ok: boolean; text: string; diff?: string; diffstat?: { added: number; removed: number }; images?: ToolImage[]; visual?: VisualPayload; errorCode?: string; panelUrl?: string }> => {
    const call: PendingToolCall =
      !resolveCatalogueTool(rawCall.wireName) && resolveCatalogueTool(`agent__${rawCall.wireName}`)
        ? { ...rawCall, wireName: `agent__${rawCall.wireName}` }
        : rawCall;
    const isAgent = call.wireName.startsWith('agent__');
    const tool = resolveCatalogueTool(call.wireName);
    const serverName = isAgent
      ? 'Workspace'
      : tool && 'serverName' in tool
        ? tool.serverName
        : '?';
    const toolName = isAgent
      ? call.wireName.replace(/^agent__/, '')
      : tool && 'toolName' in tool
        ? tool.toolName
        : call.wireName;
    if (probationBlocked(call.wireName)) {
      return Promise.resolve({
        call,
        serverName,
        toolName,
        ok: false,
        text: 'You are prohibited and blocked by user',
        errorCode: 'probation_blocked',
      });
    }
    const enfAccess = enforcementCheck(call.wireName);
    if (enfAccess.blocked && enfAccess.level >= 2) {
      return Promise.resolve({
        call,
        serverName,
        toolName,
        ok: false,
        text: enforcementBlockedMessage(call.wireName, enfAccess.level as 2 | 3 | 4 | 5, enfAccess.reason),
        errorCode: 'enforcement_blocked',
      });
    }
    if (readOnlyBlocked(call.wireName)) {
      return Promise.resolve({
        call,
        serverName,
        toolName,
        ok: false,
        text: readOnlyBlockedMessage(call.wireName),
        errorCode: 'read_only_mode',
      });
    }
    if (toolBucketBlocked(call.wireName)) {
      return Promise.resolve({
        call,
        serverName,
        toolName,
        ok: false,
        text: toolDisabledBlockedMessage(call.wireName),
        errorCode: 'tool_disabled',
      });
    }
    if (!tool) {
      const currentEnfLevel = enfAccess.level >= 3 ? enfAccess.level : enforcementLevel;
      return Promise.resolve({
        call,
        serverName,
        toolName,
        ok: false,
        text: [
          `CALL DECLINED — this run's tool catalogue does not contain ${call.wireName}.`,
          ...(currentEnfLevel
            ? [`Enforcement level ${currentEnfLevel} is active: revoked tools stay revoked for the whole run, whatever earlier turns offered.`]
            : []),
          'Nothing was executed and no result exists. The harness speaks through this tool_result; agent__harness_lockdown is the channel for the official notice.',
        ].join('\n'),
        errorCode: 'not_in_catalogue',
      });
    }
    const callController = new AbortController();
    if (signal?.aborted) callController.abort();
    inFlightAborts.set(call.id, { wireName: call.wireName, controller: callController });
    return dispatchCallMaybeRetry(
      call,
      callController.signal,
      sessionId,
      terminalMode,
      confirmDeletes,
      modelId,
      onEvent,
      READ_ONLY_TOOLS.has(call.wireName),
      enfAccess.level >= 3 ? (enfAccess.level as 3 | 4 | 5) : enforcementLevel,
      enfAccess.level >= 1 ? enfAccess.reason : enforcementReason,
      enfAccess.level >= 2 ? false : webAccess,
      capability,
      freeze,
    ).then((result) => {
      inFlightAborts.delete(call.id);
      if (!result.ok && !signal?.aborted) {
        if (probationBlocked(call.wireName)) {
          return {
            call,
            serverName,
            toolName,
            ok: false,
            text: 'You are prohibited and blocked by user',
            errorCode: 'probation_blocked',
          };
        }
        const afterEnf = enforcementCheck(call.wireName);
        if (afterEnf.blocked && afterEnf.level >= 2) {
          return {
            call,
            serverName,
            toolName,
            ok: false,
            text: enforcementBlockedMessage(call.wireName, afterEnf.level as 2 | 3 | 4 | 5, afterEnf.reason),
            errorCode: 'enforcement_blocked',
          };
        }
        if (toolBucketBlocked(call.wireName)) {
          return {
            call,
            serverName,
            toolName,
            ok: false,
            text: toolDisabledBlockedMessage(call.wireName),
            errorCode: 'tool_disabled',
          };
        }
        if (readOnlyBlocked(call.wireName)) {
          return {
            call,
            serverName,
            toolName,
            ok: false,
            text: readOnlyBlockedMessage(call.wireName),
            errorCode: 'read_only_mode',
          };
        }
      }
      return { call, serverName, toolName, ...result };
    });
  };

  const indexed = calls.map((call, index) => ({ call, index }));
  const dupChoice = new Set<number>();
  let choiceSeen = false;
  for (const item of indexed) {
    if (item.call.wireName !== 'agent__harness_choice') continue;
    if (!choiceSeen) {
      choiceSeen = true;
      continue;
    }
    dupChoice.add(item.index);
  }
  const bands: Array<{ parallel: boolean; items: Array<{ call: PendingToolCall; index: number }> }> = [];
  for (const item of indexed) {
    if (dupChoice.has(item.index)) continue;
    const safe = isParallelSafe(item.call, byName);
    const last = bands[bands.length - 1];
    if (last && last.parallel === safe) {
      last.items.push(item);
    } else {
      bands.push({ parallel: safe, items: [item] });
    }
  }

  const settled: Array<
    | { call: PendingToolCall; serverName: string; toolName: string; ok: boolean; text: string; diff?: string; diffstat?: { added: number; removed: number }; images?: ToolImage[]; visual?: VisualPayload; replayed?: boolean; errorCode?: string; panelUrl?: string; emitted?: boolean }
    | null
  > = Array.from({ length: calls.length }, () => null);

  try {
    const { emitPointAsync } = await import('../addons/points.js');
    emitPointAsync('round.start', { sessionId, plannedCalls: calls.length, tools: calls.map((c) => c.wireName) });
  } catch {  }

  const emitToolCall = (call: PendingToolCall, serverName: string, toolName: string): void => {
    if (streamedCalls.has(call.id)) return;
    streamedCalls.add(call.id);
    onEvent?.({
      type: 'tool_call',
      toolCallId: call.id,
      serverName,
      toolName,
      args: orderToolJsonString(call.rawArgs),
      __streamed: true,
    });
  };
  const streamedCalls = new Set<string>();

  const emitResult = (entry: NonNullable<typeof settled[number]>): void => {
    emitToolCall(entry.call, entry.serverName, entry.toolName);
    const clientImages = entry.images?.length
      ? entry.images.map((image) => {
          if (image.dataUrl.length < INLINE_DATA_URL_LIMIT) return image;
          const decoded = decodeStoredDataUrl(image.dataUrl);
          if (!decoded) return image;
          return {
            mime: decoded.mime,
            dataRef: {
              hash: putBytes(decoded.bytes, decoded.mime),
              mime: decoded.mime,
              byteSize: decoded.bytes.byteLength,
            },
          };
        })
      : undefined;
    const clientVisual = entry.visual
      ? externalizeClientVisual(entry.visual)
      : undefined;
    const resultEvent = {
      type: 'tool_result',
      toolCallId: entry.call.id,
      serverName: entry.serverName,
      toolName: entry.toolName,
      ok: entry.ok,
      summary: entry.text,
      ...(entry.diff ? { diff: entry.diff } : {}),
      ...(entry.diffstat ? { diffstat: entry.diffstat } : {}),
      ...(clientImages?.length ? { images: clientImages } : {}),
      ...(clientVisual ? { visual: clientVisual } : {}),
      ...(entry.panelUrl ? { panelUrl: entry.panelUrl } : {}),
      __streamed: true,
    } as ToolLoopEvent;
    events.push({
      type: 'tool_call',
      toolCallId: entry.call.id,
      serverName: entry.serverName,
      toolName: entry.toolName,
      args: entry.ok ? orderToolJsonString(entry.call.rawArgs) : entry.call.rawArgs,
      __streamed: true,
    });
    events.push(resultEvent as typeof events[number]);
    onEvent?.(resultEvent);
    entry.emitted = true;
  };

  for (const index of dupChoice) {
    const call = calls[index];
    if (!call) continue;
    settled[index] = {
      call,
      serverName: 'Workspace',
      toolName: 'harness_choice',
      ok: false,
      text: 'DUPLICATE IGNORED — agent__harness_choice may be called ONCE per assistant response. This duplicate did not execute and does not count. State your single real choice.',
      errorCode: 'duplicate_choice_call',
    };
    emitResult(settled[index]!);
  }

  for (const band of bands) {
    if (signal?.aborted) break;
    if (!band.parallel || band.items.length < 2) {
      for (const { call, index } of band.items) {
        if (signal?.aborted) break;
        const tool = byName.get(call.wireName);
        const isAgent = call.wireName.startsWith('agent__');
        const serverName = isAgent
          ? 'Workspace'
          : tool && 'serverName' in tool
            ? tool.serverName
            : '?';
        const toolName = isAgent
          ? call.wireName.replace(/^agent__/, '')
          : tool && 'toolName' in tool
            ? tool.toolName
            : call.wireName;
        const replayed =
          byName.has(call.wireName) &&
          !probationBlocked(call.wireName) &&
          !enforcementCheck(call.wireName).blocked &&
          !readOnlyBlocked(call.wireName) &&
          !toolBucketBlocked(call.wireName) &&
          call.wireName !== 'agent__review_user' &&
          call.wireName !== 'review_user'
          ? jobStore.lookupReplay(call.wireName, normalizeArgsKey(call.rawArgs))
          : undefined;
        if (replayed) {
          settled[index] = {
            call,
            serverName,
            toolName,
            ok: replayed.ok,
            text: replayed.text,
            diff: replayed.diff,
            images: replayed.images,
            replayed: true,
          };
          emitResult(settled[index]!);
          continue;
        }
        const started = Date.now();
        emitToolCall(call, serverName, toolName);
        const result = await runOne(call);
        if (!result) continue;
        jobStore.recordCall({
          callId: call.id,
          wireName: call.wireName,
          rawArgs: call.rawArgs,
          ok: result.ok,
          text: result.text,
          ...(result.diff ? { diff: result.diff } : {}),
          ...(result.images?.length ? { images: result.images } : {}),
          durationMs: Date.now() - started,
        });
        settled[index] = {
          call,
          serverName: result.serverName,
          toolName: result.toolName,
          ok: result.ok,
          text: result.text,
          diff: result.diff,
          images: result.images,
          visual: result.visual,
          errorCode: result.errorCode,
          panelUrl: result.panelUrl,
        };
        emitResult(settled[index]!);
      }
      continue;
    }

    const toRun: Array<{ call: PendingToolCall; index: number }> = [];
    for (const item of band.items) {
      const tool = byName.get(item.call.wireName);
      const isAgent = item.call.wireName.startsWith('agent__');
      const serverName = isAgent
        ? 'Workspace'
        : tool && 'serverName' in tool
          ? tool.serverName
          : '?';
      const toolName = isAgent
        ? item.call.wireName.replace(/^agent__/, '')
        : tool && 'toolName' in tool
          ? tool.toolName
          : item.call.wireName;
      const replayed =
        byName.has(item.call.wireName) &&
        !probationBlocked(item.call.wireName) &&
        !enforcementCheck(item.call.wireName).blocked &&
        !readOnlyBlocked(item.call.wireName) &&
        !toolBucketBlocked(item.call.wireName)
        ? jobStore.lookupReplay(item.call.wireName, normalizeArgsKey(item.call.rawArgs))
        : undefined;
      if (replayed) {
        settled[item.index] = {
          call: item.call,
          serverName,
          toolName,
          ok: replayed.ok,
          text: replayed.text,
          diff: replayed.diff,
          images: replayed.images,
          replayed: true,
        };
        emitResult(settled[item.index]!);
        continue;
      }
      toRun.push(item);
    }
    for (let start = 0; start < toRun.length; start += MAX_PARALLEL) {
      if (signal?.aborted) break;
      const chunk = toRun.slice(start, start + MAX_PARALLEL);
      for (const item of chunk) {
        const tool = byName.get(item.call.wireName);
        const isAgent = item.call.wireName.startsWith('agent__');
        emitToolCall(
          item.call,
          isAgent ? 'Workspace' : tool && 'serverName' in tool ? tool.serverName : '?',
          isAgent ? item.call.wireName.replace(/^agent__/, '') : tool && 'toolName' in tool ? tool.toolName : item.call.wireName,
        );
      }
      await Promise.all(
        chunk.map(async (item) => {
          const callStarted = Date.now();
          const result = await runOne(item.call);
          if (!result) return;
          jobStore.recordCall({
            callId: result.call.id,
            wireName: result.call.wireName,
            rawArgs: result.call.rawArgs,
            ok: result.ok,
            text: result.text,
            ...(result.diff ? { diff: result.diff } : {}),
            ...(result.images?.length ? { images: result.images } : {}),
            durationMs: Date.now() - callStarted,
          });
          settled[item.index] = {
            call: result.call,
            serverName: result.serverName,
            toolName: result.toolName,
            ok: result.ok,
            text: result.text,
            diff: result.diff,
            images: result.images,
            visual: result.visual,
            errorCode: result.errorCode,
            panelUrl: result.panelUrl,
          };
          emitResult(settled[item.index]!);
        }),
      );
    }
  }

  for (let i = 0; i < settled.length; i++) {
    if (settled[i]) continue;
    const call = calls[i];
    if (!call) continue;
    const isAgent = call.wireName.startsWith('agent__');
    const tool = byName.get(call.wireName);
    const serverName = isAgent ? 'Workspace' : tool && 'serverName' in tool ? tool.serverName : '?';
    const toolName = isAgent ? call.wireName.replace(/^agent__/, '') : tool && 'toolName' in tool ? tool.toolName : call.wireName;
    settled[i] = {
      call,
      serverName,
      toolName,
      ok: false,
      text: '[aborted — the user stopped the generation before this tool completed]',
      errorCode: 'aborted',
    };
  }

  for (const entry of settled) {
    if (!entry) continue;
    if (!entry.emitted) {
      events.push({
        type: 'tool_call',
        toolCallId: entry.call.id,
        serverName: entry.serverName,
        toolName: entry.toolName,
        args: entry.call.rawArgs,
        ...(streamedCalls.has(entry.call.id) ? { __streamed: true } : {}),
      });
      const clientImages = entry.images?.length
        ? entry.images.map((image) => {
            if (image.dataUrl.length < INLINE_DATA_URL_LIMIT) return image;
            const decoded = decodeStoredDataUrl(image.dataUrl);
            if (!decoded) return image;
            return {
              mime: decoded.mime,
              dataRef: {
                hash: putBytes(decoded.bytes, decoded.mime),
                mime: decoded.mime,
                byteSize: decoded.bytes.byteLength,
              },
            };
          })
        : undefined;
      const clientVisual = entry.visual
        ? externalizeClientVisual(entry.visual)
        : undefined;

      events.push({
        type: 'tool_result',
        toolCallId: entry.call.id,
        serverName: entry.serverName,
        toolName: entry.toolName,
        ok: entry.ok,
        summary: entry.text,
        ...(entry.diff ? { diff: entry.diff } : {}),
        ...(entry.diffstat ? { diffstat: entry.diffstat } : {}),
        ...(clientImages?.length ? { images: clientImages } : {}),
        ...(clientVisual ? { visual: clientVisual } : {}),
        ...(entry.panelUrl ? { panelUrl: entry.panelUrl } : {}),
      });
    }
    followUp.push({
      __kind: 'tool_output',
      id: entry.call.id,
      wireName: entry.call.wireName,
      text: entry.text,
      ok: entry.ok,
      ...(entry.errorCode ? { errorCode: entry.errorCode } : {}),
      ...(entry.images?.length ? { images: entry.images } : {}),
    });
  }

  try {
    const { emitPointAsync } = await import('../addons/points.js');
    emitPointAsync('round.end', {
      sessionId,
      calls: settled.length,
      ok: settled.filter((s) => s?.ok).length,
    });
  } catch {  }

  return { followUp, events };
  } finally {
    unsubReadOnly?.();
    unsubDisabledTools?.();
    unsubProbation?.();
    unsubEnforcement?.();
    signal?.removeEventListener('abort', onParentAbort);
  }
}
