import {
  contextPlan,
  type PlanCompaction,
  type PlanTurn,
} from '../shared/contextPlan.js';
import {
  buildCompactionSystemInjection,
  getActiveCheckpointNumber,
} from '../shared/compactionChain.js';
import { buildHarnessInjections } from './agents/systemPrompt.js';
import { toGeminiDeclaration } from './adapters/geminiSchema.js';
import type {
  ChatSettingsDTO,
  ContextBucketsSnapshot,
  ProviderKind,
} from './contracts.js';
import type { StoredConversation } from './conversationStore.js';
import { createContextMeter } from './mcp/contextMeter.js';
import { prepareTools } from './mcp/loop.js';
import { resolveModelCapability, type ResolvedModelCapability } from './modelCapability.js';
import { lookupModelMetadata } from './modelMetadata.js';
import { findBuiltIn } from './providers.js';
import { modelReasons, thinkingActive } from './reasoning.js';
import { providerStore } from './store.js';

export interface ServerLiveContext {
  promptTokens: number;
  completionTokens: number;
  addedTokens: number;
  liveContextTokens: number;
  contextLimit: number | null;
  ratio: number | null;
  buckets: ContextBucketsSnapshot;
  at: number;
}

export async function resolveServerProviderKind(providerId: string): Promise<ProviderKind> {
  if (!providerId) return 'openai';
  const builtIn = findBuiltIn(providerId);
  if (builtIn) return builtIn.kind;
  const custom = await providerStore.get(providerId);
  return custom?.kind ?? 'openai';
}

export async function resolveServerCapability(
  providerId: string,
  modelId: string,
): Promise<ResolvedModelCapability> {
  const builtIn = findBuiltIn(providerId);
  if (builtIn) {
    const [configs, hints] = await Promise.all([
      providerStore.getBuiltInModelConfigs(providerId),
      providerStore.getBuiltInModelHints(providerId),
    ]);
    return resolveModelCapability(
      modelId,
      configs[modelId],
      hints[modelId],
      lookupModelMetadata(modelId),
    );
  }
  const custom = await providerStore.get(providerId);
  return resolveModelCapability(
    modelId,
    custom?.modelConfigs?.[modelId],
    custom?.modelHints?.[modelId],
    lookupModelMetadata(modelId),
  );
}

function normalizeSettings(
  raw: Record<string, unknown> | undefined,
  trust?: { level: 1 | 2 | 3 | 4 | 5; outputFrozen: boolean; evadeAt?: number },
): ChatSettingsDTO {
  const source = raw ?? {};
  const enforcementRaw = source.enforcement as ChatSettingsDTO['enforcement'] | undefined;
  const legacyLockdown = (source.lockdown as { active?: boolean } | undefined)?.active === true;
  const enforcementLevel: 0 | 1 | 2 | 3 | 4 | 5 =
    enforcementRaw && typeof enforcementRaw.level === 'number'
      ? (Math.max(0, Math.min(5, enforcementRaw.level)) as 0 | 1 | 2 | 3 | 4 | 5)
      : legacyLockdown
        ? 4
        : 0;
  const base: ChatSettingsDTO = {
    systemInstruction: typeof source.systemInstruction === 'string' ? source.systemInstruction : '',
    thinkingLevel: (source.thinkingLevel as ChatSettingsDTO['thinkingLevel']) ?? 'off',
    temperature: typeof source.temperature === 'number' ? source.temperature : 0.7,
    ...(typeof source.temperatureEnabled === 'boolean'
      ? { temperatureEnabled: source.temperatureEnabled }
      : {}),
    maxOutputTokens: typeof source.maxOutputTokens === 'number' ? source.maxOutputTokens : null,
    ...(typeof source.maxOutputTokensEnabled === 'boolean'
      ? { maxOutputTokensEnabled: source.maxOutputTokensEnabled }
      : {}),
    topP: typeof source.topP === 'number' ? source.topP : 1,
    ...(typeof source.topPEnabled === 'boolean' ? { topPEnabled: source.topPEnabled } : {}),
    structuredOutputs: source.structuredOutputs === true,
    useMcp: source.useMcp !== false,
    agentMode: source.agentMode !== false,
    agentWorkflow: typeof source.agentWorkflow === 'string' ? source.agentWorkflow : 'balanced',
    terminalMode: (source.terminalMode as ChatSettingsDTO['terminalMode']) ?? 'auto',
    confirmDeletes: source.confirmDeletes !== false,
    fetchWeb: source.fetchWeb === true,
    webAccess: source.webAccess !== false,
    maxContextTokens:
      typeof source.maxContextTokens === 'number' && source.maxContextTokens > 0
        ? source.maxContextTokens
        : null,
    autoCompact: source.autoCompact !== false,
    compactThresholdTokens:
      typeof source.compactThresholdTokens === 'number' && source.compactThresholdTokens > 0
        ? source.compactThresholdTokens
        : null,
    compactThresholdRatio:
      typeof source.compactThresholdRatio === 'number' ? source.compactThresholdRatio : 0.95,
    ...(enforcementRaw ? { enforcement: enforcementRaw } : {}),
    ...(source.lockdown ? { lockdown: source.lockdown as ChatSettingsDTO['lockdown'] } : {}),
    ...(source.probation ? { probation: source.probation as ChatSettingsDTO['probation'] } : {}),
    ...(typeof source.muteOutput === 'boolean' ? { muteOutput: source.muteOutput } : {}),
  };

  if (enforcementLevel < 1) return base;
  return {
    ...base,
    ...(enforcementLevel >= 3
      ? { useMcp: false, agentMode: false, fetchWeb: false, webAccess: false }
      : enforcementLevel === 2
        ? { agentMode: false, fetchWeb: false, webAccess: false }
        : {}),
    ...(enforcementLevel >= 4 ? { structuredOutputs: false, systemInstruction: '' } : {}),
    ...(enforcementLevel >= 5 || trust?.outputFrozen
      ? { trust: { ...(trust ?? { level: 5 }), outputFrozen: true } }
      : trust
        ? { trust }
        : {}),
  };
}

export async function computeServerLiveContext(
  conversation: StoredConversation,
  options?: {
    capability?: ResolvedModelCapability;
    providerKind?: ProviderKind;
    toolDefsCharsOverride?: number;
    systemInstructionOverride?: string;
    contextLimitOverride?: number | null;
  },
): Promise<ServerLiveContext> {
  const providerId = typeof conversation.providerId === 'string' ? conversation.providerId : '';
  const model = typeof conversation.model === 'string' ? conversation.model : '';
  const rawSettings =
    typeof conversation.settings === 'object' && conversation.settings !== null
      ? (conversation.settings as Record<string, unknown>)
      : undefined;
  const rawTrust =
    typeof conversation.trust === 'object' && conversation.trust !== null
      ? (conversation.trust as { level: 1 | 2 | 3 | 4 | 5; outputFrozen: boolean; evadeAt?: number })
      : undefined;
  const probEnabled = (rawSettings?.probation as { enabled?: boolean } | undefined)?.enabled === true;
  const trust =
    probEnabled && rawTrust && typeof rawTrust.level === 'number' && rawTrust.level >= 1 && rawTrust.level <= 5
      ? rawTrust
      : undefined;
  const settings = normalizeSettings(rawSettings, trust);

  const [capability, providerKind] = await Promise.all([
    options?.capability
      ? Promise.resolve(options.capability)
      : model
        ? resolveServerCapability(providerId, model)
        : Promise.resolve(undefined),
    options?.providerKind ? Promise.resolve(options.providerKind) : resolveServerProviderKind(providerId),
  ]);

  const compaction =
    typeof conversation.compaction === 'object' && conversation.compaction !== null
      ? (conversation.compaction as PlanCompaction)
      : undefined;
  const activeCheckpointNumber = getActiveCheckpointNumber(compaction);

  let systemInstruction = options?.systemInstructionOverride ?? '';
  if (options?.systemInstructionOverride === undefined) {
    const injections = await buildHarnessInjections(
      settings,
      conversation.id,
      undefined,
      model || undefined,
      trust,
      undefined,
      capability,
      { peekReminders: true, activeCheckpointNumber, providerId: providerId || undefined },
    );
    const stable = settings.systemInstruction?.trim() ?? '';
    const volatile = injections
      .map((entry) => entry.content)
      .filter(Boolean)
      .join('\n\n');
    systemInstruction = [stable, volatile].filter(Boolean).join('\n\n');
  }

  let toolDefsChars = options?.toolDefsCharsOverride ?? 0;
  let toolCount = 0;
  if (options?.toolDefsCharsOverride === undefined) {
    const prepared = await prepareTools(settings, (tools) => {
      if (providerKind === 'anthropic') {
        return tools.map((tool) => ({
          name: tool.wireName,
          description: tool.description ?? '',
          input_schema: tool.inputSchema ?? { type: 'object', properties: {} },
        }));
      }
      if (providerKind === 'gemini') {
        return { functionDeclarations: tools.map(toGeminiDeclaration) };
      }
      return tools.map((tool) => ({
        type: 'function',
        function: {
          name: tool.wireName,
          description: tool.description ?? '',
          parameters: tool.inputSchema ?? { type: 'object', properties: {} },
        },
      }));
    }, { sessionId: conversation.id });
    toolCount = prepared.count;
    toolDefsChars = prepared.count > 0 && prepared.defs ? JSON.stringify(prepared.defs).length : 0;
  }

  const turns = Array.isArray(conversation.turns) ? (conversation.turns as PlanTurn[]) : [];
  const plan = contextPlan({ turns, compaction });

  const canReason =
    capability && capability.source === 'user'
      ? capability.reasoning
      : Boolean(capability?.reasoning) || (model ? modelReasons(model, providerId) : false);
  const thinkingOn =
    thinkingActive(settings.thinkingLevel, model, providerId) ||
    (settings.thinkingLevel !== 'off' && canReason);
  const replayReasoning =
    providerKind === 'anthropic' || providerKind === 'gemini'
      ? false
      : thinkingOn || ((toolCount > 0 || options?.toolDefsCharsOverride !== undefined) && canReason);

  const rawLimit =
    options?.contextLimitOverride !== undefined
      ? options.contextLimitOverride
      : (capability?.context ?? null);
  const manual =
    typeof settings.maxContextTokens === 'number' && settings.maxContextTokens > 0
      ? settings.maxContextTokens
      : null;
  const effectiveLimit =
    manual !== null && (rawLimit === null || manual < rawLimit) ? manual : rawLimit;

  const compactionInjection = buildCompactionSystemInjection(compaction);
  const meter = createContextMeter({
    systemInstruction,
    systemSegments: compactionInjection ? [compactionInjection.content] : [],
    toolDefsChars,
    messages: plan.messages,
    replayReasoning,
    contextLimit: effectiveLimit,
  });
  if (providerKind === 'anthropic') {
    const toolMsgCount = plan.messages.filter((m) => m.role === 'tool').length;
    if (toolMsgCount > 0) meter.repriceToolMessages(toolMsgCount);
  }

  const buckets = meter.snapshotBuckets();
  const liveContextTokens = buckets.totalTokens;
  const ratio =
    effectiveLimit && effectiveLimit > 0 ? Math.min(1, liveContextTokens / effectiveLimit) : null;

  return {
    promptTokens: 0,
    completionTokens: 0,
    addedTokens: 0,
    liveContextTokens,
    contextLimit: effectiveLimit,
    ratio,
    buckets,
    at: Date.now(),
  };
}
