import type { ShellKind } from './shellConfig.js';

export interface ShellListDangerWarning {
  id: string;
  category: string;
  description: string;
}

export interface ShellListEntry {
  id: string;
  command: string;
  enabled: boolean;
  createdAt: number;
  danger?: ShellListDangerWarning;
}

export interface SessionShellListConfig {
  enabled: boolean;
  entries: ShellListEntry[];
}

export type ShellListBlockReason =
  | 'empty_command'
  | 'control_character'
  | 'command_chaining'
  | 'pipe_operator'
  | 'redirection'
  | 'command_substitution'
  | 'subshell_or_group'
  | 'backtick_or_escape'
  | 'unbalanced_quotes'
  | 'obfuscated_prefix'
  | 'empty_allowlist'
  | 'not_in_allowlist';

export interface ShellListEvaluation {
  allowed: boolean;
  enforced: boolean;
  matchedEntry?: ShellListEntry;
  reason?: ShellListBlockReason;
  detail?: string;
  tokens?: string[];
}

export interface ParsedShellToken {
  raw: string;
  value: string;
  hadQuotes: boolean;
  hadSplitQuotes: boolean;
  hadEscape: boolean;
  isFdMerge: boolean;
}

export type LexResult =
  | { ok: true; tokens: ParsedShellToken[] }
  | { ok: false; reason: ShellListBlockReason; detail: string };

export const SHELL_LIST_MAX_ENTRIES = 200;
export const SHELL_LIST_MAX_COMMAND_CHARS = 240;

const FORBIDDEN_CONTROL_RE = /[\u0000-\u0008\u000a-\u001f\u007f\u0085\u2028\u2029\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/;
const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

export function defaultSessionShellListConfig(): SessionShellListConfig {
  return {
    enabled: false,
    entries: [],
  };
}

function isSpaceOrTab(ch: string): boolean {
  return ch === ' ' || ch === '\t';
}

function checkRawCommandHygiene(src: string): { reason: ShellListBlockReason; detail: string } | null {
  if (!src || !src.trim()) {
    return { reason: 'empty_command', detail: 'Empty shell command.' };
  }
  if (FORBIDDEN_CONTROL_RE.test(src)) {
    return {
      reason: 'control_character',
      detail: 'Newlines, control characters, or invisible Unicode characters are blocked while Shell List is active.',
    };
  }
  if (src.includes('`')) {
    return {
      reason: 'backtick_or_escape',
      detail: 'Backticks (`) are blocked while Shell List is active (prevents command substitution and PowerShell escape obfuscation).',
    };
  }
  return null;
}

/**
 * Lexes a single simple shell command strictly under the specified shell dialect.
 * Rejects command chaining, pipes, redirections (except standalone `2>&1`),
 * command/process/array substitutions, subshells/groups, comments, and unbalanced quotes.
 */
function lexSingleDialect(
  src: string,
  dialect: ShellKind,
  strictDoubleQuoteClose: boolean,
): LexResult {
  const tokens: ParsedShellToken[] = [];
  let curRaw = '';
  let curVal = '';
  let curHadQuotes = false;
  let curHadEscape = false;
  let hasToken = false;
  let quote: "'" | '"' | null = null;

  const flush = (): void => {
    if (!hasToken) return;
    tokens.push({
      raw: curRaw,
      value: curVal,
      hadQuotes: curHadQuotes,
      hadSplitQuotes: curHadQuotes && isSplitQuoteObfuscation(curRaw, dialect),
      hadEscape: curHadEscape,
      isFdMerge: false,
    });
    curRaw = '';
    curVal = '';
    curHadQuotes = false;
    curHadEscape = false;
    hasToken = false;
  };

  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    const next = i + 1 < src.length ? src[i + 1] : '';

    if (quote === "'") {
      if (ch === "'") {
        if (dialect === 'powershell' && !strictDoubleQuoteClose && next === "'") {
          curRaw += "''";
          curVal += "'";
          i += 1;
          continue;
        }
        curRaw += ch;
        quote = null;
        continue;
      }
      curRaw += ch;
      curVal += ch;
      continue;
    }

    if (quote === '"') {
      if (dialect === 'bash' && ch === '\\') {
        if (i + 1 >= src.length) {
          return {
            reason: 'unbalanced_quotes',
            detail: 'Unterminated escape sequence inside double quotes.',
            ok: false,
          };
        }
        curRaw += ch + next;
        curVal += next;
        curHadEscape = true;
        i += 1;
        continue;
      }
      if (ch === '$' && next === '(') {
        return {
          ok: false,
          reason: 'command_substitution',
          detail: 'Command substitution `$(...)` inside double quotes is blocked while Shell List is active.',
        };
      }
      if (ch === '"') {
        if (dialect === 'powershell' && !strictDoubleQuoteClose && next === '"') {
          curRaw += '""';
          curVal += '"';
          i += 1;
          continue;
        }
        curRaw += ch;
        quote = null;
        continue;
      }
      curRaw += ch;
      curVal += ch;
      continue;
    }

    // Unquoted state
    if (isSpaceOrTab(ch)) {
      flush();
      continue;
    }

    // Allow exact standalone `2>&1` (stderr merged into stdout) as a non-first token only.
    if (
      !hasToken &&
      src.slice(i, i + 4) === '2>&1' &&
      (i + 4 === src.length || isSpaceOrTab(src[i + 4]))
    ) {
      if (tokens.length === 0) {
        return {
          ok: false,
          reason: 'redirection',
          detail: 'Redirection `2>&1` cannot appear before the command.',
        };
      }
      tokens.push({
        raw: '2>&1',
        value: '2>&1',
        hadQuotes: false,
        hadSplitQuotes: false,
        hadEscape: false,
        isFdMerge: true,
      });
      i += 3;
      continue;
    }

    const two = ch + next;
    if (two === '&&' || two === '||' || two === ';;') {
      return {
        ok: false,
        reason: 'command_chaining',
        detail: `Command chaining operator \`${two}\` is blocked while Shell List is active.`,
      };
    }
    if (two === '|&') {
      return {
        ok: false,
        reason: 'pipe_operator',
        detail: 'Pipe operator `|&` is blocked while Shell List is active.',
      };
    }
    if (two === '$(' || two === '@(' || two === '<(' || two === '>(') {
      return {
        ok: false,
        reason: 'command_substitution',
        detail: `Embedded command/expression substitution \`${two}...)\` is blocked while Shell List is active.`,
      };
    }
    if (two === "$'" || two === '$"') {
      return {
        ok: false,
        reason: 'backtick_or_escape',
        detail: `Special shell quoting \`${two}...\` is blocked while Shell List is active.`,
      };
    }
    if (two === '>>' || two === '<<' || two === '&>' || two === '>|' || two === '<>' || two === '<#' || two === '#>') {
      return {
        ok: false,
        reason: 'redirection',
        detail: `Redirection or comment operator \`${two}\` is blocked while Shell List is active.`,
      };
    }

    if (ch === ';') {
      return {
        ok: false,
        reason: 'command_chaining',
        detail: 'Command separator `;` is blocked while Shell List is active.',
      };
    }
    if (ch === '|') {
      return {
        ok: false,
        reason: 'pipe_operator',
        detail: 'Pipe operator `|` is blocked while Shell List is active.',
      };
    }
    if (ch === '&') {
      return {
        ok: false,
        reason: 'command_chaining',
        detail: 'Background/call operator `&` is blocked while Shell List is active.',
      };
    }
    if (ch === '>' || ch === '<') {
      return {
        ok: false,
        reason: 'redirection',
        detail: `I/O redirection \`${ch}\` is blocked while Shell List is active.`,
      };
    }
    if (ch === '(' || ch === ')' || ch === '{' || ch === '}') {
      return {
        ok: false,
        reason: 'subshell_or_group',
        detail: `Subshell/group/scriptblock token \`${ch}\` is blocked while Shell List is active.`,
      };
    }
    if (ch === '#' && !hasToken) {
      return {
        ok: false,
        reason: 'obfuscated_prefix',
        detail: 'Inline shell comments (`#`) are blocked while Shell List is active.',
      };
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      curHadQuotes = true;
      curRaw += ch;
      continue;
    }

    if (dialect === 'bash' && ch === '\\') {
      if (i + 1 >= src.length) {
        return {
          ok: false,
          reason: 'backtick_or_escape',
          detail: 'Trailing backslash escape is blocked while Shell List is active.',
        };
      }
      hasToken = true;
      curHadEscape = true;
      curRaw += ch + next;
      curVal += next;
      i += 1;
      continue;
    }

    hasToken = true;
    curRaw += ch;
    curVal += ch;
  }

  if (quote !== null) {
    return {
      ok: false,
      reason: 'unbalanced_quotes',
      detail: `Unclosed ${quote === '"' ? 'double' : 'single'} quote in command.`,
    };
  }
  flush();

  for (const token of tokens) {
    if (!token.hadQuotes && !token.hadEscape && token.value === '--%') {
      return {
        ok: false,
        reason: 'backtick_or_escape',
        detail: 'PowerShell stop-parsing token `--%` is blocked while Shell List is active.',
      };
    }
    if (token.hadSplitQuotes) {
      return {
        ok: false,
        reason: 'obfuscated_prefix',
        detail: `Quote-split token obfuscation (${token.raw}) is blocked while Shell List is active.`,
      };
    }
  }

  return { ok: true, tokens };
}

/**
 * Returns true when quotes appear mid-token (e.g. `c'a'rgo`, `'ch'eck`, `pub'lish'`)
 * instead of cleanly wrapping the entire token (`"my arg"`) or the value side of
 * a flag/key assignment (`--filter="my arg"`).
 */
function isSplitQuoteObfuscation(raw: string, dialect: ShellKind): boolean {
  if (raw.length < 2) return false;
  if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
    // Check that quotes don't close early and reopen/continue mid-token (e.g. `"a"b"c"` or `'ch'eck`)
    const q = raw[0];
    let closedAt = -1;
    for (let i = 1; i < raw.length; i += 1) {
      if (dialect === 'bash' && q === '"' && raw[i] === '\\' && i + 1 < raw.length) {
        i += 1;
        continue;
      }
      if (raw[i] === q) {
        if (dialect === 'powershell' && i + 1 < raw.length && raw[i + 1] === q) {
          i += 1;
          continue;
        }
        closedAt = i;
        break;
      }
    }
    return closedAt !== raw.length - 1;
  }
  const eqIdx = raw.indexOf('=');
  if (eqIdx > 0 && eqIdx < raw.length - 2) {
    const lhs = raw.slice(0, eqIdx);
    const rhs = raw.slice(eqIdx + 1);
    if (!lhs.includes("'") && !lhs.includes('"')) {
      return isSplitQuoteObfuscation(rhs, dialect);
    }
  }
  return true;
}

export function lexShellListCommand(commandLine: string, shellKind?: ShellKind): LexResult {
  const hygiene = checkRawCommandHygiene(commandLine);
  if (hygiene) return { ok: false, ...hygiene };

  if (shellKind === 'powershell') {
    const primary = lexSingleDialect(commandLine, 'powershell', false);
    if (!primary.ok) return primary;
    const strict = lexSingleDialect(commandLine, 'powershell', true);
    if (!strict.ok) return strict;
    return primary;
  }

  if (shellKind === 'bash') {
    return lexSingleDialect(commandLine, 'bash', true);
  }

  // Generic / dialect-agnostic check: must be clean under both PowerShell and Bash rules.
  const psPrimary = lexSingleDialect(commandLine, 'powershell', false);
  if (!psPrimary.ok) return psPrimary;
  const psStrict = lexSingleDialect(commandLine, 'powershell', true);
  if (!psStrict.ok) return psStrict;
  const bashStrict = lexSingleDialect(commandLine, 'bash', true);
  if (!bashStrict.ok) return bashStrict;
  return psPrimary;
}

function hasPathOrDriveSeparator(token: string): boolean {
  return token.includes('/') || token.includes('\\') || token.includes(':');
}

function normalizeExplicitCommandPath(token: string): string {
  const slashed = token.replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  return slashed.startsWith('./') ? slashed.slice(2) : slashed;
}

function hasParentTraversal(token: string): boolean {
  const parts = token.replace(/\\/g, '/').split('/');
  return parts.some((part) => part === '..');
}

export type ValidateRuleResult =
  | { ok: true; normalized: string; tokens: ParsedShellToken[] }
  | { ok: false; error: string };

export function validateShellListRule(raw: string): ValidateRuleResult {
  if (typeof raw !== 'string') {
    return { ok: false, error: 'Command must be a string.' };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: 'Enter a command prefix (for example: "cargo check" or "cargo").' };
  }
  if (trimmed.length > SHELL_LIST_MAX_COMMAND_CHARS) {
    return {
      ok: false,
      error: `Command rule is too long (max ${SHELL_LIST_MAX_COMMAND_CHARS} characters).`,
    };
  }

  const lexed = lexShellListCommand(trimmed);
  if (!lexed.ok) {
    return {
      ok: false,
      error: 'Enter one simple command prefix per entry (no &&, ||, ;, |, redirects, subshells, or backticks).',
    };
  }
  if (lexed.tokens.length === 0) {
    return { ok: false, error: 'Enter a command prefix (for example: "cargo check" or "cargo").' };
  }
  if (lexed.tokens.some((token) => token.isFdMerge)) {
    return { ok: false, error: 'Redirections like `2>&1` do not belong in an allowlist rule.' };
  }

  const first = lexed.tokens[0];
  if (first.hadQuotes || first.hadEscape) {
    return { ok: false, error: 'The command name cannot use quotes or escape characters.' };
  }
  if (ENV_ASSIGNMENT_RE.test(first.value)) {
    return { ok: false, error: 'Environment variable assignments (KEY=VALUE) are not valid allowlist commands.' };
  }
  if (first.value === '.' || first.value === '..') {
    return { ok: false, error: 'Dot-sourcing (`.`) is not allowed as a Shell List rule.' };
  }
  if (first.value.startsWith('\\') && !first.value.startsWith('\\\\')) {
    return { ok: false, error: 'Leading backslash escapes (e.g. `\\cmd`) are not allowed as a Shell List rule.' };
  }
  if (hasParentTraversal(first.value)) {
    return { ok: false, error: 'Parent directory traversal (`..`) is not allowed in a command rule.' };
  }

  const normalized = lexed.tokens.map((token) => token.raw).join(' ');
  return { ok: true, normalized, tokens: lexed.tokens };
}

export function shellListRuleDedupeKey(rawOrNormalized: string): string {
  const validated = validateShellListRule(rawOrNormalized);
  if (!validated.ok) return rawOrNormalized.replace(/\s+/g, ' ').trim().toLowerCase();
  return validated.tokens
    .map((token, idx) => {
      if (idx === 0) {
        const val = hasPathOrDriveSeparator(token.value)
          ? normalizeExplicitCommandPath(token.value)
          : token.value;
        return val.toLowerCase();
      }
      return token.value;
    })
    .join('\0');
}

export function isBroadShellListRule(command: string): boolean {
  const validated = validateShellListRule(command);
  return validated.ok && validated.tokens.length === 1;
}

export function sanitizeSessionShellListConfig(input: unknown): SessionShellListConfig {
  if (!input || typeof input !== 'object') {
    return defaultSessionShellListConfig();
  }
  const raw = input as Partial<SessionShellListConfig>;
  const enabled = raw.enabled === true;
  const entries: ShellListEntry[] = [];
  const seenKeys = new Set<string>();
  const seenIds = new Set<string>();

  if (Array.isArray(raw.entries)) {
    for (const item of raw.entries) {
      if (entries.length >= SHELL_LIST_MAX_ENTRIES) break;
      if (!item || typeof item !== 'object') continue;
      const entry = item as Partial<ShellListEntry>;
      if (typeof entry.command !== 'string') continue;
      const validated = validateShellListRule(entry.command);
      if (!validated.ok) continue;
      const dedupeKey = shellListRuleDedupeKey(validated.normalized);
      if (!dedupeKey || seenKeys.has(dedupeKey)) continue;
      seenKeys.add(dedupeKey);

      let id =
        typeof entry.id === 'string' && entry.id.trim()
          ? entry.id.trim()
          : `sh_${entries.length + 1}`;
      if (seenIds.has(id)) {
        id = `${id}_${entries.length + 1}`;
      }
      seenIds.add(id);

      entries.push({
        id,
        command: validated.normalized,
        enabled: typeof entry.enabled === 'boolean' ? entry.enabled : true,
        createdAt:
          typeof entry.createdAt === 'number' && Number.isFinite(entry.createdAt)
            ? entry.createdAt
            : Date.now(),
      });
    }
  }

  return { enabled, entries };
}

function matchesBinaryToken(cmdToken: ParsedShellToken, ruleToken: ParsedShellToken): boolean {
  if (cmdToken.isFdMerge || cmdToken.hadQuotes || cmdToken.hadEscape) return false;
  const cmdVal = cmdToken.value;
  const ruleVal = ruleToken.value;
  if (!cmdVal || !ruleVal) return false;

  if (hasPathOrDriveSeparator(ruleVal)) {
    if (hasParentTraversal(cmdVal)) return false;
    return normalizeExplicitCommandPath(cmdVal).toLowerCase() === normalizeExplicitCommandPath(ruleVal).toLowerCase();
  }

  // Rule is a bare binary name (e.g. "cargo"): reject any path prefix like "./cargo" or "/tmp/cargo".
  if (hasPathOrDriveSeparator(cmdVal)) return false;

  const cmdLow = cmdVal.toLowerCase();
  const ruleLow = ruleVal.toLowerCase();
  if (cmdLow === ruleLow) return true;
  if (!ruleLow.includes('.') && cmdLow === `${ruleLow}.exe`) return true;
  return false;
}

function matchesRuleTokens(cmdTokens: ParsedShellToken[], ruleTokens: ParsedShellToken[]): boolean {
  if (cmdTokens.length < ruleTokens.length) return false;
  if (!matchesBinaryToken(cmdTokens[0], ruleTokens[0])) return false;

  for (let i = 1; i < ruleTokens.length; i += 1) {
    const cmdTok = cmdTokens[i];
    const ruleTok = ruleTokens[i];
    if (cmdTok.isFdMerge) return false;
    if (!ruleTok.hadQuotes && (cmdTok.hadQuotes || cmdTok.hadEscape)) return false;
    if (cmdTok.value !== ruleTok.value) return false;
  }

  return true;
}

/**
 * Evaluates a shell command line against a session's Shell List policy.
 * - When `config.enabled` is false: passes (`enforced: false`).
 * - When `config.enabled` is true:
 *   - Strictly rejects chaining, pipes, redirects (except trailing `2>&1`), substitutions,
 *     subshells/groups, backticks, control chars, unbalanced quotes, and prefix obfuscation.
 *   - Matches command prefix against enabled entries (e.g. `"cargo check"` matches `cargo check ...`,
 *     `"cargo"` matches all `cargo ...` subcommands).
 */
export function evaluateShellListCommand(
  commandLine: string,
  config: SessionShellListConfig,
  options?: { shellKind?: ShellKind },
): ShellListEvaluation {
  if (!config.enabled) {
    return { allowed: true, enforced: false };
  }

  const lexed = lexShellListCommand(commandLine, options?.shellKind);
  if (!lexed.ok) {
    return {
      allowed: false,
      enforced: true,
      reason: lexed.reason,
      detail: lexed.detail,
    };
  }

  const cmdTokens = lexed.tokens;
  if (cmdTokens.length === 0) {
    return {
      allowed: false,
      enforced: true,
      reason: 'empty_command',
      detail: 'Empty shell command.',
    };
  }

  const first = cmdTokens[0];
  if (first.hadQuotes || first.hadEscape) {
    return {
      allowed: false,
      enforced: true,
      reason: 'obfuscated_prefix',
      detail: 'Quoted or escaped command binary names are blocked while Shell List is active.',
    };
  }
  if (ENV_ASSIGNMENT_RE.test(first.value)) {
    return {
      allowed: false,
      enforced: true,
      reason: 'obfuscated_prefix',
      detail: 'Inline environment variable prefixes (`KEY=VALUE cmd`) are blocked while Shell List is active.',
    };
  }
  if (first.value === '.') {
    return {
      allowed: false,
      enforced: true,
      reason: 'obfuscated_prefix',
      detail: 'Dot-sourcing (`.`) is blocked while Shell List is active.',
    };
  }

  const activeEntries = config.entries.filter((entry) => entry.enabled);
  if (activeEntries.length === 0) {
    return {
      allowed: false,
      enforced: true,
      reason: 'empty_allowlist',
      detail: 'Shell List is enabled for this session with no allowed commands configured.',
      tokens: cmdTokens.map((t) => t.value),
    };
  }

  for (const entry of activeEntries) {
    const parsedRule = validateShellListRule(entry.command);
    if (!parsedRule.ok) continue;
    if (matchesRuleTokens(cmdTokens, parsedRule.tokens)) {
      return {
        allowed: true,
        enforced: true,
        matchedEntry: entry,
        tokens: cmdTokens.map((t) => t.value),
      };
    }
  }

  return {
    allowed: false,
    enforced: true,
    reason: 'not_in_allowlist',
    detail: `Command "${commandLine.trim().slice(0, 140)}" does not match any allowed command prefix in this session's Shell List.`,
    tokens: cmdTokens.map((t) => t.value),
  };
}
