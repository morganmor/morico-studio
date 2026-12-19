export const AUTO_CONTINUE_DEFAULT_ENABLED = true;
export const AUTO_CONTINUE_DEFAULT_DELAY_SECONDS = 5;
export const AUTO_CONTINUE_DEFAULT_MAX_RETRIES = 5;

export const AUTO_CONTINUE_MIN_DELAY_SECONDS = 0;
export const AUTO_CONTINUE_MAX_DELAY_SECONDS = 86_400;
export const AUTO_CONTINUE_MIN_MAX_RETRIES = 0;
export const AUTO_CONTINUE_MAX_MAX_RETRIES = 10_000;

export interface AutoContinueConfig {
  enabled: boolean;
  delaySeconds: number;
  maxRetries: number;
}

export type AutoContinueTriggerKind =
  | 'provider_rate_limit'
  | 'provider_concurrency_limit'
  | 'harness_intercept'
  | 'external_error';

export type StreamErrorCode =
  | 'provider_rate_limit'
  | 'provider_concurrency_limit'
  | 'external_error'
  | 'context_length'
  | 'provider_auth_error'
  | 'provider_billing_error'
  | 'provider_client_error'
  | 'prompt_blocked';

export interface AutoContinueTrigger {
  kind: AutoContinueTriggerKind;
  label: string;
}

export interface AutoContinuePendingState {
  attempt: number;
  maxRetries: number;
  delaySeconds: number;
  nextRetryAt: number;
  reason: string;
  kind: AutoContinueTriggerKind;
}

export interface AutoContinueEvaluationInput {
  userAborted?: boolean;
  userStopped?: boolean;
  finishReason?: string;
  errorMessage?: string;
  errorStatus?: number;
  errorCode?: StreamErrorCode | string;
  connectionLost?: boolean;
}

export function defaultAutoContinueConfig(): AutoContinueConfig {
  return {
    enabled: AUTO_CONTINUE_DEFAULT_ENABLED,
    delaySeconds: AUTO_CONTINUE_DEFAULT_DELAY_SECONDS,
    maxRetries: AUTO_CONTINUE_DEFAULT_MAX_RETRIES,
  };
}

export function sanitizeAutoContinueDelaySeconds(
  raw: unknown,
  fallback = AUTO_CONTINUE_DEFAULT_DELAY_SECONDS,
): number {
  const num = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
  if (!Number.isFinite(num)) return fallback;
  const clamped = Math.max(
    AUTO_CONTINUE_MIN_DELAY_SECONDS,
    Math.min(AUTO_CONTINUE_MAX_DELAY_SECONDS, num),
  );
  return Math.round(clamped * 100) / 100;
}

export function sanitizeAutoContinueMaxRetries(
  raw: unknown,
  fallback = AUTO_CONTINUE_DEFAULT_MAX_RETRIES,
): number {
  const num = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
  if (!Number.isFinite(num)) return fallback;
  return Math.max(
    AUTO_CONTINUE_MIN_MAX_RETRIES,
    Math.min(AUTO_CONTINUE_MAX_MAX_RETRIES, Math.trunc(num)),
  );
}

export function normalizeAutoContinueConfig(
  raw: unknown,
  fallback: AutoContinueConfig = defaultAutoContinueConfig(),
): AutoContinueConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...fallback };
  }
  const src = raw as Record<string, unknown>;
  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : fallback.enabled,
    delaySeconds: sanitizeAutoContinueDelaySeconds(src.delaySeconds, fallback.delaySeconds),
    maxRetries: sanitizeAutoContinueMaxRetries(src.maxRetries, fallback.maxRetries),
  };
}

export function formatAutoContinueSeconds(seconds: number): string {
  const normalized = sanitizeAutoContinueDelaySeconds(seconds, 0);
  if (Number.isInteger(normalized)) return String(normalized);
  return String(normalized);
}

const USER_INTERVENTION_ERROR_RE =
  /\b(?:user\s+stop|stopped\s+by\s+(?:the\s+)?user|cancelled\s+by\s+(?:the\s+)?user|canceled\s+by\s+(?:the\s+)?user|aborted\s+by\s+(?:the\s+)?user|operator\s+(?:stopped|denied|rejected|declined))\b/i;

const NON_RETRYABLE_FINISH_REASONS = new Set([
  'user_stop',
  'aborted',
  'context_compaction',
  'context_length',
  'probation_terminated',
  'harness_stopped',
  'context_budget',
  'stalled',
  'tool_errors',
  'length',
  'max_tokens',
  'MAX_TOKENS',
]);

const CONCURRENCY_LIMIT_RE =
  /\bconcurrency\s+limit\b|reported a concurrency limit|\bconcurrent\s+(?:request|session|connection)s?\b|\btoo\s+many\s+(?:concurrent|active\s+)?sessions?\b|\bmax(?:imum)?\s+concurrency\b/i;

const RATE_LIMIT_RE =
  /\brate[\s_-]*limit(?:ed|ing)?\b|\btoo\s+many\s+requests?\b|(?:http\s+|status(?:\s+code)?\s*[:=]?\s*|error\s*[:=]?\s*|code\s*[:=]?\s*)429\b|\b429\s+(?:too\s+many|rate)|\bresource[_\s-]*exhausted\b|\bthrottl(?:ed|ing)\b|\brequests?\s+per\s+(?:second|minute|hour|day)\b|\btokens?\s+per\s+(?:second|minute|hour|day)\b|\b(?:rpm|tpm|rpd)\s+limit\b|\bplease\s+try\s+again\s+later\b|\bretry[\s_-]*after\b|\bslow\s+down\b/i;

const CONTEXT_LENGTH_RE =
  /model_context_window_exceeded|context[_\s-]*(?:window|length)[_\s-]*(?:exceeded|limit|too\s+long)|maximum\s+context|prompt\s+is\s+too\s+long|input\s+is\s+too\s+long|payload\s+too\s+large|request\s+too\s+large|(?:http\s+|status(?:\s+code)?\s*[:=]?\s*|error\s*[:=]?\s*|code\s*[:=]?\s*)413\b/i;

const AUTH_ERROR_RE =
  /invalid[_\s-]*api[_\s-]*key|incorrect\s+api\s+key|missing\s+api\s+key|api\s+key\s+(?:is\s+)?(?:invalid|expired|revoked|missing|required)|authentication[_\s-]*(?:error|failed)|unauthorized|(?:http\s+|status(?:\s+code)?\s*[:=]?\s*|error\s*[:=]?\s*|code\s*[:=]?\s*)(?:401|403)\b|permission[_\s-]*denied|access[_\s-]*denied|\bforbidden\b/i;

const BILLING_ERROR_RE =
  /insufficient[_\s-]*(?:quota|balance|credits?|funds?)|payment[_\s-]*required|(?:http\s+|status(?:\s+code)?\s*[:=]?\s*|error\s*[:=]?\s*|code\s*[:=]?\s*)402\b|credit\s+balance\s+(?:is\s+)?too\s+low|billing\s+(?:not\s+active|hard\s+limit|required)|account\s+(?:suspended|deactivated|disabled)/i;

const CLIENT_OR_POLICY_ERROR_RE =
  /model[_\s-]*(?:not\s+found|does\s+not\s+exist|deprecat|is\s+not\s+supported)|invalid[_\s-]*request[_\s-]*error|\bbad\s+request\b|\bmalformed\b|blocked\s+the\s+prompt|safety\s+(?:filter|block)|content[_\s-]*(?:policy|filter|moderation)\s+(?:violation|blocked)|(?:http\s+|status(?:\s+code)?\s*[:=]?\s*|error\s*[:=]?\s*|code\s*[:=]?\s*)(?:400|404|422)\b|no\s+provider|no\s+model|conversation\s+gone|already\s+generating|workspace\s+not\s+selected/i;

const EXTERNAL_PROVIDER_OR_NETWORK_RE =
  /overloaded|capacity|temporarily\s+unavailable|service\s+unavailable|internal\s+server\s+error|bad\s+gateway|gateway\s+timeout|server[_\s-]*error|upstream\s+(?:error|failure|request\s+failed|timeout|closed)|inference\s+request\s+failed|generation\s+failed|unexpected\s+provider\s+error|provider\s+(?:reported\s+an\s+error|stream\s+error|error|returned\s+an\s+empty\s+response)|(?:anthropic|mistral|modelscope|9router|gemini|openai)\s+(?:stream|response)?\s*error|\bapi_error\b|backend\s+error|cloudflare|stream\s+stalled|stream\s+connection|connection\s+(?:lost|closed|reset|refused|aborted|interrupted|timed\s+out|never\s+came\s+back)|socket\s+hang\s+up|network\s*error|failed\s+to\s+fetch|fetch\s+failed|premature\s+close|other\s+side\s+closed|\bterminated\b|broken\s+pipe|\b(?:etimedout|econnreset|econnrefused|econnaborted|epipe|enotfound|eai_again)\b|timed?\s*out|\btimeout\b|empty\s+response|(?:http\s+|status(?:\s+code)?\s*[:=]?\s*|error\s*[:=]?\s*|code\s*[:=]?\s*)(?:408|409|425|5\d\d)\b|\b5xx\b/i;

const NON_RETRYABLE_ERROR_CODES = new Set<string>([
  'context_length',
  'provider_auth_error',
  'provider_billing_error',
  'provider_client_error',
  'prompt_blocked',
]);

const NON_RETRYABLE_HTTP_STATUSES = new Set<number>([400, 401, 402, 403, 404, 413, 422]);

export function classifyUpstreamErrorCode(
  status?: number,
  message?: string,
  detail?: string,
): StreamErrorCode {
  const combined = [message ?? '', detail ?? ''].filter(Boolean).join('\n');
  if (CONCURRENCY_LIMIT_RE.test(combined)) return 'provider_concurrency_limit';
  if (status === 429 || RATE_LIMIT_RE.test(combined)) return 'provider_rate_limit';
  if (status === 413 || CONTEXT_LENGTH_RE.test(combined)) return 'context_length';
  if (status === 401 || status === 403 || AUTH_ERROR_RE.test(combined)) return 'provider_auth_error';
  if (status === 402 || BILLING_ERROR_RE.test(combined)) return 'provider_billing_error';
  if (/blocked\s+the\s+prompt|safety\s+(?:filter|block)|content[_\s-]*(?:policy|filter|moderation)/i.test(combined)) {
    return 'prompt_blocked';
  }
  if (status === 400 || status === 404 || status === 422 || CLIENT_OR_POLICY_ERROR_RE.test(combined)) {
    return 'provider_client_error';
  }
  return 'external_error';
}

export function classifyAutoContinueTrigger(
  input: AutoContinueEvaluationInput,
): AutoContinueTrigger | null {
  // Direct user intervention must never trigger Auto Continue.
  if (input.userAborted || input.userStopped) return null;
  const finishReason = typeof input.finishReason === 'string' ? input.finishReason.trim() : '';
  if (finishReason && NON_RETRYABLE_FINISH_REASONS.has(finishReason)) return null;

  const message = typeof input.errorMessage === 'string' ? input.errorMessage.trim() : '';
  if (message && USER_INTERVENTION_ERROR_RE.test(message)) return null;

  // Harness stream intercept (mid-thought watchdog abort with reprimand queued).
  if (finishReason === 'harness_stream_intercept') {
    return { kind: 'harness_intercept', label: 'Harness Intercept' };
  }

  // Normal completion (no error and no connection drop).
  if (!message && !input.connectionLost) return null;

  // High-priority provider concurrency limit & rate limit classification.
  if (input.errorCode === 'provider_concurrency_limit' || CONCURRENCY_LIMIT_RE.test(message)) {
    return { kind: 'provider_concurrency_limit', label: 'Provider Concurrency Limit' };
  }
  if (
    input.errorCode === 'provider_rate_limit' ||
    input.errorStatus === 429 ||
    RATE_LIMIT_RE.test(message)
  ) {
    return { kind: 'provider_rate_limit', label: 'Provider Rate Limit' };
  }

  // Exclude non-retryable config, auth, billing, context-limit, and safety errors.
  if (input.errorCode && NON_RETRYABLE_ERROR_CODES.has(input.errorCode)) return null;
  if (typeof input.errorStatus === 'number' && NON_RETRYABLE_HTTP_STATUSES.has(input.errorStatus)) {
    return null;
  }
  if (
    message &&
    (CONTEXT_LENGTH_RE.test(message) ||
      AUTH_ERROR_RE.test(message) ||
      BILLING_ERROR_RE.test(message) ||
      CLIENT_OR_POLICY_ERROR_RE.test(message))
  ) {
    return null;
  }

  // External network / proxy / provider / server / stream errors.
  if (input.connectionLost) {
    return { kind: 'external_error', label: 'Connection Interrupted' };
  }
  if (input.errorCode === 'external_error') {
    return { kind: 'external_error', label: 'External Provider Error' };
  }
  if (
    typeof input.errorStatus === 'number' &&
    (input.errorStatus >= 500 ||
      input.errorStatus === 408 ||
      input.errorStatus === 409 ||
      input.errorStatus === 425)
  ) {
    return { kind: 'external_error', label: `External Error (HTTP ${input.errorStatus})` };
  }
  if (message && EXTERNAL_PROVIDER_OR_NETWORK_RE.test(message)) {
    return { kind: 'external_error', label: 'External Error' };
  }

  return null;
}
