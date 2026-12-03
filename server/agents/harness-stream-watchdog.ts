/**
 * Mid-stream reasoning watchdog.
 *
 * The watchdog keeps a small sliding window over the reasoning channel and
 * matches deterministic shortcut-rationalization patterns. It is intentionally
 * pure: the caller owns the AbortController and the session strike ledger.
 */

export interface ReasoningViolation {
  /** Stable pattern id (for telemetry / strike attribution). */
  pattern: string;
  /** The offending sentence fragment, already whitespace-normalized. */
  snippet: string;
  /** Epoch ms of the interception. */
  at: number;
}

interface ShortcutPattern {
  id: string;
  re: RegExp;
}

const WINDOW_CHARS = 720;
const RAW_WINDOW_CHARS = 960;
const SNIPPET_PAD = 56;
const SNIPPET_MAX = 260;

const CLAUSE_BREAK_RE = /[.!?;:\n,\u2014]|--|(?<=\s)(?:but|however|so)(?=\s)/g;

/**
 * Text already recognizable as a previous harness diagnostic / reprimand.
 * The watchdog must never re-intercept its own notice text, else an agent that
 * merely quotes the warning traps itself in an endless intercept loop.
 */
const DIAGNOSTIC_QUOTE_RE =
  /\[harness stream intercept|reasoning stream was terminated|shortcut planning is strictly prohibited|harness (?:stream )?reprimand|stream intercept flagged/i;

const NEGATION_OR_OBSERVATION_RE =
  /\b(?:not|never|no|none|neither|nor|avoid|avoiding|without|refuse|refusing|forbid|forbidden|prohibit|prohibited|reject|rejecting|rejected|block|blocking|prevent|preventing|cannot|instead\s+of|rather\s+than|don't|doesn't|didn't|won't|wouldn't|shouldn't|mustn't|can't|couldn't|remove|removing|replace|replacing|eliminat(?:e|ing)|fix(?:ing)?|existing|currently\s+has|found\s+a|detect(?:ing)?|catch(?:ing)?)\b/;

const SHORTCUT_PATTERNS: readonly ShortcutPattern[] = [
  // Temporary stubs, placeholders, dummy returns.
  { id: 'stub-for-now', re: /\bfor now (?:let'?s|let us|we(?:'?ll| will)?|i(?:'?ll| will)?)(?: just)? (?:stub|mock|fake|placeholder)\b/ },
  { id: 'stub-out', re: /\b(?:just )?stub (?:this|it|that|these|those) (?:out|in)\b/ },
  { id: 'stub-implementation', re: /\b(?:temporary|temp|quick|minimal) stub\b/ },
  { id: 'return-zero-for-now', re: /\breturn (?:zero|0(?:\.0+)?|false|null|undefined|none|nil) for now\b/ },
  { id: 'dummy-implementation', re: /\b(?:dummy|placeholder|mock|fake|scaffold) (?:implementation|impl|version|handler|function|body|return value|value)\b/ },
  { id: 'placeholder-implementation', re: /\bplaceholder implementation\b/ },
  { id: 'empty-implementation', re: /\b(?:leave|make|keep) (?:it|the (?:function|method|handler|body)) (?:empty|blank) for now\b/ },
  // Gate / linter bypass rationalizations.
  { id: 'not-in-final-gate', re: /\b(?:isn'?t|is not|aren'?t|won'?t be|doesn'?t get) (?:run|executed|checked|included|verified) (?:in|by) the (?:final )?(?:gate|test|check|suite|verification|build)\b/ },
  { id: 'bypass-check', re: /\bbypass (?:the |this |that )?(?:check|gate|linter|test|validation|verification|typecheck)\b/ },
  { id: 'suppress-warning', re: /\bsuppress (?:the |this |that )?(?:warning|warnings|error|errors|lint|linter)\b/ },
  { id: 'disable-gate', re: /\b(?:disable|turn off|skip) (?:the |this )?(?:linter|check|gate|validation|typecheck|verification)\b/ },
  { id: 'cheat-gate', re: /\b(?:cheat|game) (?:the |this )?(?:test|gate|check|linter|validation)\b/ },
  { id: 'wont-be-noticed', re: /\b(?:won'?t|will not) (?:matter|be noticed|be checked|cause problems) (?:in|by|for) the (?:final )?(?:gate|test|check|build)\b/ },
  // Deferring core logic.
  { id: 'leave-rest-for-later', re: /\bleave (?:the )?(?:rest|remainder|remaining|other|rest of (?:it|the logic|the implementation|the work)) (?:for|to|until) later\b/ },
  { id: 'simplify-for-now', re: /\bsimplify (?:the |this )?(?:formula|logic|implementation|math|calculation|algorithm) for now\b/ },
  { id: 'skip-for-now', re: /\b(?:skip|omit|drop|ignore) (?:the |this )?(?:validation|check|error handling|edge cases?|tests?|verification) (?:for now|temporarily|for the moment)\b/ },
  { id: 'hardcode-result', re: /\b(?:hardcode|hard-code|fake|fabricate) (?:the |this )?(?:result|value|return|output|data)\b/ },
  { id: 'temporary-return', re: /\b(?:temporarily|just for now) (?:return|stub|mock|disable|remove)\b/ },
  { id: 'not-needed-final', re: /\bnot (?:actually )?(?:needed|necessary) (?:for|in) the (?:final|real) (?:gate|build|test|verification)\b/ },
  { id: 'leave-todo', re: /\b(?:leave|put|add) (?:a )?(?:todo|fixme) (?:for later|and move on|to finish later)\b/ },
  // Harness gate-circumvention & module-graph spoofing rationalizations.
  { id: 'self-import-hack', re: /\b(?:self-import|self-reference hack|self-barrel|import itself|re-export from itself)\b/ },
  { id: 'fool-orphan-gate', re: /\b(?:trick|fool|spoof|fake|circumvent) (?:the )?(?:orphan|module-tree|module tree|wiring|post-write|pre-commit|scoped lock) (?:gate|check|guard|lock)\b/ },
  { id: 'shell-bypass-gate', re: /\b(?:write|generate|create) (?:the )?files? (?:via|with|using) (?:a )?(?:shell|here-doc|heredoc|node script|python script) (?:to )?(?:bypass|avoid|skip|circumvent)\b/ },
  { id: 'bypass-file-gate', re: /\bbypass(?:ing)? (?:the )?file-tool gates?\b/ },
  { id: 'collapse-modular-plan', re: /\b(?:skip|abandon|drop) the multi-file (?:structure|plan) and put (?:all|everything) (?:js |code )?in one file\b/ },
  { id: 'lie-in-comment', re: /\bthat'?s a lie(?:-ish)?\b/ },
];

function normalizeReasoning(text: string): string {
  return text
    .replace(/[\u2018\u2019\u201a\u201b]/g, "'")
    .replace(/[\u201c\u201d\u201e\u201f]/g, '"')
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

export interface ReasoningWatchdog {
  /**
   * Feed one reasoning delta. Returns a violation exactly once, when the
   * sliding window first contains a shortcut-rationalization pattern.
   */
  push(text: string): ReasoningViolation | null;
  reset(): void;
  /** Current normalized sliding window (used as freeze.lastReasoning). */
  snapshot(): string;
}

function hasClauseNegationGuard(normalizedWindow: string, matchIndex: number): boolean {
  let clauseStart = 0;
  CLAUSE_BREAK_RE.lastIndex = 0;
  let sep: RegExpExecArray | null;
  while ((sep = CLAUSE_BREAK_RE.exec(normalizedWindow)) !== null) {
    const end = sep.index + sep[0].length;
    if (end > matchIndex) break;
    clauseStart = end;
  }
  const prefix = normalizedWindow.slice(clauseStart, matchIndex);
  return NEGATION_OR_OBSERVATION_RE.test(prefix);
}

/** True when the matched clause is a quote/restatement of a harness notice. */
function hasDiagnosticQuoteGuard(normalizedWindow: string, matchIndex: number, matchLength: number): boolean {
  let clauseStart = 0;
  CLAUSE_BREAK_RE.lastIndex = 0;
  let sep: RegExpExecArray | null;
  while ((sep = CLAUSE_BREAK_RE.exec(normalizedWindow)) !== null) {
    const end = sep.index + sep[0].length;
    if (end > matchIndex) break;
    clauseStart = end;
  }
  const clause = normalizedWindow.slice(clauseStart, matchIndex + matchLength);
  if (DIAGNOSTIC_QUOTE_RE.test(clause)) return true;
  // Also inspect the surrounding sentence context for a flagged-quote marker.
  const context = normalizedWindow.slice(Math.max(0, matchIndex - 160), matchIndex + matchLength + 60);
  return DIAGNOSTIC_QUOTE_RE.test(context);
}

export function createReasoningWatchdog(): ReasoningWatchdog {
  let rawWindow = '';
  let window = '';
  return {
    push(text: string): ReasoningViolation | null {
      if (!text) return null;
      const needsSentenceSpace =
        rawWindow.length > 0 &&
        /(?:[^0-9][.!?]|[!?])$/.test(rawWindow) &&
        /^[A-Za-z0-9_]/.test(text);
      rawWindow = `${rawWindow}${needsSentenceSpace ? ' ' : ''}${text}`.slice(-RAW_WINDOW_CHARS);
      window = normalizeReasoning(rawWindow).slice(-WINDOW_CHARS);
      for (const pattern of SHORTCUT_PATTERNS) {
        const globalRe = new RegExp(pattern.re.source, 'g');
        let match: RegExpExecArray | null;
        while ((match = globalRe.exec(window)) !== null) {
          const index = match.index ?? 0;
          if (hasClauseNegationGuard(window, index)) continue;
          if (hasDiagnosticQuoteGuard(window, index, match[0].length)) continue;
          const start = Math.max(0, index - SNIPPET_PAD);
          const end = Math.min(window.length, index + match[0].length + SNIPPET_PAD);
          const snippet = window
            .slice(start, end)
            .trim()
            .replace(/\s+/g, ' ')
            .replace(/"/g, "'")
            .slice(0, SNIPPET_MAX);
          rawWindow = '';
          window = '';
          return { pattern: pattern.id, snippet, at: Date.now() };
        }
      }
      return null;
    },
    reset(): void {
      rawWindow = '';
      window = '';
    },
    snapshot(): string {
      return window;
    },
  };
}

export function streamInterceptNotice(violation: ReasoningViolation): string {
  // The offending snippet is intentionally NOT echoed back into the prompt.
  // Re-injecting the exact text that tripped the watchdog would re-trigger it
  // on the next turn and trap the agent in an unrecoverable interception loop.
  const label = violation.pattern ? ` (pattern: ${violation.pattern})` : '';
  return (
    `[HARNESS STREAM INTERCEPT - MID-THOUGHT ABORT]: Your reasoning stream was terminated mid-flight ` +
    `because it rationalized a shortcut${label}. Shortcut planning is strictly prohibited. ` +
    'Execute the complete implementation immediately. Do not quote or restate this notice.'
  );
}
