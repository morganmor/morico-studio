/**
 * Shared tool wire helpers:
 * 1. Deterministic JSON key ordering — short locators (`path`, `url`, `id`, ...) ALWAYS first,
 *    heavy payloads (`content`, `old_string`, `new_string`, `patch`, ...) ALWAYS last.
 * 2. Strict JSON Schema eligibility check & transformation (`strict: true` when supported,
 *    optional fallback when a provider or open-dictionary schema does not support it).
 * 3. Failed tool-call sanitization for model conversation history (`convo` / `wireMessages`)
 *    so malformed JSON or wrong code payloads never pollute transformer attention while keeping
 *    protocol envelopes (`tool_call_id`, valid JSON `{}`) intact for providers.
 * 4. Casing translators (`snake_case` for Agent wire/prompts, `camelCase` for User UI).
 */

export function snakeToCamel(key: string): string {
  return key.replace(/[-_]+([a-zA-Z0-9])/g, (_m, ch: string) => ch.toUpperCase());
}

export function camelToSnake(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/-/g, '_')
    .toLowerCase();
}

/**
 * Tier 0: Short primary locators & identifiers — MUST appear at the very top of JSON schemas and args.
 * `path` is rank 0 so it can never shift below `content` or any other field.
 */
const TOP_LOCATOR_KEYS: readonly string[] = [
  'path',
  'file_path',
  'rel_path',
  'spec_path',
  'out_path',
  'frames_dir',
  'screenshots_dir',
  'from',
  'to',
  'subpath',
  'subpaths',
  'dir',
  'cwd',
  'url',
  'urls',
  'id',
  'session_id',
  'conversation_id',
  'goal_id',
  'todo_id',
  'todo_ids',
  'task_id',
  'snapshot_id',
  'tab_id',
  'tab_ids',
  'compare_tab_id',
  'provider_id',
  'addon_id',
  'server',
  'name',
  'new_name',
  'fork_name',
  'label',
  'action',
  'mode',
  'subcommand',
  'choice',
  'type',
  'kind',
  'selector',
  'scope_selector',
  'item_selector',
  'next_selector',
  'target',
  'reference',
  'query',
  'pattern',
  'patterns',
  'glob',
  'globs',
];

/**
 * Tier 1: Short scalar coordinates, line ranges, limits, and boolean flags.
 */
const SCALAR_CONTROL_KEYS: readonly string[] = [
  'line',
  'column',
  'offset_line',
  'max_lines',
  'ranges',
  'insert_at_line',
  'line_hint',
  'range_from',
  'range_to',
  'x',
  'y',
  'from_x',
  'from_y',
  'to_x',
  'to_y',
  'start_y',
  'end_y',
  'step_px',
  'steps',
  'width',
  'height',
  'aspect_ratio',
  'priority',
  'state',
  'status',
  'done',
  'format',
  'layout',
  'scale',
  'direction',
  'axis',
  'sort',
  'runner',
  'count',
  'index',
  'limit',
  'max_entries',
  'max_matches',
  'max_files',
  'max_results',
  'max_depth',
  'max_elements',
  'max_diagnostics',
  'max_interactions',
  'max_pages',
  'max_items_per_page',
  'max_rows',
  'max_regions',
  'max_rules',
  'max_keyframes',
  'max_animations',
  'max_shaders',
  'max_programs',
  'max_buffers',
  'max_shader_chars',
  'max_uniform_items',
  'max_sample_floats',
  'max_width',
  'concurrency',
  'context',
  'context_chars',
  'context_lines',
  'timeout_sec',
  'timeout_ms',
  'wait_ms',
  'settle_ms',
  'delay_ms',
  'hold_ms',
  'dry_run',
  'verify_syntax',
  'replace_all',
  'preserve_eol',
  'word_level',
  'include_anchors',
  'recursive',
  'overwrite',
  'refresh',
  'show_whitespace',
  'whole_lines',
  'case_sensitive',
  'is_regex',
  'pretty',
  'full',
  'full_page',
  'downscale',
  'new_tab',
  'capture_webgl',
  'include_styles',
  'include_animations',
  'include_shader_source',
  'include_buffers',
  'include_hover',
  'include_canvas_metrics',
  'include_network',
  'include_dom_mutations',
  'allow_navigation',
  'reset_state_after_each',
  'restore_scroll',
  'all_tabs',
  'ignore_cache',
  'wait_until',
  'no_cache',
  'allow_public',
  'save_baseline',
  'compare_static',
  'expected_read_hash',
  'last_hash',
  'continue_from',
  'acknowledgement',
];

/**
 * Tier 3 (Bottom): Heavy multi-line payloads, code bodies, diffs, and large arrays.
 * Ordered so anchor/old text precedes replacement/new text, and `content` is always last.
 */
const HEAVY_PAYLOAD_KEYS: readonly string[] = [
  'start',
  'end',
  'old_string',
  'new_string',
  'edits',
  'patch',
  'command',
  'sql',
  'script',
  'extract',
  'code',
  'register_code',
  'client_code',
  'source',
  'html',
  'variants',
  'body',
  'spec',
  'plan',
  'notes',
  'error',
  'apology_text',
  'before',
  'after',
  'data_url',
  'content',
];

const TOP_LOCATOR_RANK = new Map<string, number>(
  TOP_LOCATOR_KEYS.map((key, index) => [key, index]),
);
const SCALAR_CONTROL_RANK = new Map<string, number>(
  SCALAR_CONTROL_KEYS.map((key, index) => [key, 1_000 + index]),
);
const HEAVY_PAYLOAD_RANK = new Map<string, number>(
  HEAVY_PAYLOAD_KEYS.map((key, index) => [key, 9_000 + index]),
);
const HEAVY_PAYLOAD_SET = new Set<string>(HEAVY_PAYLOAD_KEYS);

const DEFAULT_TIER_BASE = 4_000;
const DYNAMIC_LONG_VALUE_BASE = 7_500;

function estimateRuntimeValueWeight(value: unknown): number {
  if (value === null || value === undefined) return 0;
  if (typeof value === 'boolean' || typeof value === 'number') return 1;
  if (typeof value === 'string') {
    if (value.includes('\n') || value.length > 160) return 2;
    return 1;
  }
  if (Array.isArray(value)) {
    if (value.length > 4) return 2;
    try {
      return JSON.stringify(value).length > 160 ? 2 : 1;
    } catch {
      return 2;
    }
  }
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value).length > 160 ? 2 : 1;
    } catch {
      return 2;
    }
  }
  return 1;
}

/**
 * Numeric priority rank for a JSON tool key (lower = higher in object).
 * Normalizes camelCase & snake_case identically so ordering is invariant across representations.
 */
export function toolKeyPriority(key: string, runtimeValue?: unknown, hasRuntimeValue = false): number {
  const normalized = camelToSnake(key);
  const top = TOP_LOCATOR_RANK.get(normalized);
  if (top !== undefined) return top;

  const heavy = HEAVY_PAYLOAD_RANK.get(normalized);
  if (heavy !== undefined) return heavy;

  const scalar = SCALAR_CONTROL_RANK.get(normalized);
  if (scalar !== undefined) return scalar;

  if (hasRuntimeValue && estimateRuntimeValueWeight(runtimeValue) >= 2) {
    return DYNAMIC_LONG_VALUE_BASE;
  }
  return DEFAULT_TIER_BASE;
}

export function isHeavyPayloadKey(key: string): boolean {
  return HEAVY_PAYLOAD_SET.has(camelToSnake(key));
}

function sortKeysForObject(
  keys: readonly string[],
  source?: Record<string, unknown>,
): string[] {
  const originalOrder = new Map<string, number>();
  keys.forEach((key, idx) => originalOrder.set(key, idx));
  const hasValues = source !== undefined;
  return [...keys].sort((a, b) => {
    const rankA = toolKeyPriority(a, source?.[a], hasValues);
    const rankB = toolKeyPriority(b, source?.[b], hasValues);
    if (rankA !== rankB) return rankA - rankB;
    return (originalOrder.get(a) ?? 0) - (originalOrder.get(b) ?? 0);
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Recursively reorders all plain object keys so short locators (`path`, `url`, `id`, ...)
 * are ALWAYS placed first and long payloads (`content`, `old_string`, `new_string`, ...) last.
 */
export function orderToolJsonValue<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => orderToolJsonValue(item)) as unknown as T;
  }
  if (!isPlainObject(value)) {
    return value;
  }
  const orderedKeys = sortKeysForObject(Object.keys(value), value);
  const out: Record<string, unknown> = {};
  for (const key of orderedKeys) {
    out[key] = orderToolJsonValue(value[key]);
  }
  return out as T;
}

/**
 * Parses a JSON argument string and re-serializes it with mandatory `path`-first / `content`-last
 * key ordering. Returns original string untouched if it is not valid JSON.
 */
export function orderToolJsonString(rawJson: string, pretty = false): string {
  const trimmed = rawJson.trim();
  if (!trimmed) return '{}';
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!isPlainObject(parsed) && !Array.isArray(parsed)) return trimmed;
    const ordered = orderToolJsonValue(parsed);
    return pretty ? JSON.stringify(ordered, null, 2) : JSON.stringify(ordered);
  } catch {
    return rawJson;
  }
}

/**
 * Orders `properties` and `required` arrays inside a JSON Schema (recursively),
 * without altering property names' casing.
 */
export function orderSchemaProperties(node: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...node };
  const props = node.properties;
  if (isPlainObject(props)) {
    const sortedKeys = sortKeysForObject(Object.keys(props));
    const nextProps: Record<string, unknown> = {};
    for (const key of sortedKeys) {
      const child = props[key];
      nextProps[key] = isPlainObject(child) ? orderSchemaProperties(child) : child;
    }
    out.properties = nextProps;
  }
  if (Array.isArray(node.required)) {
    const reqStrings = node.required.map((r) => String(r));
    out.required = sortKeysForObject(reqStrings);
  }
  if (isPlainObject(node.items)) {
    out.items = orderSchemaProperties(node.items);
  } else if (Array.isArray(node.items)) {
    out.items = node.items.map((entry) => (isPlainObject(entry) ? orderSchemaProperties(entry) : entry));
  }
  for (const combinator of ['anyOf', 'oneOf', 'allOf'] as const) {
    const list = node[combinator];
    if (Array.isArray(list)) {
      out[combinator] = list.map((entry) => (isPlainObject(entry) ? orderSchemaProperties(entry) : entry));
    }
  }
  return out;
}

/**
 * Converts an internal tool inputSchema to `snake_case` wire schema AND enforces
 * mandatory `path`-first / `content`-last ordering on `properties` and `required`.
 */
export function toWireSchema(node: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...node };
  const props = node.properties;
  if (isPlainObject(props)) {
    const snakeRaw: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(props)) {
      snakeRaw[camelToSnake(k)] = isPlainObject(v) ? toWireSchema(v) : v;
    }
    const sortedKeys = sortKeysForObject(Object.keys(snakeRaw));
    const snakeOrdered: Record<string, unknown> = {};
    for (const key of sortedKeys) {
      snakeOrdered[key] = snakeRaw[key];
    }
    out.properties = snakeOrdered;
  }
  if (Array.isArray(node.required)) {
    const snakeReq = node.required.map((r) => camelToSnake(String(r)));
    out.required = sortKeysForObject(snakeReq);
  }
  if (isPlainObject(node.items)) {
    out.items = toWireSchema(node.items);
  } else if (Array.isArray(node.items)) {
    out.items = node.items.map((entry) => (isPlainObject(entry) ? toWireSchema(entry) : entry));
  }
  for (const combinator of ['anyOf', 'oneOf', 'allOf'] as const) {
    const list = node[combinator];
    if (Array.isArray(list)) {
      out[combinator] = list.map((entry) => (isPlainObject(entry) ? toWireSchema(entry) : entry));
    }
  }
  return out;
}

/**
 * Converts a schema node's properties and required arrays to `camelCase` while keeping
 * `path`-first / `content`-last ordering.
 */
export function camelizeSchemaNode(node: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...node };
  const props = node.properties;
  if (isPlainObject(props)) {
    const camelRaw: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(props)) {
      camelRaw[snakeToCamel(k)] = isPlainObject(v) ? camelizeSchemaNode(v) : v;
    }
    const sortedKeys = sortKeysForObject(Object.keys(camelRaw));
    const camelOrdered: Record<string, unknown> = {};
    for (const key of sortedKeys) {
      camelOrdered[key] = camelRaw[key];
    }
    out.properties = camelOrdered;
  }
  if (Array.isArray(node.required)) {
    const camelReq = node.required.map((r) => snakeToCamel(String(r)));
    out.required = sortKeysForObject(camelReq);
  }
  if (isPlainObject(node.items)) {
    out.items = camelizeSchemaNode(node.items);
  }
  return out;
}

/**
 * Checks whether a JSON Schema can be safely converted to OpenAI/Mistral/Anthropic
 * `strict: true` mode without rejecting open dictionary objects (`Record<string, unknown>`).
 */
export function canStrictifySchema(node: unknown, depth = 0): boolean {
  if (!isPlainObject(node) || depth > 12) return false;
  if ('patternProperties' in node || 'oneOf' in node || 'not' in node || '$ref' in node) {
    return false;
  }
  if (node.additionalProperties && node.additionalProperties !== false) {
    return false;
  }

  const rawType = node.type;
  const isObjectType =
    rawType === 'object' ||
    (Array.isArray(rawType) && rawType.includes('object')) ||
    'properties' in node;

  if (isObjectType) {
    const props = node.properties;
    if (!isPlainObject(props)) {
      // Root tool parameter schema with `{ type: 'object' }` (zero args) is allowed;
      // nested `{ type: 'object' }` without `properties` is an open dictionary, which strict mode forbids.
      return depth === 0;
    }
    if (depth > 0 && Object.keys(props).length === 0) {
      return false;
    }
    for (const child of Object.values(props)) {
      if (!canStrictifySchema(child, depth + 1)) return false;
    }
  }

  if (rawType === 'array' || 'items' in node) {
    if (!isPlainObject(node.items)) return false;
    if (!canStrictifySchema(node.items, depth + 1)) return false;
  }

  if (Array.isArray(node.anyOf)) {
    if (node.anyOf.length === 0) return false;
    for (const branch of node.anyOf) {
      if (!canStrictifySchema(branch, depth + 1)) return false;
    }
  }

  if (!rawType && !('properties' in node) && !Array.isArray(node.anyOf) && !('enum' in node)) {
    return false;
  }

  return true;
}

function makeSchemaNodeNullable(node: Record<string, unknown>): Record<string, unknown> {
  if (Array.isArray(node.anyOf)) {
    const hasNull = node.anyOf.some((entry) => isPlainObject(entry) && entry.type === 'null');
    if (hasNull) return node;
    return { ...node, anyOf: [...node.anyOf, { type: 'null' }] };
  }
  if (Array.isArray(node.enum)) {
    const description = typeof node.description === 'string' ? node.description : undefined;
    const base = { ...node };
    delete base.description;
    const hasNullEnum = node.enum.includes(null);
    if (hasNullEnum) return node;
    return {
      ...(description ? { description } : {}),
      anyOf: [base, { type: 'null' }],
    };
  }
  const rawType = node.type;
  if (typeof rawType === 'string') {
    if (rawType === 'null') return node;
    return { ...node, type: [rawType, 'null'] };
  }
  if (Array.isArray(rawType)) {
    if (rawType.includes('null')) return node;
    return { ...node, type: [...rawType, 'null'] };
  }
  return { anyOf: [node, { type: 'null' }] };
}

function strictifySchemaNode(node: Record<string, unknown>, depth = 0): Record<string, unknown> {
  const out: Record<string, unknown> = { ...node };
  delete out.default;

  const rawType = out.type;
  const isObjectType =
    rawType === 'object' ||
    (Array.isArray(rawType) && rawType.includes('object')) ||
    isPlainObject(out.properties);

  if (isObjectType) {
    const props = isPlainObject(out.properties) ? out.properties : {};
    const origRequired = new Set<string>(
      Array.isArray(out.required) ? out.required.map((r) => String(r)) : [],
    );
    const sortedKeys = sortKeysForObject(Object.keys(props));
    const strictProps: Record<string, unknown> = {};
    for (const key of sortedKeys) {
      const childRaw = isPlainObject(props[key]) ? props[key] : { type: 'string' };
      const strictChild = strictifySchemaNode(childRaw, depth + 1);
      strictProps[key] = origRequired.has(key)
        ? strictChild
        : makeSchemaNodeNullable(strictChild);
    }
    if (!out.type) out.type = 'object';
    out.properties = strictProps;
    out.required = sortedKeys;
    out.additionalProperties = false;
  }

  if (isPlainObject(out.items)) {
    out.items = strictifySchemaNode(out.items, depth + 1);
  }

  if (Array.isArray(out.anyOf)) {
    out.anyOf = out.anyOf.map((branch) =>
      isPlainObject(branch) ? strictifySchemaNode(branch, depth + 1) : branch,
    );
  }

  return out;
}

/**
 * Produces a wire-ready schema (`snake_case` + `path`-first / `content`-last).
 * When `enableStrict` is true AND the schema has no open dictionary fields, converts it
 * to a strict JSON Schema (`additionalProperties: false`, all keys in `required` with
 * optional keys made nullable) and returns `strict: true`. Otherwise `strict: false`
 * so `strict` remains safely optional.
 */
export function toStrictWireSchema(
  node: Record<string, unknown>,
  enableStrict: boolean,
  isAgentTool = true,
): { schema: Record<string, unknown>; strict: boolean } {
  const base = isAgentTool ? toWireSchema(node) : orderSchemaProperties(node);
  if (!enableStrict || !canStrictifySchema(base, 0)) {
    return { schema: base, strict: false };
  }
  return {
    schema: strictifySchemaNode(base, 0),
    strict: true,
  };
}

/**
 * Repairs truncated/partial JSON into a valid object when possible (used for successful calls only).
 */
export function repairAndOrderToolJson(raw: string): string {
  const workTrimmed = raw.trim();
  if (!workTrimmed || workTrimmed === '{}') return '{}';
  try {
    const parsed = JSON.parse(workTrimmed) as unknown;
    if (isPlainObject(parsed)) return JSON.stringify(orderToolJsonValue(parsed));
    return '{}';
  } catch {
    // Fall through to best-effort partial JSON closure.
  }
  if (!workTrimmed.startsWith('{')) return '{}';
  let work = workTrimmed;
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
  if (lastCompleteValueEnd > 0) work = work.slice(0, lastCompleteValueEnd + 1);
  work = work.replace(/,\s*$/, '');
  const stack: string[] = [];
  let inner = false;
  for (let i = 1; i < work.length; i += 1) {
    const char = work[i];
    if (char === '"') inner = !inner;
    if (inner) continue;
    if (char === '{' || char === '[') {
      stack.push(char === '{' ? '}' : ']');
    } else if (char === '}' || char === ']') {
      stack.pop();
    }
  }
  try {
    const parsed = JSON.parse(work + stack.reverse().join('')) as unknown;
    return isPlainObject(parsed) ? JSON.stringify(orderToolJsonValue(parsed)) : '{}';
  } catch {
    return '{}';
  }
}

/**
 * Sanitizes tool-call arguments before recording them into the model's conversation history
 * (`convo` in adapters and `wireMessages` in `shared/contextPlan.ts`).
 *
 * - Successful calls (`ok !== false`): returns valid JSON with mandatory `path`-first / `content`-last
 *   ordering so history never teaches `content`-before-`path`.
 * - Failed calls (`ok === false`): strips malformed JSON and wrong/heavy code payloads (`content`,
 *   `old_string`, `new_string`, `patch`, etc.) so transformer attention never treats failed calls as
 *   few-shot truth, while still returning a valid JSON object string (`"{}"` or `{"path":"..."}`)
 *   so providers receive a protocol-valid `arguments` envelope alongside `tool_call_id`.
 */
export function sanitizeToolArgsForModelHistory(
  rawArgs: string | undefined,
  ok: boolean | undefined,
  errorCode?: string,
): string {
  const raw = rawArgs ?? '{}';
  if (ok !== false) {
    return repairAndOrderToolJson(raw);
  }
  if (errorCode === 'schema_error' || errorCode === 'not_in_catalogue') {
    return '{}';
  }
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{')) return '{}';
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!isPlainObject(parsed)) return '{}';
    const stub: Record<string, unknown> = {};
    for (const locatorKey of ['path', 'file_path', 'url', 'id'] as const) {
      const val = parsed[locatorKey];
      if (typeof val === 'string' && val.trim().length > 0 && val.length <= 200 && !val.includes('\n')) {
        stub[locatorKey] = val.trim();
        break;
      }
    }
    return JSON.stringify(stub);
  } catch {
    return '{}';
  }
}

/**
 * Object-valued counterpart of `sanitizeToolArgsForModelHistory` for Anthropic (`input`)
 * and Gemini (`functionCall.args`).
 */
export function sanitizeToolArgsObjectForModelHistory(
  rawArgs: string | undefined,
  ok: boolean | undefined,
  errorCode?: string,
): Record<string, unknown> {
  const serialized = sanitizeToolArgsForModelHistory(rawArgs, ok, errorCode);
  try {
    const parsed = JSON.parse(serialized) as unknown;
    return isPlainObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

const MAX_MODEL_ERROR_CHARS = 520;

/**
 * Extracts ONLY the primary root-cause error message for the model when a tool call fails,
 * stripping echoed code blocks, supervisory queues, and multi-KB stack traces while leaving
 * the full diagnostic output intact in User UI & Harness logs.
 */
export function extractPrimaryToolError(rawText: string, errorCode?: string): string {
  const trimmed = (rawText ?? '').trim();
  if (!trimmed) {
    return errorCode ? `Tool call failed (${errorCode}).` : 'Tool call failed.';
  }

  // Strip supervisory advisory / work queue tails and fenced code echoes.
  let cleaned = trimmed
    .split(/\n──\s+HARNESS\s+/)[0]
    .replace(/```[\s\S]*?```/g, '[code omitted]')
    .trim();

  if (
    errorCode === 'schema_error' ||
    /Missing required argument|must be of type|must be an integer|Expected shape:/i.test(cleaned)
  ) {
    const firstParagraph = cleaned.split(/\r?\n\r?\n/)[0]?.replace(/\s+/g, ' ').trim() ?? cleaned;
    const hint = /\bpath\b/i.test(firstParagraph)
      ? ' Put "path" as the FIRST key in JSON before any long "content" field.'
      : '';
    const concise = `${firstParagraph}${hint}`;
    return concise.length > MAX_MODEL_ERROR_CHARS
      ? `${concise.slice(0, MAX_MODEL_ERROR_CHARS)}…`
      : concise;
  }

  const lines = cleaned
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line, idx, arr) => !(line === '' && arr[idx - 1] === ''));

  const kept: string[] = [];
  let stackFrames = 0;
  for (const line of lines) {
    if (/^\s*at\s+\S+/.test(line)) {
      stackFrames += 1;
      if (stackFrames > 2) continue;
    }
    kept.push(line);
    if (kept.join('\n').length >= MAX_MODEL_ERROR_CHARS) break;
  }

  const joined = kept.join('\n').trim() || trimmed;
  return joined.length > MAX_MODEL_ERROR_CHARS
    ? `${joined.slice(0, MAX_MODEL_ERROR_CHARS)}…`
    : joined;
}

/**
 * Translates `snake_case` (or `agent__` / `mcp__<srv>__` wire names and `kebab-case`)
 * into clean `camelCase` for User UI display while keeping internal Agent tool names in `snake_case`.
 *
 * Examples:
 * - `"browser_scroll_sequence"` -> `"browserScrollSequence"`
 * - `"agent__read_file"`        -> `"readFile"`
 * - `"call-sub-agent"`          -> `"callSubAgent"`
 */
export function formatToolDisplayName(rawName: string): string {
  const trimmed = (rawName ?? '').trim();
  if (!trimmed) return '';
  const stripped = trimmed
    .replace(/^agent__/, '')
    .replace(/^mcp__[^_]+__/, '');
  const camel = stripped.replace(/[-_]+([a-zA-Z0-9])/g, (_m, ch: string) => ch.toUpperCase());
  return camel.length > 0 ? camel[0].toLowerCase() + camel.slice(1) : camel;
}

function camelizeJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => camelizeJsonValue(item));
  }
  if (!isPlainObject(value)) {
    return value;
  }
  const orderedKeys = sortKeysForObject(Object.keys(value), value);
  const out: Record<string, unknown> = {};
  for (const key of orderedKeys) {
    const displayKey = key.startsWith('_') ? key : snakeToCamel(key);
    out[displayKey] = camelizeJsonValue(value[key]);
  }
  return out;
}

/**
 * Formats a raw JSON tool argument string for User UI display:
 * enforces `path`-first / `content`-last key ordering and converts `snake_case` keys to `camelCase`.
 */
export function formatToolArgsForDisplay(rawArgs: string | undefined, pretty = false): string {
  const trimmed = (rawArgs ?? '').trim();
  if (!trimmed) return '';
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!isPlainObject(parsed) && !Array.isArray(parsed)) return trimmed;
    const camelOrdered = camelizeJsonValue(parsed);
    return pretty ? JSON.stringify(camelOrdered, null, 2) : JSON.stringify(camelOrdered);
  } catch {
    return rawArgs ?? '';
  }
}
