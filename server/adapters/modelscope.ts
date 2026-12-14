import {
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
import { createAdapterOutputGate, createLiveHarnessMonitor } from './muteOutput.js';
import {
  buildOpenAiWireMessagesWithClassifier,
  nextClassifierWireTierOnError,
  takeEphemeralClassifierInjection,
  type ClassifierWireTier,
} from '../classifier.js';
import { buildSystemInstruction, splitContentBlocks } from './openai.js';
import { isSessionReadOnly, onSessionReadOnlyChange } from '../agents/harness-state.js';
import { LIVE_READ_ONLY_ACTIVATED_NOTICE, LIVE_READ_ONLY_RELEASED_NOTICE } from '../agents/systemPrompt.js';

interface PendingModelScopeCall {
  id?: string;
  name: string;
  arguments: string;
}

interface ModelScopeDeltaShape {
  content?: string | Array<Record<string, unknown>> | null;
  reasoning?: unknown;
  reasoning_content?: unknown;
  thinking?: unknown;
  tool_calls?: Array<{
    index?: number;
    id?: string;
    function?: { name?: unknown; arguments?: unknown };
  }>;
}

interface ModelScopeUsageShape {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number };
  completion_tokens_details?: { reasoning_tokens?: number };
  prompt_cache_hit_tokens?: number;
  cache_read_input_tokens?: number;
}

interface ModelScopeChunkShape {
  choices?: Array<{
    delta?: ModelScopeDeltaShape;
    message?: ModelScopeDeltaShape;
    finish_reason?: string | null;
  }>;
  usage?: ModelScopeUsageShape;
  error?: { message?: unknown } | string;
}

const RETRYABLE_DOWNGRADE_LIMIT = 5;

export function isModelScopeBaseUrl(baseUrl: string | undefined): boolean {
  if (!baseUrl) return false;
  return /modelscope\.(ai|cn)/i.test(baseUrl);
}

/**
 * Normalizes ModelScope API-Inference URLs per official docs:
 *   https://api-inference.modelscope.ai/v1/chat/completions
 *   https://api-inference.modelscope.cn/v1/chat/completions
 * Accepts bare host (`https://api-inference.modelscope.ai`), `/v1`, or full `/v1/chat/completions`.
 */
export function normalizeModelScopeBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  if (!trimmed) return 'https://api-inference.modelscope.ai/v1';
  if (/\/chat\/completions$/i.test(trimmed)) {
    return trimmed.replace(/\/chat\/completions$/i, '');
  }
  if (/\/v1$/i.test(trimmed)) return trimmed;
  if (/api-inference\.modelscope\.(ai|cn)$/i.test(trimmed)) {
    return `${trimmed}/v1`;
  }
  return trimmed;
}

export function normalizeModelScopeChatUrl(baseUrl: string): string {
  return `${normalizeModelScopeBaseUrl(baseUrl)}/chat/completions`;
}

/**
 * Strips ModelScope API-Provider routing suffix (`org/model:DashScope` -> `org/model`)
 * for capability/reasoning heuristics while preserving the full model ID on the wire.
 */
export function stripModelScopeProviderSuffix(model: string): {
  baseModel: string;
  apiProvider: string | null;
} {
  const trimmed = model.trim();
  const colonIdx = trimmed.lastIndexOf(':');
  if (colonIdx > 0 && !trimmed.slice(colonIdx + 1).includes('/')) {
    const suffix = trimmed.slice(colonIdx + 1).trim();
    if (suffix) {
      return { baseModel: trimmed.slice(0, colonIdx), apiProvider: suffix };
    }
  }
  return { baseModel: trimmed, apiProvider: null };
}

function isDeepSeekModel(model: string): boolean {
  return /deepseek|dpsk/i.test(model);
}

function cloneJson<T>(value: T): T {
  try {
    return JSON.parse(JSON.stringify(value)) as T;
  } catch {
    return value;
  }
}

interface PatternToolRewriteSpec {
  primaryWireKey: string;
  pluralWireKey: string;
  primaryDescription: string;
  pluralDescription: string;
  aliasesToPrimary: readonly string[];
  aliasesToPlural: readonly string[];
}

/**
 * ModelScope API-Inference (and its vLLM/SGLang/DashScope backends) exhibits two
 * compounding bugs on tools whose parameter is literally named `"pattern"` with no
 * `required` array (`agent__grep`, `agent__glob`):
 *   1. `"pattern"` is a reserved JSON Schema validation keyword; gateway schema
 *      sanitizers and XGrammar compilers strip/degrade property keys named `"pattern"`.
 *   2. Without `required`, DeepSeek V3.2/V4/V4.1 constrained decoding selects only
 *      the surviving optional parameters (`subpath`, `subpaths`, `max_matches`,
 *      `context`, `whole_lines`) and repeatedly omits the search regex.
 *
 * We expose unambiguous required wire keys (`regex` for `agent__grep`, `glob_pattern`
 * for `agent__glob`) at index 0 of `properties`, then translate back to canonical
 * `pattern` / `patterns` before tool execution.
 */
const PATTERN_TOOL_REWRITES: Record<string, PatternToolRewriteSpec> = {
  agent__grep: {
    primaryWireKey: 'regex',
    pluralWireKey: 'regexes',
    primaryDescription:
      'Required regular expression to search for (e.g. "fn\\s+state_holder" or "foo|bar"). ' +
      'Must be non-empty on every grep call.',
    pluralDescription:
      'Optional additional regular expressions to search in the same pass (combined with `regex`).',
    aliasesToPrimary: ['regex', 'query', 'search', 'needle', 'text', 'expr', 'pattern'],
    aliasesToPlural: ['regexes', 'queries', 'patterns'],
  },
  agent__glob: {
    primaryWireKey: 'glob_pattern',
    pluralWireKey: 'glob_patterns',
    primaryDescription:
      'Required glob pattern to match file paths (e.g. "**/*.rs" or "src/**/*.ts"). ' +
      'Must be non-empty on every glob call.',
    pluralDescription:
      'Optional additional glob patterns to match in the same pass (combined with `glob_pattern`).',
    aliasesToPrimary: ['glob_pattern', 'glob', 'query', 'pattern'],
    aliasesToPlural: ['glob_patterns', 'globs', 'patterns'],
  },
};

export function rewriteSchemaForModelScope(
  wireName: string,
  rawSchema: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const schema: Record<string, unknown> = rawSchema ? cloneJson(rawSchema) : { type: 'object', properties: {} };
  const spec = PATTERN_TOOL_REWRITES[wireName];
  if (!spec) return schema;

  const props =
    schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)
      ? (schema.properties as Record<string, Record<string, unknown>>)
      : {};

  const primaryProp: Record<string, unknown> = {
    ...(props.pattern && typeof props.pattern === 'object' ? props.pattern : { type: 'string' }),
    type: 'string',
    description: spec.primaryDescription,
  };
  const pluralProp: Record<string, unknown> = {
    ...(props.patterns && typeof props.patterns === 'object'
      ? props.patterns
      : { type: 'array', items: { type: 'string' } }),
    type: 'array',
    items: { type: 'string' },
    description: spec.pluralDescription,
  };

  // Place required search parameter FIRST so DeepSeek/vLLM property-order bias (vllm#65173)
  // always emits it before optional locators/flags.
  const reordered: Record<string, unknown> = {
    [spec.primaryWireKey]: primaryProp,
    [spec.pluralWireKey]: pluralProp,
  };
  for (const [key, value] of Object.entries(props)) {
    if (key === 'pattern' || key === 'patterns') continue;
    reordered[key] = value;
  }

  const existingRequired = Array.isArray(schema.required)
    ? schema.required.filter((item): item is string => typeof item === 'string' && item !== 'pattern' && item !== 'patterns')
    : [];
  const required = [spec.primaryWireKey, ...existingRequired.filter((k) => k !== spec.primaryWireKey)];

  return {
    ...schema,
    type: 'object',
    properties: reordered,
    required,
  };
}

export function buildModelScopeTools(tools: CatalogueTool[]): Array<{
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}> {
  return tools.map((tool) => {
    const spec = PATTERN_TOOL_REWRITES[tool.wireName];
    let description = tool.description ?? '';
    if (spec && description) {
      description = description
        .replace(/`pattern`/g, `\`${spec.primaryWireKey}\``)
        .replace(/`patterns`/g, `\`${spec.pluralWireKey}\``);
    }
    return {
      type: 'function',
      function: {
        name: tool.wireName,
        description,
        parameters: rewriteSchemaForModelScope(
          tool.wireName,
          tool.inputSchema as Record<string, unknown> | undefined,
        ),
      },
    };
  });
}

/**
 * Strips DSML markup leaked into streamed tool-call arguments by vLLM/SGLang DeepSeek
 * parsers (e.g. `</｜DSML｜parameter` per vllm#53227).
 */
export function stripLeakedDsmlFromString(value: string): string {
  return value.replace(/<\/?[｜|]DSML[｜|][a-z_]*>?$/gi, '').trimEnd();
}

function sanitizeDsmlValues(value: unknown): unknown {
  if (typeof value === 'string') {
    return stripLeakedDsmlFromString(value);
  }
  if (Array.isArray(value)) {
    return value.map(sanitizeDsmlValues);
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = sanitizeDsmlValues(v);
    }
    return out;
  }
  return value;
}

/**
 * Normalizes incoming ModelScope tool-call arguments back to Moriko's canonical schema:
 *   1. Repairs trailing leaked DSML tags (`</｜DSML｜parameter>`) before JSON parsing.
 *   2. Unwraps DeepSeek V3.2/V4 spurious `{"arguments": ...}` / `{"input": ...}` wrappers (sglang#38924).
 *   3. Translates `agent__grep` (`regex`/`query`/`regexes`) and `agent__glob` (`glob_pattern`/`glob_patterns`)
 *      back to canonical `pattern` / `patterns`.
 */
export function normalizeModelScopeToolArgs(
  wireName: string,
  rawArgs: string,
  declaredPropertyNames?: ReadonlySet<string>,
): string {
  const trimmed = rawArgs.trim();
  if (!trimmed) return '{}';

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    // Strip leaked DSML markup trailing outside the JSON payload (e.g. `{"regex":"foo"}</｜DSML｜invoke>`).
    const repaired = trimmed.replace(/\}(?:\s*<\/?[｜|]DSML[｜|][\s\S]*)$/i, '}').trim();
    try {
      parsed = JSON.parse(repaired);
    } catch {
      return rawArgs;
    }
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return rawArgs;
  }

  let obj = sanitizeDsmlValues(parsed) as Record<string, unknown>;

  // Unwrap spurious single-key wrapper emitted by DeepSeek V3.2/V4 DSML parsers (sglang#38924).
  const topKeys = Object.keys(obj);
  if (topKeys.length === 1) {
    const onlyKey = topKeys[0]!;
    const isWrapperKey = onlyKey === 'arguments' || onlyKey === 'input' || onlyKey === 'parameters';
    const isDeclaredProp = declaredPropertyNames?.has(onlyKey) === true;
    if (isWrapperKey && !isDeclaredProp) {
      const inner = obj[onlyKey];
      if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
        obj = inner as Record<string, unknown>;
      } else if (typeof inner === 'string') {
        try {
          const parsedInner = JSON.parse(inner);
          if (parsedInner && typeof parsedInner === 'object' && !Array.isArray(parsedInner)) {
            obj = parsedInner as Record<string, unknown>;
          } else if (PATTERN_TOOL_REWRITES[wireName]) {
            obj = { pattern: inner };
          }
        } catch {
          if (PATTERN_TOOL_REWRITES[wireName] && inner.trim()) {
            obj = { pattern: inner.trim() };
          }
        }
      }
    }
  }

  const spec = PATTERN_TOOL_REWRITES[wireName];
  if (spec) {
    let single: string | null = null;
    for (const key of spec.aliasesToPrimary) {
      const candidate = obj[key];
      if (typeof candidate === 'string' && candidate.trim()) {
        single = candidate.trim();
        break;
      }
    }

    const collectedPlural: string[] = [];
    for (const key of spec.aliasesToPlural) {
      const candidate = obj[key];
      if (Array.isArray(candidate)) {
        for (const item of candidate) {
          if (typeof item === 'string' && item.trim()) {
            collectedPlural.push(item.trim());
          }
        }
      } else if (typeof candidate === 'string' && candidate.trim()) {
        collectedPlural.push(candidate.trim());
      }
    }

    // Remove wire aliases so downstream schema validation & UI see only canonical keys.
    for (const key of spec.aliasesToPrimary) delete obj[key];
    for (const key of spec.aliasesToPlural) delete obj[key];

    if (collectedPlural.length > 0) {
      const merged: string[] = [];
      if (single) merged.push(single);
      for (const entry of collectedPlural) {
        if (!merged.includes(entry)) merged.push(entry);
      }
      if (merged.length === 1) {
        obj.pattern = merged[0];
      } else {
        obj.patterns = merged;
      }
    } else if (single) {
      obj.pattern = single;
    }
  }

  return orderToolJsonString(JSON.stringify(obj));
}

/**
 * Translates canonical `pattern` / `patterns` back to the ModelScope wire keys
 * (`regex` / `regexes` for `agent__grep`, `glob_pattern` / `glob_patterns` for `agent__glob`)
 * when replaying conversation history so in-context tool examples match the declared schema.
 */
export function encodeToolArgsForModelScopeHistory(wireName: string, rawArgs: string): string {
  const spec = PATTERN_TOOL_REWRITES[wireName];
  if (!spec) return orderToolJsonString(rawArgs || '{}');
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawArgs || '{}');
  } catch {
    return orderToolJsonString(rawArgs || '{}');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return orderToolJsonString(rawArgs || '{}');
  }
  const src = parsed as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if (typeof src.pattern === 'string' && src.pattern.trim()) {
    out[spec.primaryWireKey] = src.pattern;
  } else if (Array.isArray(src.patterns) && src.patterns.length > 0) {
    const valid = src.patterns.filter((p): p is string => typeof p === 'string' && p.trim().length > 0);
    if (valid.length > 0) {
      out[spec.primaryWireKey] = valid[0];
      if (valid.length > 1) out[spec.pluralWireKey] = valid.slice(1);
    }
  }
  for (const [k, v] of Object.entries(src)) {
    if (k === 'pattern' || k === 'patterns') continue;
    out[k] = v;
  }
  return JSON.stringify(out);
}

/**
 * Recovers closed DSML (`<｜DSML｜invoke name="...">...</｜DSML｜invoke>`) or DeepSeek V3.1
 * (`<｜tool▁call▁begin｜>name<｜tool▁sep｜>{...}<｜tool▁call▁end｜>`) tool calls that leaked into
 * assistant text when vLLM/SGLang's tool-call parser missed a corrupted wrapper (vllm#51914).
 * Only commits closed calls matching an actually declared tool name.
 */
export function extractLeakedDsmlToolCalls(
  text: string,
  allowedToolNames: ReadonlySet<string>,
): Array<{ name: string; arguments: string }> {
  if (!text || allowedToolNames.size === 0) return [];
  const recovered: Array<{ name: string; arguments: string }> = [];

  // 1. DeepSeek V3.2 / V4 / V4.1 DSML XML blocks
  const dsmlInvokeRe =
    /<[｜|]DSML[｜|]\s*invoke\s+name="([^"]+)"[^>]*>([\s\S]*?)<\/[｜|]DSML[｜|]\s*invoke>/gi;
  let match: RegExpExecArray | null;
  while ((match = dsmlInvokeRe.exec(text)) !== null) {
    const name = (match[1] ?? '').trim();
    const body = match[2] ?? '';
    if (!allowedToolNames.has(name)) continue;

    const paramRe =
      /<[｜|]DSML[｜|]\s*parameter\s+name="([^"]+)"(?:\s+string="(true|false)")?[^>]*>([\s\S]*?)<\/[｜|]DSML[｜|]\s*parameter>/gi;
    const args: Record<string, unknown> = {};
    let sawParam = false;
    let pm: RegExpExecArray | null;
    while ((pm = paramRe.exec(body)) !== null) {
      sawParam = true;
      const pName = (pm[1] ?? '').trim();
      const isString = pm[2] !== 'false';
      const rawVal = pm[3] ?? '';
      if (!isString) {
        try {
          args[pName] = JSON.parse(rawVal.trim());
        } catch {
          args[pName] = rawVal.trim();
        }
      } else {
        args[pName] = rawVal;
      }
    }

    if (sawParam) {
      recovered.push({ name, arguments: JSON.stringify(args) });
    } else {
      const trimmedBody = body.trim();
      if (trimmedBody.startsWith('{') && trimmedBody.endsWith('}')) {
        try {
          JSON.parse(trimmedBody);
          recovered.push({ name, arguments: trimmedBody });
        } catch {
          // Ignore truncated/invalid raw JSON inside invoke body
        }
      }
    }
  }

  if (recovered.length > 0) return recovered;

  // 2. DeepSeek V3.1 JSON marker blocks
  const v31Re =
    /<[｜|]tool[▁_]call[▁_]begin[｜|]>\s*([^\s<]+)\s*<[｜|]tool[▁_]sep[｜|]>([\s\S]*?)<[｜|]tool[▁_]call[▁_]end[｜|]>/gi;
  while ((match = v31Re.exec(text)) !== null) {
    const name = (match[1] ?? '').trim();
    const rawJson = (match[2] ?? '').trim();
    if (!allowedToolNames.has(name)) continue;
    try {
      const parsed = JSON.parse(rawJson);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        recovered.push({ name, arguments: JSON.stringify(parsed) });
      }
    } catch {
      // Ignore malformed JSON
    }
  }

  return recovered;
}

/**
 * Resolves tool_call index tolerantly when ModelScope/vLLM omits `fragment.index`.
 */
export function resolveModelScopeToolIndex(
  fragment: { index?: number; id?: string; function?: { name?: unknown } },
  callsByIndex: Map<number, PendingModelScopeCall>,
  idToIndex: Map<string, number>,
  lastIndex: number,
): number {
  if (typeof fragment.index === 'number' && Number.isInteger(fragment.index) && fragment.index >= 0) {
    if (fragment.id) idToIndex.set(fragment.id, fragment.index);
    return fragment.index;
  }
  if (fragment.id) {
    const existing = idToIndex.get(fragment.id);
    if (existing !== undefined) return existing;
    const nextIdx = callsByIndex.size;
    idToIndex.set(fragment.id, nextIdx);
    return nextIdx;
  }
  const hasName = Boolean(coerceText(fragment.function?.name));
  if (hasName && lastIndex >= 0) {
    const prev = callsByIndex.get(lastIndex);
    if (prev && prev.name && prev.arguments.trim()) {
      return callsByIndex.size;
    }
  }
  return lastIndex >= 0 ? lastIndex : 0;
}

export interface ModelScopeReasoningFlags {
  useEnableThinking: boolean;
  useDeepSeekThinkingObj: boolean;
  useReasoningEffort: boolean;
  useChatTemplateKwargs: boolean;
}

/**
 * Applies ModelScope API-Inference thinking controls:
 * - Standard ModelScope API-Inference (vLLM/SGLang/DashScope) uses top-level `enable_thinking`.
 * - External `:DeepSeek` API-Provider routing uses `thinking: { type: 'enabled' | 'disabled' }`
 *   and `reasoning_effort` (`low` / `high` / `max`).
 */
export function applyModelScopeThinking(
  body: Record<string, unknown>,
  options: {
    thinkingLevel: StreamParams['settings']['thinkingLevel'];
    model: string;
    canReason: boolean;
    flags: ModelScopeReasoningFlags;
  },
): void {
  const { thinkingLevel, model, canReason, flags } = options;
  if (!canReason) return;

  const { baseModel, apiProvider } = stripModelScopeProviderSuffix(model);
  const routedToDeepSeekOfficial = apiProvider !== null && /^deepseek$/i.test(apiProvider);
  const deepseekModel = isDeepSeekModel(baseModel);
  const turnOff = thinkingLevel === 'off';

  if (turnOff) {
    if (routedToDeepSeekOfficial && flags.useDeepSeekThinkingObj) {
      body.thinking = { type: 'disabled' };
    } else if (flags.useEnableThinking) {
      body.enable_thinking = false;
    } else if (deepseekModel && flags.useDeepSeekThinkingObj) {
      body.thinking = { type: 'disabled' };
    } else if (flags.useChatTemplateKwargs) {
      body.chat_template_kwargs = { enable_thinking: false };
    }
    return;
  }

  if (routedToDeepSeekOfficial) {
    if (flags.useDeepSeekThinkingObj) {
      body.thinking = { type: 'enabled' };
    }
    if (flags.useReasoningEffort && thinkingLevel) {
      const mapped =
        thinkingLevel === 'minimal' || thinkingLevel === 'low'
          ? 'low'
          : thinkingLevel === 'xhigh' || thinkingLevel === 'max'
            ? 'max'
            : 'high';
      body.reasoning_effort = mapped;
    }
    return;
  }

  if (flags.useEnableThinking) {
    body.enable_thinking = true;
  } else if (deepseekModel && flags.useDeepSeekThinkingObj) {
    body.thinking = { type: 'enabled' };
  }
}

export interface ModelScopeCompatState {
  includeStreamOptions: boolean;
  allowForcedToolChoice: boolean;
  allowReasoningContentHistory: boolean;
  allowResponseFormat: boolean;
  reasoningFlags: ModelScopeReasoningFlags;
}

export function downgradeModelScopeCompatOnError(
  state: ModelScopeCompatState,
  body: Record<string, unknown>,
  status: number,
  detail: string,
): boolean {
  if (status !== 400 && status !== 422) return false;
  let changed = false;

  if (
    state.allowForcedToolChoice &&
    body.tool_choice !== undefined &&
    body.tool_choice !== 'auto' &&
    /tool_choice|thinking mode does not support|required.*thinking|function.*choice/i.test(detail)
  ) {
    state.allowForcedToolChoice = false;
    body.tool_choice = 'auto';
    changed = true;
  }

  if (state.includeStreamOptions && /stream_options|include_usage/i.test(detail)) {
    state.includeStreamOptions = false;
    delete body.stream_options;
    changed = true;
  }

  if (state.reasoningFlags.useEnableThinking && /enable_thinking/i.test(detail)) {
    state.reasoningFlags.useEnableThinking = false;
    delete body.enable_thinking;
    changed = true;
  }

  if (state.reasoningFlags.useDeepSeekThinkingObj && /"thinking"|'thinking'|\bthinking\b.*(?:not supported|unknown|extra|invalid|unrecognized)/i.test(detail)) {
    state.reasoningFlags.useDeepSeekThinkingObj = false;
    delete body.thinking;
    changed = true;
  }

  if (state.reasoningFlags.useReasoningEffort && /reasoning_effort/i.test(detail)) {
    state.reasoningFlags.useReasoningEffort = false;
    delete body.reasoning_effort;
    changed = true;
  }

  if (state.reasoningFlags.useChatTemplateKwargs && /chat_template_kwargs/i.test(detail)) {
    state.reasoningFlags.useChatTemplateKwargs = false;
    delete body.chat_template_kwargs;
    changed = true;
  }

  if (state.allowResponseFormat && /response_format|json_object/i.test(detail)) {
    state.allowResponseFormat = false;
    delete body.response_format;
    changed = true;
  }

  if (
    state.allowReasoningContentHistory &&
    /reasoning_content/i.test(detail) &&
    !/must be passed back|required|missing/i.test(detail)
  ) {
    state.allowReasoningContentHistory = false;
    if (Array.isArray(body.messages)) {
      body.messages = (body.messages as Array<Record<string, unknown>>).map((msg) => {
        if (!('reasoning_content' in msg)) return msg;
        const copy = { ...msg };
        delete copy.reasoning_content;
        return copy;
      });
    }
    changed = true;
  }

  return changed;
}

function stripReasoningContentFromMessages(
  messages: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  return messages.map((msg) => {
    if (!('reasoning_content' in msg)) return msg;
    const copy = { ...msg };
    delete copy.reasoning_content;
    return copy;
  });
}

function extractUsage(usage: ModelScopeUsageShape | undefined): RoundUsageInput | undefined {
  if (!usage) return undefined;
  const total = usage.total_tokens;
  const prompt =
    usage.prompt_tokens ??
    (typeof total === 'number' && typeof usage.completion_tokens === 'number'
      ? Math.max(0, total - usage.completion_tokens)
      : undefined);
  const completion =
    usage.completion_tokens ??
    (typeof total === 'number' && typeof prompt === 'number'
      ? Math.max(0, total - prompt)
      : undefined);
  return {
    promptTokens: prompt ?? (typeof total === 'number' ? total : undefined),
    completionTokens: completion ?? 0,
    totalTokens: total,
    reasoningTokens: usage.completion_tokens_details?.reasoning_tokens,
    cacheReadTokens:
      usage.prompt_tokens_details?.cached_tokens ??
      usage.prompt_cache_hit_tokens ??
      usage.cache_read_input_tokens,
  };
}

export async function streamModelScope(
  params: StreamParams,
  onEvent: StreamHandler,
): Promise<void> {
  const { baseUrl, apiKey, model, messages, settings, signal } = params;
  const { baseModel } = stripModelScopeProviderSuffix(model);

  const systemInstruction = buildSystemInstruction(params);
  let lastPreparedReadOnly = isSessionReadOnly(params.sessionId);
  let prepared: PreparedTools = await prepareTools(settings, buildModelScopeTools, {
    sessionId: params.sessionId,
    readOnly: lastPreparedReadOnly,
  });

  const imageCapable = await imageCapableFor(baseModel, params.providerId, params.capability);
  const videoCapable = params.capability?.videoIn === true;
  const canReason =
    params.capability && params.capability.source === 'user'
      ? params.capability.reasoning
      : Boolean(params.capability?.reasoning) ||
        modelReasons(baseModel, params.providerId) ||
        isDeepSeekModel(baseModel);

  const thinkingOn =
    thinkingActive(params.settings.thinkingLevel, baseModel, params.providerId) ||
    (Boolean(settings.thinkingLevel && settings.thinkingLevel !== 'off') && canReason);

  const replayReasoning = thinkingOn || (prepared.count > 0 && canReason);

  const requiresReasoningContent =
    replaysReasoningContent(baseModel, params.providerId, baseUrl) ||
    (canReason && isDeepSeekModel(baseModel));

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
    baseModel,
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
            arguments: encodeToolArgsForModelScopeHistory(
              call.function.name,
              call.function.arguments || '{}',
            ),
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
      content: [...parts, ...notes.map((text) => ({ type: 'text', text }))],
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

  const compat: ModelScopeCompatState = {
    includeStreamOptions: true,
    allowForcedToolChoice: true,
    allowReasoningContentHistory: true,
    allowResponseFormat: true,
    reasoningFlags: {
      useEnableThinking: true,
      useDeepSeekThinkingObj: true,
      useReasoningEffort: true,
      useChatTemplateKwargs: true,
    },
  };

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
      Boolean(
        params.sessionId &&
          settings.agentMode === true &&
          !liveHarness.isFrozen() &&
          liveHarness.enforcementLevel() < 2,
      ),
    sessionId: params.sessionId,
    isMuted: () => outputGate.isMuted() && !liveHarness.isFrozen(),
  });

  const endpointUrl = normalizeModelScopeChatUrl(baseUrl);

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
        prepared = await prepareTools(settings, buildModelScopeTools, {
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
          buildModelScopeTools,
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
        const wireMessagesBase = buildOpenAiWireMessagesWithClassifier(
          convo,
          ephemeralClassifier,
          classifierWireTier,
        );
        const wireMessages = compat.allowReasoningContentHistory
          ? wireMessagesBase
          : stripReasoningContentFromMessages(wireMessagesBase);

        const desiredToolChoice =
          frozenNow && !choiceMade
            ? { type: 'function', function: { name: 'agent__harness_choice' } }
            : outputGate.shouldForceTool() && compat.allowForcedToolChoice
              ? 'required'
              : 'auto';

        const body: Record<string, unknown> = {
          model,
          stream: true,
          ...(compat.includeStreamOptions ? { stream_options: { include_usage: true } } : {}),
          messages: wireMessages,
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
                tool_choice: desiredToolChoice,
              }
            : {}),
        };

        if (/glm/i.test(baseModel) && typeof body.temperature === 'number' && body.temperature > 1) {
          body.temperature = 1;
        }
        if (compat.allowResponseFormat && settings.structuredOutputs && !useTools) {
          body.response_format = { type: 'json_object' };
        }

        applyModelScopeThinking(body, {
          thinkingLevel: settings.thinkingLevel,
          model,
          canReason,
          flags: compat.reasoningFlags,
        });

        const reqHeaders: Record<string, string> = {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream, application/json',
          ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
        };

        let response = await fetch(endpointUrl, {
          method: 'POST',
          signal: streamIdle.signal,
          headers: reqHeaders,
          body: JSON.stringify(body),
        });

        for (let attempt = 0; !response.ok && attempt < RETRYABLE_DOWNGRADE_LIMIT; attempt += 1) {
          if (response.status !== 400 && response.status !== 422) break;
          const detail = await response.text().catch(() => '');
          let retried = false;

          if (ephemeralClassifier) {
            const nextTier: ClassifierWireTier | null = nextClassifierWireTierOnError(
              classifierWireTier,
              response.status,
              detail,
            );
            if (nextTier) {
              classifierWireTier = nextTier;
              const rebuilt = buildOpenAiWireMessagesWithClassifier(
                convo,
                ephemeralClassifier,
                classifierWireTier,
              );
              body.messages = compat.allowReasoningContentHistory
                ? rebuilt
                : stripReasoningContentFromMessages(rebuilt);
              retried = true;
            }
          }

          if (!retried && downgradeModelScopeCompatOnError(compat, body, response.status, detail)) {
            retried = true;
          }

          if (!retried) {
            await assertOk(new Response(detail, { status: response.status }), 'ModelScope');
            break;
          }

          response = await fetch(endpointUrl, {
            method: 'POST',
            signal: streamIdle.signal,
            headers: reqHeaders,
            body: JSON.stringify(body),
          });
        }

        await assertOk(response, 'ModelScope');
        if (!response.body) throw new Error('ModelScope returned an empty stream.');

        const contentScrub = createThinkingScrubState();
        const nativeScrub = createThinkingScrubState('native');
        const argsScrub = new Map<number, ThinkingScrubState>();
        let sawUsage: RoundUsageInput | undefined;
        let finishReason: string | undefined;
        const callsByIndex = new Map<number, PendingModelScopeCall>();
        const idToIndex = new Map<string, number>();
        let lastToolIndex = -1;
        const buildTracker = new ToolBuildTracker();

        const ingestDelta = (delta: ModelScopeDeltaShape | undefined) => {
          if (!delta) return;
          const blocks = splitContentBlocks(delta.content);
          const reasoning =
            coerceText(delta.reasoning_content) ??
            coerceText(delta.reasoning) ??
            coerceText(delta.thinking) ??
            blocks.reasoning;
          if (reasoning) {
            meter.addReasoningChars(reasoning.length);
            meter.maybeEmit(onEvent);
            const routed = scrubThinkingFragment(reasoning, nativeScrub);
            if (routed.reasoning) {
              turnReasoning += routed.reasoning;
              reasoningBlocks.push(routed.reasoning);
            }
          }

          const contentDelta = blocks.text ?? coerceText(delta.content);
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

          if (delta.tool_calls?.length) reasoningBlocks.end();
          for (const fragment of delta.tool_calls ?? []) {
            const index = resolveModelScopeToolIndex(fragment, callsByIndex, idToIndex, lastToolIndex);
            lastToolIndex = index;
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
        };

        const contentType = response.headers.get('content-type') ?? '';
        if (contentType.includes('application/json') && !contentType.includes('text/event-stream')) {
          const jsonPayload = (await response.json()) as ModelScopeChunkShape;
          if (jsonPayload.error) {
            const errMsg =
              typeof jsonPayload.error === 'string'
                ? jsonPayload.error
                : coerceText(jsonPayload.error.message)?.trim() || 'ModelScope error.';
            reasoningBlocks.end();
            flushUsage();
            onEvent({ type: 'error', message: errMsg });
            return;
          }
          const choice = jsonPayload.choices?.[0];
          ingestDelta(choice?.message ?? choice?.delta);
          if (choice?.finish_reason) finishReason = choice.finish_reason;
          sawUsage = extractUsage(jsonPayload.usage) ?? sawUsage;
        } else {
          for await (const payload of iterateSse(response.body, () => streamIdle.reset())) {
            if (payload === '[DONE]') break;

            let chunk: ModelScopeChunkShape;
            try {
              chunk = JSON.parse(payload) as ModelScopeChunkShape;
            } catch {
              continue;
            }

            if (chunk.error) {
              const errMsg =
                typeof chunk.error === 'string'
                  ? chunk.error
                  : coerceText(chunk.error.message)?.trim() || 'ModelScope stream error.';
              reasoningBlocks.end();
              flushUsage();
              onEvent({ type: 'error', message: errMsg });
              return;
            }

            const choice = chunk.choices?.[0];
            ingestDelta(choice?.delta ?? choice?.message);
            if (choice?.finish_reason) finishReason = choice.finish_reason;
            if (reasoningBlocks.violation || readOnlyInterrupted || liveHarness.isInterrupted()) break;

            const usage = extractUsage(chunk.usage);
            if (usage) sawUsage = usage;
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
            content: outputGate.blockedAssistantText(
              text,
              '[Interrupted: live harness intervention applied mid-stream]',
            ),
            ...(assistantReasoning !== undefined ? { reasoning_content: assistantReasoning } : {}),
          });
          meter.flush(onEvent);
          continue;
        }
        if (readOnlyInterrupted && !signal?.aborted) {
          readOnlyInterrupted = false;
          const nowReadOnly = isSessionReadOnly(params.sessionId);
          prepared = await prepareTools(settings, buildModelScopeTools, {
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

        let pendingCalls = [...callsByIndex.values()].filter((call) => call.name);

        // Recover closed DSML/DeepSeek tool calls that leaked into assistant text (vllm#51914).
        if (pendingCalls.length === 0 && useTools && text) {
          const allowedNames = new Set(prepared.byName.keys());
          const recovered = extractLeakedDsmlToolCalls(text, allowedNames);
          if (recovered.length > 0) {
            pendingCalls = recovered.map((entry, idx) => ({
              id: `call_dsml_${iteration}_${idx}`,
              name: entry.name,
              arguments: entry.arguments,
            }));
          }
        }

        const wantsTools = finishReason === 'tool_calls' || pendingCalls.length > 0;

        if (!wantsTools || !useTools) {
          const gateBlock =
            !wantsTools && useTools && !signal?.aborted
              ? completionGate.evaluateStop(finishReason)
              : null;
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
            for (const entry of steered) {
              onEvent({ type: 'steer', id: entry.id, text: steerTextOf(entry), parts: entry.parts });
            }
            const steerParts = steersToUserParts(steered);
            resolveSteerPartRefs(steerParts);
            if (steerParts.length > 0) {
              meter.addInputChars(JSON.stringify(steerParts).length);
              convo.push({ role: 'user', content: steerParts });
            }
            const injections = drainInjections(params.sessionId ?? undefined);
            if (injections.length > 0) {
              const injectParts: Array<{ type: 'text'; text: string }> = injections.map((entry) => {
                onEvent({
                  type: 'steer',
                  id: `addon-inject-${entry.id}`,
                  text: `[${entry.addonId}] ${injectionText(entry)}`,
                });
                return {
                  type: 'text',
                  text: `System notice from the ${entry.addonId} addon:\n${injectionText(entry)}`,
                };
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
          const toolEntry = prepared.byName.get(call.name);
          const schemaProps =
            toolEntry?.inputSchema &&
            typeof toolEntry.inputSchema === 'object' &&
            toolEntry.inputSchema.properties &&
            typeof toolEntry.inputSchema.properties === 'object'
              ? new Set(Object.keys(toolEntry.inputSchema.properties as Record<string, unknown>))
              : undefined;
          const normalizedArgs = normalizeModelScopeToolArgs(
            call.name,
            call.arguments.trim() || '{}',
            schemaProps,
          );
          return {
            id: call.id,
            name: call.name,
            rawArgs: normalizedArgs,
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
        for (const entry of steered) {
          onEvent({ type: 'steer', id: entry.id, text: steerTextOf(entry), parts: entry.parts });
        }
        const steerParts = steersToUserParts(steered);
        resolveSteerPartRefs(steerParts);
        if (steerParts.length > 0) {
          meter.addInputChars(JSON.stringify(steerParts).length);
          convo.push({ role: 'user', content: steerParts });
        }

        const injections = drainInjections(params.sessionId ?? undefined);
        if (injections.length > 0) {
          const injectParts: Array<{ type: 'text'; text: string }> = injections.map((entry) => {
            onEvent({
              type: 'steer',
              id: `addon-inject-${entry.id}`,
              text: `[${entry.addonId}] ${injectionText(entry)}`,
            });
            return {
              type: 'text',
              text: `System notice from the ${entry.addonId} addon:\n${injectionText(entry)}`,
            };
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
          const sanitized = sanitizeToolArgsForModelHistory(
            call.rawArgs,
            outcome?.ok,
            outcome?.errorCode,
          );
          return {
            id: call.id,
            type: 'function' as const,
            function: {
              name: call.name,
              arguments:
                outcome?.ok === false
                  ? sanitized
                  : encodeToolArgsForModelScopeHistory(call.name, sanitized),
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
          const toolText =
            gated.omitted > 0 ? `${text0}\n\n${IMAGE_OMITTED_NOTE.repeat(gated.omitted)}` : text0;
          convo.push(
            images?.length
              ? {
                  role: 'tool',
                  tool_call_id: output.id as string,
                  content: [
                    { type: 'text', text: toolText },
                    ...images.map((image) => ({
                      type: 'image_url',
                      image_url: { url: image.dataUrl },
                    })),
                  ],
                }
              : { role: 'tool', tool_call_id: output.id as string, content: toolText },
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
            content: outputGate.blockedAssistantText(
              text,
              '[Interrupted: live harness intervention applied mid-stream]',
            ),
            ...(assistantReasoning !== undefined ? { reasoning_content: assistantReasoning } : {}),
          });
          meter.flush(onEvent);
          continue;
        }
        if (readOnlyInterrupted && !signal?.aborted) {
          readOnlyInterrupted = false;
          reasoningBlocks.end();
          const nowReadOnly = isSessionReadOnly(params.sessionId);
          prepared = await prepareTools(settings, buildModelScopeTools, {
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
