import type { ProviderKind } from './contracts.js';
import { resolveCredentials } from './credentials.js';
import { probeProviderModels } from './providerModels.js';
import { BUILT_IN_PROVIDERS, findBuiltIn } from './providers.js';
import type { ProviderStore } from './store.js';

const DEFAULT_PROBE_TIMEOUT_MS = 8_000;

const NON_CHAT_MODEL_RE =
  /embedding|dall-e|whisper|tts|moderation|babbage|davinci|audio|realtime|transcribe|imagen|flux|sdxl|^ckpt:|^diff:|^unet:/i;

const STRICT_PROBE_OPENAI_TOOL = {
  type: 'function',
  function: {
    name: 'moriko_strict_probe',
    description: 'Check strict tool schema support.',
    strict: true,
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Target file path.' },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
};

const STRICT_PROBE_ANTHROPIC_TOOL = {
  name: 'moriko_strict_probe',
  description: 'Check strict tool schema support.',
  strict: true,
  input_schema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Target file path.' },
    },
    required: ['path'],
    additionalProperties: false,
  },
};

export interface StrictProbeOptions {
  kind: ProviderKind;
  baseUrl: string;
  apiKey?: string;
  models?: readonly string[];
  imageAdapter?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

function pickChatModel(models: readonly string[] | undefined): string | null {
  if (!models || models.length === 0) return null;
  for (const raw of models) {
    const id = raw.trim();
    if (!id) continue;
    if (NON_CHAT_MODEL_RE.test(id)) continue;
    return id;
  }
  return null;
}

function isLocalEndpoint(baseUrl: string): boolean {
  return /^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::|\/|$)/i.test(baseUrl.trim());
}

function looksLikeStrictRejection(status: number, bodyText: string): boolean {
  if (status !== 400 && status !== 422) return false;
  return /strict|additionalproperties|additional_properties|extra inputs are not permitted|extra_forbidden|unknown field|unrecognized field|unexpected field|json_schema|structured_outputs|function\.strict|tools\.0\.strict|input_schema|unsupported parameter.*strict/i.test(
    bodyText,
  );
}

function looksLikeModelNotFound(status: number, bodyText: string): boolean {
  if (status === 404) return true;
  if (status !== 400 && status !== 422) return false;
  return /model_not_found|model.*not found|does not exist|unknown model|invalid model|no endpoints found/i.test(
    bodyText,
  );
}

function looksLikeMaxTokensParamMismatch(status: number, bodyText: string): boolean {
  if (status !== 400 && status !== 422) return false;
  return /max_tokens.*max_completion_tokens|unsupported parameter:\s*'max_tokens'/i.test(bodyText);
}

async function probeOpenAiOrMistralModel(
  base: string,
  apiKey: string | undefined,
  model: string,
  fetchFn: typeof fetch,
  timeoutMs: number,
  useMaxCompletionTokens = false,
): Promise<{ result: boolean | undefined; modelNotFound?: boolean }> {
  const payload: Record<string, unknown> = {
    model,
    stream: false,
    messages: [{ role: 'user', content: 'ping' }],
    tools: [STRICT_PROBE_OPENAI_TOOL],
    tool_choice: 'auto',
    ...(useMaxCompletionTokens ? { max_completion_tokens: 16 } : { max_tokens: 1 }),
  };

  const response = await fetchFn(`${base}/chat/completions`, {
    method: 'POST',
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      'Content-Type': 'application/json',
      'HTTP-Referer': 'http://localhost',
      'X-Title': 'Moriko Studio',
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    },
    body: JSON.stringify(payload),
  });

  if (response.ok) {
    return { result: true };
  }

  const detail = (await response.text().catch(() => '')).slice(0, 1500);
  if (looksLikeStrictRejection(response.status, detail)) {
    return { result: false };
  }
  if (!useMaxCompletionTokens && looksLikeMaxTokensParamMismatch(response.status, detail)) {
    return probeOpenAiOrMistralModel(base, apiKey, model, fetchFn, timeoutMs, true);
  }
  if (looksLikeModelNotFound(response.status, detail)) {
    return { result: undefined, modelNotFound: true };
  }
  if (response.status === 400 || response.status === 422) {
    // Endpoint rejected the tool payload with a 400/422 validation error: fall back to non-strict.
    return { result: false };
  }
  return { result: undefined };
}

async function probeAnthropicModel(
  base: string,
  apiKey: string | undefined,
  model: string,
  fetchFn: typeof fetch,
  timeoutMs: number,
): Promise<{ result: boolean | undefined; modelNotFound?: boolean }> {
  const response = await fetchFn(`${base}/messages`, {
    method: 'POST',
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      'Content-Type': 'application/json',
      'anthropic-version': '2023-06-01',
      ...(apiKey ? { 'x-api-key': apiKey } : {}),
    },
    body: JSON.stringify({
      model,
      max_tokens: 1,
      messages: [{ role: 'user', content: 'ping' }],
      tools: [STRICT_PROBE_ANTHROPIC_TOOL],
    }),
  });

  if (response.ok) {
    return { result: true };
  }

  const detail = (await response.text().catch(() => '')).slice(0, 1500);
  if (looksLikeStrictRejection(response.status, detail)) {
    return { result: false };
  }
  if (looksLikeModelNotFound(response.status, detail)) {
    return { result: undefined, modelNotFound: true };
  }
  if (response.status === 400 || response.status === 422) {
    return { result: false };
  }
  return { result: undefined };
}

/**
 * Probes whether a provider endpoint accepts `strict: true` tool schemas.
 * Returns:
 * - `true`      -> provider accepted strict tool schema; persist `strictTools: true` in `providers.json`
 * - `false`     -> provider does not support `strict: true`; persist `strictTools: false` (optional fallback)
 * - `undefined` -> inconclusive (offline, missing credentials/models, or rate-limited); leave optional
 */
export async function probeProviderStrictSupport(
  options: StrictProbeOptions,
): Promise<boolean | undefined> {
  const base = (options.baseUrl ?? '').trim().replace(/\/+$/, '');
  if (!base) return undefined;
  if (options.imageAdapter === 'comfyui-local') return false;

  // Native Google Gemini `generateContent` rejects `strict` inside `FunctionDeclaration`
  // (ordering is enforced via `propertyOrdering` in `geminiSchema.ts`).
  if (options.kind === 'gemini') {
    return false;
  }

  const fetchFn = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;

  let candidate = pickChatModel(options.models);
  let discoveredModels: string[] | null = null;

  const loadDiscoveredModel = async (exclude?: string): Promise<string | null> => {
    if (discoveredModels === null && !options.fetchImpl) {
      try {
        const listing = await probeProviderModels({
          baseUrl: base,
          apiKey: options.apiKey ?? '',
          kind: options.kind,
        });
        discoveredModels = listing.entries.map((entry) => entry.id);
      } catch {
        discoveredModels = [];
      }
    }
    const pool = (discoveredModels ?? []).filter((id) => id !== exclude);
    return pickChatModel(pool);
  };

  if (!candidate) {
    candidate = await loadDiscoveredModel();
  }
  if (!candidate) {
    return undefined;
  }

  try {
    if (options.kind === 'anthropic') {
      const first = await probeAnthropicModel(base, options.apiKey, candidate, fetchFn, timeoutMs);
      if (first.modelNotFound) {
        const fallbackModel = await loadDiscoveredModel(candidate);
        if (fallbackModel) {
          const retry = await probeAnthropicModel(base, options.apiKey, fallbackModel, fetchFn, timeoutMs);
          return retry.result;
        }
      }
      return first.result;
    }

    const first = await probeOpenAiOrMistralModel(base, options.apiKey, candidate, fetchFn, timeoutMs);
    if (first.modelNotFound) {
      const fallbackModel = await loadDiscoveredModel(candidate);
      if (fallbackModel) {
        const retry = await probeOpenAiOrMistralModel(base, options.apiKey, fallbackModel, fetchFn, timeoutMs);
        return retry.result;
      }
    }
    return first.result;
  } catch {
    return undefined;
  }
}

/**
 * Probes a single registered provider (built-in or custom) and persists `strictTools`
 * into `providers.json` whenever a definitive `true`/`false` result is obtained.
 */
export async function probeAndPersistProviderStrict(
  providerStore: ProviderStore,
  providerId: string,
  overrides?: {
    apiKey?: string;
    models?: readonly string[];
  },
): Promise<boolean | undefined> {
  let credentials: { label: string; kind: ProviderKind; baseUrl: string; apiKey?: string };
  try {
    credentials = await resolveCredentials(providerStore, providerId, overrides?.apiKey);
  } catch {
    return await providerStore.getStrictTools(providerId);
  }

  const builtIn = findBuiltIn(providerId);
  const custom = builtIn ? undefined : await providerStore.get(providerId);
  const imageAdapter = builtIn?.imageAdapter ?? custom?.imageAdapter;

  if (!credentials.apiKey && !builtIn?.keyOptional && !isLocalEndpoint(credentials.baseUrl)) {
    return await providerStore.getStrictTools(providerId);
  }

  const models = overrides?.models?.length
    ? overrides.models
    : builtIn
      ? [
          ...(await providerStore.getBuiltInLiveModels(providerId)),
          ...(await providerStore.getBuiltInModels(providerId)),
          ...builtIn.models,
        ]
      : (custom?.models ?? []);

  const supported = await probeProviderStrictSupport({
    kind: credentials.kind,
    baseUrl: credentials.baseUrl,
    apiKey: credentials.apiKey,
    models,
    imageAdapter,
  });

  if (typeof supported === 'boolean') {
    await providerStore.setStrictTools(providerId, supported);
    return supported;
  }
  return await providerStore.getStrictTools(providerId);
}

/**
 * Runs asynchronously on `pnpm dev` / server startup to probe every configured provider
 * and persist `strictTools` support into `providers.json`.
 */
export async function probeAllProvidersStrictOnStartup(
  providerStore: ProviderStore,
): Promise<Record<string, boolean>> {
  const customProviders = await providerStore.list();
  const idsToProbe: string[] = [];

  for (const builtIn of BUILT_IN_PROVIDERS) {
    if (builtIn.imageAdapter === 'comfyui-local') continue;
    const envKey = builtIn.envKey ? process.env[builtIn.envKey] : undefined;
    const storedKey = await providerStore.getBuiltInKey(builtIn.id);
    if (envKey || storedKey || builtIn.keyOptional || builtIn.kind === 'gemini') {
      idsToProbe.push(builtIn.id);
    }
  }

  for (const custom of customProviders) {
    if (custom.imageAdapter === 'comfyui-local') continue;
    const storedKey = await providerStore.getKey(custom.id);
    if (storedKey?.apiKey || isLocalEndpoint(custom.baseUrl) || custom.kind === 'gemini') {
      idsToProbe.push(custom.id);
    }
  }

  const summary: Record<string, boolean> = {};
  await Promise.allSettled(
    idsToProbe.map(async (id) => {
      const result = await probeAndPersistProviderStrict(providerStore, id);
      if (typeof result === 'boolean') {
        summary[id] = result;
      }
    }),
  );
  return summary;
}
