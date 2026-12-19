import { closeSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import path from 'node:path';
import type { HarnessToolResult, AgentToolContext } from './shared.js';
import {
  str, num, bool,
  compilePattern, globToRegExp,
  requireWorkspace, resolveWithPermission,
} from './shared.js';
import { walkFiles } from './list.js';
import { recordReadRanges, withBatchedReadPersistence } from '../read-policy.js';
import { sha256 } from '../edit-diagnostics.js';
import { enclosingSymbolSpan } from '../ts-ast.js';
import { foldContent, type FoldBlock } from '../fold.js';

const DEFAULT_MAX_MATCHES = 1_000;
const BINARY_PROBE_BYTES = 8_192;
const PROBE_HIT_CAP = 50;
const EXACT_REMAINING_FILE_THRESHOLD = 250;
const TS_AST_PER_FILE_HIT_THRESHOLD = 25;

const TS_JS_EXT_RE = /\.(ts|tsx|js|jsx|mts|cts|mjs|cjs)$/i;
const CONTROL_BLOCK_SIG_RE = /^(?:if|else\b|for|while|loop|match|switch|try|catch|finally|with|do|unsafe|select|case|default)\b/;

const GENERIC_KEYWORDS = new Set([
  'done', 'error', 'finish', 'end', 'start', 'stop', 'run', 'ok', 'test',
  'event', 'state', 'type', 'data', 'file', 'name', 'value', 'key', 'main',
  'init', 'load', 'save', 'open', 'close', 'next', 'change', 'update',
]);

const ARG_ALIASES: Record<string, string> = {
  // Unified Target aliases (in-file, in-folder, cross-file, cross-folder)
  subpath: 'target',
  path: 'target',
  file: 'target',
  dir: 'target',
  directory: 'target',
  folder: 'target',
  subpaths: 'targets',
  paths: 'targets',
  files: 'targets',
  dirs: 'targets',
  directories: 'targets',
  folders: 'targets',
  // Pattern aliases
  query: 'pattern',
  regex: 'pattern',
  regexes: 'patterns',
  queries: 'patterns',
  // Limits & pagination
  max_results: 'maxMatches',
  maxResults: 'maxMatches',
  max_matches: 'maxMatches',
  max_count: 'maxMatches',
  maxCount: 'maxMatches',
  max_files: 'maxFiles',
  max_depth: 'maxDepth',
  max_chars: 'maxChars',
  continue_from: 'continueFrom',
  // Classic grep flags
  case_sensitive: 'caseSensitive',
  fixed_strings: 'fixedStrings',
  literal: 'fixedStrings',
  fixed: 'fixedStrings',
  whole_word: 'word',
  wholeWord: 'word',
  word_match: 'word',
  wordMatch: 'word',
  word_regexp: 'word',
  wordRegexp: 'word',
  line_regexp: 'lineRegexp',
  exact_line: 'lineRegexp',
  exactLine: 'lineRegexp',
  invert_match: 'invertMatch',
  invert: 'invertMatch',
  only_matching: 'onlyMatching',
  only: 'onlyMatching',
  before_context: 'beforeContext',
  before: 'beforeContext',
  after_context: 'afterContext',
  after: 'afterContext',
  whole_lines: 'wholeLines',
  exclude_glob: 'excludeGlob',
  exclude: 'excludeGlob',
  exclude_globs: 'excludeGlobs',
  include_ignored: 'includeIgnored',
  no_ignore: 'includeIgnored',
  noIgnore: 'includeIgnored',
  all_files: 'includeIgnored',
  allFiles: 'includeIgnored',
  expand_function: 'expandFunction',
  full_function: 'expandFunction',
  fullFunction: 'expandFunction',
  read_function: 'expandFunction',
  readFunction: 'expandFunction',
};

const ALLOWED_ARGS = new Set([
  'target', 'targets',
  'pattern', 'patterns',
  'glob', 'globs', 'excludeGlob', 'excludeGlobs',
  'caseSensitive', 'fixedStrings', 'word', 'lineRegexp', 'invertMatch', 'onlyMatching',
  'maxMatches', 'maxFiles', 'maxDepth', 'maxChars',
  'context', 'beforeContext', 'afterContext', 'wholeLines', 'expandFunction', 'enclosing',
  'includeIgnored', 'sort', 'mode', 'continueFrom',
]);

type TargetKind = 'file' | 'folder' | 'cross-file' | 'cross-folder' | 'cross-target';

interface TargetSummary {
  kind: TargetKind;
  label: string;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildEffectivePatternSource(
  source: string,
  fixedStrings: boolean,
  word: boolean,
  lineRegexp: boolean,
): string {
  const base = fixedStrings ? escapeRegExp(source) : source;
  if (lineRegexp) return `^(?:${base})$`;
  if (word) return `(?<![A-Za-z0-9_$])(?:${base})(?![A-Za-z0-9_$])`;
  return base;
}

function compileEffectiveRegex(
  source: string,
  fixedStrings: boolean,
  word: boolean,
  lineRegexp: boolean,
  caseSensitive: boolean,
): RegExp {
  const effective = buildEffectivePatternSource(source, fixedStrings, word, lineRegexp);
  if (fixedStrings) {
    return new RegExp(effective, caseSensitive ? '' : 'i');
  }
  return compilePattern(effective, caseSensitive);
}

function isBinaryBufferProbe(absolute: string, size: number): boolean {
  const probeLen = Math.min(size, BINARY_PROBE_BYTES);
  if (probeLen <= 0) return false;
  let fd: number | null = null;
  try {
    fd = openSync(absolute, 'r');
    const buf = Buffer.allocUnsafe(probeLen);
    const bytesRead = readSync(fd, buf, 0, probeLen, 0);
    return buf.subarray(0, bytesRead).includes(0);
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { }
    }
  }
}

function splitTopLevelAlternatives(source: string): string[] {
  const parts: string[] = [];
  let current = '';
  let depth = 0;
  let inClass = false;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '\\' && i + 1 < source.length) {
      current += ch + source[i + 1];
      i += 1;
      continue;
    }
    if (inClass) {
      if (ch === ']') inClass = false;
      current += ch;
      continue;
    }
    if (ch === '[') {
      inClass = true;
      current += ch;
      continue;
    }
    if (ch === '(') {
      depth += 1;
      current += ch;
      continue;
    }
    if (ch === ')' && depth > 0) {
      depth -= 1;
      current += ch;
      continue;
    }
    if (ch === '|' && depth === 0) {
      if (current.trim()) parts.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

function mergeRanges(ranges: ReadonlyArray<{ from: number; to: number }>): Array<{ from: number; to: number }> {
  if (ranges.length <= 1) return ranges.map((r) => ({ from: r.from, to: r.to }));
  const sorted = [...ranges].sort((a, b) => a.from - b.from || a.to - b.to);
  const merged: Array<{ from: number; to: number }> = [{ from: sorted[0].from, to: sorted[0].to }];
  for (let i = 1; i < sorted.length; i += 1) {
    const curr = sorted[i];
    const prev = merged[merged.length - 1];
    if (curr.from <= prev.to + 1) {
      if (curr.to > prev.to) prev.to = curr.to;
    } else {
      merged.push({ from: curr.from, to: curr.to });
    }
  }
  return merged;
}

function foldEnclosingSpan(
  blocks: readonly FoldBlock[],
  lineNo: number,
): { breadcrumb: string; from: number; to: number } | null {
  let bestDecl: { breadcrumb: string; from: number; to: number } | null = null;
  let bestAny: { breadcrumb: string; from: number; to: number } | null = null;

  const visit = (list: readonly FoldBlock[], parents: string[]): void => {
    for (const block of list) {
      if (lineNo < block.from || lineNo > block.to) continue;
      const sig = block.signature.replace(/\s+/g, ' ').trim();
      const shortSig = sig.length > 72 ? `${sig.slice(0, 72)}…` : sig;
      const isControl = CONTROL_BLOCK_SIG_RE.test(sig);
      const nextParents = shortSig && !isControl ? [...parents, shortSig] : parents;
      const candidate = {
        breadcrumb: (nextParents.length > 0 ? nextParents : [shortSig || 'block']).join(' › '),
        from: block.from,
        to: block.to,
      };
      bestAny = candidate;
      if (!isControl && shortSig) {
        bestDecl = candidate;
      }
      if (block.children.length > 0) {
        visit(block.children, nextParents);
      }
    }
  };

  visit(blocks, []);
  return bestDecl ?? bestAny;
}

function normalizeArgs(raw: Record<string, unknown>): {
  args: Record<string, unknown>;
  unknown: string[];
  aliasesUsed: string[];
} {
  const args: Record<string, unknown> = {};
  const unknown: string[] = [];
  const aliasesUsed: string[] = [];
  for (const [key, value] of Object.entries(raw)) {
    const canonical = ARG_ALIASES[key] ?? key;
    if (!ALLOWED_ARGS.has(canonical)) {
      unknown.push(key);
      continue;
    }
    if (ARG_ALIASES[key] && !aliasesUsed.includes(key)) aliasesUsed.push(key);
    if (args[canonical] === undefined) {
      args[canonical] = value;
    } else if ((canonical === 'target' || canonical === 'targets') && value !== undefined) {
      const prev = Array.isArray(args[canonical]) ? (args[canonical] as unknown[]) : [args[canonical]];
      const next = Array.isArray(value) ? value : [value];
      args[canonical] = [...prev, ...next];
    }
  }
  return { args, unknown, aliasesUsed };
}

function collectTargets(single: unknown, multi: unknown): string[] {
  const out: string[] = [];
  const push = (val: unknown): void => {
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (trimmed && !out.includes(trimmed)) out.push(trimmed);
    } else if (Array.isArray(val)) {
      for (const item of val) push(item);
    }
  };
  push(single);
  push(multi);
  return out;
}

function collectGlobs(single: unknown, multi: unknown): string[] {
  const out: string[] = [];
  const push = (val: unknown): void => {
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (trimmed && !out.includes(trimmed)) out.push(trimmed);
    } else if (Array.isArray(val)) {
      for (const item of val) push(item);
    }
  };
  push(single);
  push(multi);
  return out;
}

function suggestPaths(input: string, ctx?: AgentToolContext): string[] {
  let root: string;
  try { root = requireWorkspace(ctx).root; } catch { return []; }
  const basename = path.basename(input).toLowerCase();
  if (!basename) return [];
  try {
    const walked = walkFiles(root);
    return walked.files
      .filter((f) => {
        const fb = path.basename(f).toLowerCase();
        return fb === basename || (basename.length >= 4 && fb.includes(basename.slice(0, 4)));
      })
      .slice(0, 5);
  } catch {
    return [];
  }
}

function classifyTarget(
  roots: ReadonlyArray<{ relative: string }>,
  explicitFiles: ReadonlyArray<{ displayPath: string }>,
  rawTargets: readonly string[],
): TargetSummary {
  const nDirs = roots.length;
  const nFiles = explicitFiles.length;
  if (nDirs === 0 && nFiles === 1) {
    return { kind: 'file', label: `file (${explicitFiles[0].displayPath})` };
  }
  if (nDirs === 0 && nFiles > 1) {
    return { kind: 'cross-file', label: `cross-file (${nFiles} files)` };
  }
  if (nDirs === 1 && nFiles === 0) {
    const dirLabel = rawTargets.length === 0 || roots[0].relative === '.' ? 'workspace root' : roots[0].relative.replace(/\\/g, '/');
    return { kind: 'folder', label: `folder (${dirLabel})` };
  }
  if (nDirs > 1 && nFiles === 0) {
    const names = roots.slice(0, 4).map((r) => r.relative.replace(/\\/g, '/')).join(', ');
    return { kind: 'cross-folder', label: `cross-folder (${nDirs} folders: ${names}${nDirs > 4 ? ', …' : ''})` };
  }
  return { kind: 'cross-target', label: `cross-target (${nDirs} folder(s), ${nFiles} file(s))` };
}

function extractLineMatches(line: string, regexes: ReadonlyArray<{ re: RegExp }>): string[] {
  const found: string[] = [];
  for (const { re } of regexes) {
    const flags = re.flags.includes('g') ? re.flags : `${re.flags}g`;
    const g = new RegExp(re.source, flags);
    let m: RegExpExecArray | null;
    while ((m = g.exec(line)) !== null) {
      found.push(m[0]);
      if (m[0].length === 0) g.lastIndex += 1;
    }
  }
  return found;
}

export async function grepTool(rawArgs: Record<string, unknown>, ctx: AgentToolContext): Promise<HarnessToolResult> {
  const { args, unknown, aliasesUsed } = normalizeArgs(rawArgs);
  if (unknown.length > 0) {
    return {
      ok: false,
      isError: true,
      text: `grep: unknown argument(s): ${unknown.join(', ')}. Accepted: target(s), pattern(s), glob(s), excludeGlob(s), caseSensitive, fixedStrings, word, lineRegexp, invertMatch, onlyMatching, maxMatches, maxFiles, maxDepth, context, beforeContext, afterContext, wholeLines, expandFunction, enclosing, includeIgnored, mode, sort, continueFrom.`,
    };
  }

  const rawPattern = str(args, 'pattern');
  const rawPatterns = Array.isArray(args.patterns)
    ? args.patterns.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
    : [];
  const patterns = rawPatterns.length > 0 ? rawPatterns : rawPattern ? [rawPattern] : [];
  if (patterns.length === 0) {
    return {
      ok: false,
      isError: true,
      text: 'grep needs a "pattern" (regular expression or fixed string) or a "patterns" array.',
    };
  }

  const rawMode = str(args, 'mode').trim().toLowerCase();
  const mode: 'matches' | 'count' | 'files' | 'files_without_match' =
    rawMode === 'count'
      ? 'count'
      : rawMode === 'files' || rawMode === 'files_with_matches'
        ? 'files'
        : rawMode === 'files_without_match' || rawMode === 'fileswithoutmatch'
          ? 'files_without_match'
          : 'matches';

  // Default hardcoded cap is 1,000 matches; model can freely override maxMatches
  // to ANY positive number (no upper ceiling, no character limit) or 0 / "all" for unlimited.
  let maxResults = DEFAULT_MAX_MATCHES;
  if (typeof args.maxMatches === 'string' && args.maxMatches.trim().toLowerCase() === 'all') {
    maxResults = Number.POSITIVE_INFINITY;
  } else {
    const requestedMatches = num(args, 'maxMatches');
    if (requestedMatches !== undefined) {
      if (requestedMatches < 0) {
        return {
          ok: false,
          isError: true,
          text: 'grep: "maxMatches" must be >= 1 (or 0 / "all" for unlimited).',
        };
      }
      maxResults = requestedMatches === 0 ? Number.POSITIVE_INFINITY : Math.trunc(requestedMatches);
    }
  }

  const requestedFiles = num(args, 'maxFiles');
  if (requestedFiles !== undefined && requestedFiles < 0) {
    return { ok: false, isError: true, text: 'grep: "maxFiles" must be >= 1 (or 0 for unlimited).' };
  }
  const maxFilesCap =
    requestedFiles !== undefined && requestedFiles > 0
      ? Math.trunc(requestedFiles)
      : Number.POSITIVE_INFINITY;

  const requestedDepth = num(args, 'maxDepth');
  const maxDepth =
    requestedDepth !== undefined && requestedDepth >= 0
      ? Math.trunc(requestedDepth)
      : Number.POSITIVE_INFINITY;

  const caseSensitive = bool(args, 'caseSensitive');
  const fixedStrings = bool(args, 'fixedStrings');
  const word = bool(args, 'word');
  const lineRegexp = bool(args, 'lineRegexp');
  const invertMatch = bool(args, 'invertMatch');
  const onlyMatching = bool(args, 'onlyMatching') && !invertMatch;
  const multiPattern = patterns.length > 1 && !invertMatch;

  const regexes: Array<{ source: string; re: RegExp }> = [];
  for (const source of patterns) {
    try {
      regexes.push({
        source,
        re: compileEffectiveRegex(source, fixedStrings, word, lineRegexp, caseSensitive),
      });
    } catch (error) {
      return {
        ok: false,
        isError: true,
        text: `Invalid pattern /${source}/: ${error instanceof Error ? error.message : 'compile failed'}.`,
      };
    }
  }

  const globList = collectGlobs(args.glob, args.globs);
  const globRes = globList.map((entry) => globToRegExp(entry));
  const excludeList = collectGlobs(args.excludeGlob, args.excludeGlobs);
  const excludeRes = excludeList.map((entry) => globToRegExp(entry));

  // Target resolution: in-file, in-folder, cross-file, cross-folder (or mixed)
  const rawTargets = collectTargets(args.target, args.targets);
  const roots: Array<{ absolute: string; relative: string }> = [];
  const explicitFiles: Array<{ displayPath: string; absolute: string }> = [];
  for (const rawTarget of rawTargets) {
    const resolved = await resolveWithPermission('grep', rawTarget, ctx);
    let stats;
    try {
      stats = statSync(resolved.absolute);
    } catch {
      const candidates = suggestPaths(rawTarget, ctx);
      return {
        ok: false,
        isError: true,
        text: `target "${rawTarget}" not found${candidates.length ? ` — did you mean: ${candidates.slice(0, 4).join(', ')}?` : ''}.`,
      };
    }
    if (stats.isFile()) {
      explicitFiles.push({ displayPath: resolved.relative.replace(/\\/g, '/'), absolute: resolved.absolute });
    } else {
      roots.push({ absolute: resolved.absolute, relative: resolved.relative });
    }
  }
  if (roots.length === 0 && explicitFiles.length === 0) {
    roots.push({ absolute: requireWorkspace(ctx).root, relative: '.' });
  }

  const targetInfo = classifyTarget(roots, explicitFiles, rawTargets);

  const baseCtx = Math.max(Math.trunc(num(args, 'context') ?? 0), 0);
  const beforeCtx = Math.max(Math.trunc(num(args, 'beforeContext') ?? baseCtx), 0);
  const afterCtx = Math.max(Math.trunc(num(args, 'afterContext') ?? baseCtx), 0);
  const wholeLines = bool(args, 'wholeLines');
  const expandFunction = bool(args, 'expandFunction');
  const rendersMatchLines = mode === 'matches' || mode === 'count';
  const receiptMode =
    rendersMatchLines && !onlyMatching && (beforeCtx > 0 || afterCtx > 0 || wholeLines || expandFunction);
  const density = str(args, 'sort').trim().toLowerCase() === 'density' && !receiptMode;
  const includeIgnored = bool(args, 'includeIgnored');

  const continueToken = str(args, 'continueFrom').trim();
  let resumeFileIdx = 0;
  let resumeLine = 0;
  if (continueToken) {
    const m = continueToken.match(/^g:(\d+):(\d+)$/);
    if (!m) {
      return {
        ok: false,
        isError: true,
        text: `Invalid continueFrom "${continueToken}" — expected the g:<fileIdx>:<lineNo> token from a previous grep footer.`,
      };
    }
    resumeFileIdx = parseInt(m[1], 10);
    resumeLine = parseInt(m[2], 10);
  }

  const fileOrder: Array<{ displayPath: string; absolute: string }> = [];
  const seenAbsolute = new Set<string>();
  const absoluteKey = (absolute: string): string =>
    path.resolve(absolute).replace(/\\/g, '/').toLowerCase();
  let totalWalkedFiles = 0;

  for (const root of roots) {
    const walked = walkFiles(root.absolute, {
      includeIgnored,
      maxDepth,
      maxFiles: Number.POSITIVE_INFINITY,
    });
    totalWalkedFiles += walked.files.length;
    const rootPosix = root.relative.replace(/\\/g, '/').replace(/\/+$/, '');
    for (const file of walked.files) {
      const filePosix = file.replace(/\\/g, '/');
      if (globRes.length > 0 && !globRes.some((re) => re.test(filePosix) || re.test(path.basename(filePosix)))) continue;
      if (excludeRes.length > 0 && excludeRes.some((re) => re.test(filePosix) || re.test(path.basename(filePosix)))) continue;
      const displayPath = !rootPosix || rootPosix === '.' ? filePosix : `${rootPosix}/${filePosix}`;
      const abs = path.join(root.absolute, file);
      const key = absoluteKey(abs);
      if (seenAbsolute.has(key)) continue;
      seenAbsolute.add(key);
      fileOrder.push({ displayPath, absolute: abs });
    }
  }

  for (const ef of explicitFiles) {
    const key = absoluteKey(ef.absolute);
    if (seenAbsolute.has(key)) continue;
    seenAbsolute.add(key);
    fileOrder.push(ef);
  }

  if (globList.length > 0 && totalWalkedFiles > 0 && fileOrder.length === 0) {
    return {
      ok: false,
      isError: true,
      errorCode: 'glob_matched_zero_files',
      text:
        `grep: glob filter ${globList.map((g) => `"${g}"`).join(', ')} matched 0 of ${totalWalkedFiles} file(s) in ${targetInfo.label}. ` +
        'Brace expansion is supported (`**/*.{ts,tsx}`); adjust the glob or target.',
    };
  }

  interface FileScan {
    fileIdx: number;
    displayPath: string;
    absolute: string;
    content: string;
    view: string[];
    mtimeMs: number;
    hits: Array<{ lineNo: number; matched: number[] }>;
    totalHits: number;
  }

  const scans: FileScan[] = [];
  const nonMatchingFiles: string[] = [];
  const matchedFiles = new Set<string>();
  const binaryNames: string[] = [];
  let scanned = 0;
  let binarySkipped = 0;
  let collectedMatches = 0;
  let exactTotalMatches = 0;
  let exactTotalComplete = true;
  let stopFileIdx = -1;
  let stopLine = 0;
  let maxStopped = false;
  let fileCapStopped = false;

  // Diagnostic probes for zero-match helpfulness (separator mismatch + related tokens)
  const probeTokens = [...new Set(
    patterns.join(' ')
      .split(/[^A-Za-z0-9]+/)
      .flatMap((w) => w.split(/(?<=[a-z0-9])(?=[A-Z])/))
      .map((w) => w.toLowerCase())
      .filter((w) => w.length >= 4 && !GENERIC_KEYWORDS.has(w)),
  )].slice(0, 4);
  const probes: Array<{ t: string; re: RegExp; count: number; capped: boolean; examples: string[] }> = [];
  if (!invertMatch) {
    for (const t of probeTokens) {
      try { probes.push({ t, re: compilePattern(t, false), count: 0, capped: false, examples: [] }); }
      catch { }
    }
  }
  const patternHasSlash = patterns.some((p) => p.includes('/') && !p.includes('\\'));
  const patternHasBackslash = patterns.some((p) => p.includes('\\') && !p.includes('/'));
  let altSeparatorHits = 0;
  const altSepRegexes: RegExp[] = [];
  if (!invertMatch && (patternHasSlash || patternHasBackslash)) {
    for (const source of patterns) {
      const swapped = patternHasSlash
        ? source.replace(/\//g, fixedStrings ? '\\' : '\\\\')
        : source.replace(/\\\\/g, '/').replace(/\\/g, '/');
      if (swapped !== source) {
        try {
          altSepRegexes.push(compileEffectiveRegex(swapped, fixedStrings, word, lineRegexp, caseSensitive));
        } catch { }
      }
    }
  }

  // Decide whether to continue scanning remaining files purely to compute exact grand total
  // after the display page (maxResults) is full.
  const wantExactCountAcrossAllFiles =
    mode === 'count' ||
    density ||
    targetInfo.kind === 'file' ||
    targetInfo.kind === 'cross-file' ||
    fileOrder.length <= EXACT_REMAINING_FILE_THRESHOLD;

  const fileCapGated = Number.isFinite(maxFilesCap);

  for (let fileIdx = resumeFileIdx; fileIdx < fileOrder.length; fileIdx += 1) {
    if (mode === 'files_without_match' && fileCapGated && nonMatchingFiles.length >= maxFilesCap) {
      stopFileIdx = fileIdx;
      stopLine = 1;
      fileCapStopped = true;
      exactTotalComplete = false;
      break;
    }
    if (mode !== 'files_without_match' && fileCapGated && matchedFiles.size >= maxFilesCap && !wantExactCountAcrossAllFiles) {
      stopFileIdx = fileIdx;
      stopLine = 1;
      fileCapStopped = true;
      exactTotalComplete = false;
      break;
    }

    const target = fileOrder[fileIdx];
    let content = '';
    let mtimeMs = 0;
    try {
      const stats = statSync(target.absolute);
      if (stats.size === 0) {
        if (mode === 'files_without_match') nonMatchingFiles.push(target.displayPath);
        continue;
      }
      if (isBinaryBufferProbe(target.absolute, stats.size)) {
        binarySkipped += 1;
        if (binaryNames.length < 6) binaryNames.push(target.displayPath);
        continue;
      }
      content = readFileSync(target.absolute, 'utf8');
      mtimeMs = stats.mtimeMs;
    } catch {
      continue;
    }
    if (content.includes('\0')) {
      binarySkipped += 1;
      if (binaryNames.length < 6) binaryNames.push(target.displayPath);
      continue;
    }
    scanned += 1;
    const lines = content.split('\n');
    const view = lines.length > 1 && lines[lines.length - 1] === '' ? lines.slice(0, -1) : lines;

    const hits: FileScan['hits'] = [];
    let fileTotalHits = 0;
    const startIdx = fileIdx === resumeFileIdx && resumeLine > 0 ? resumeLine - 1 : 0;
    const canCollectFromThisFile = !fileCapGated || matchedFiles.size < maxFilesCap;

    for (let index = startIdx; index < view.length; index += 1) {
      const line = view[index].replace(/\r$/, '');
      const matched: number[] = [];
      for (let r = 0; r < regexes.length; r += 1) {
        if (regexes[r].re.test(line)) matched.push(r);
      }
      const isHit = invertMatch ? matched.length === 0 : matched.length > 0;
      if (!isHit) {
        if (!invertMatch && exactTotalMatches === 0 && fileTotalHits === 0) {
          for (const probe of probes) {
            if (probe.capped) continue;
            if (probe.re.test(line)) {
              probe.count += 1;
              if (probe.examples.length < 3) {
                probe.examples.push(`${target.displayPath}:${index + 1}: ${line.trim().slice(0, 140)}`);
              }
              if (probe.count >= PROBE_HIT_CAP) probe.capped = true;
            }
          }
          if (altSepRegexes.length > 0 && altSeparatorHits < 5) {
            if (altSepRegexes.some((re) => re.test(line))) altSeparatorHits += 1;
          }
        }
        continue;
      }

      fileTotalHits += 1;
      if (mode === 'files_without_match') {
        break;
      }
      if (mode === 'files') {
        // Keep counting exact hits per file only if small; for files mode 1 hit is enough to match file
        if (hits.length === 0) hits.push({ lineNo: index + 1, matched });
        continue;
      }
      if (canCollectFromThisFile && (density || collectedMatches + hits.length < maxResults)) {
        hits.push({ lineNo: index + 1, matched });
      } else if (!maxStopped && !fileCapStopped) {
        if (!canCollectFromThisFile) {
          stopFileIdx = fileIdx;
          stopLine = 1;
          fileCapStopped = true;
        } else {
          stopFileIdx = fileIdx;
          stopLine = index + 1;
          maxStopped = true;
        }
      }
    }

    if (mode === 'files_without_match') {
      if (fileTotalHits === 0) {
        nonMatchingFiles.push(target.displayPath);
      }
      continue;
    }

    if (fileTotalHits > 0) {
      matchedFiles.add(target.displayPath);
      exactTotalMatches += fileTotalHits;
      if (hits.length > 0 || mode === 'count' || mode === 'files') {
        collectedMatches += hits.length;
        scans.push({
          fileIdx,
          displayPath: target.displayPath,
          absolute: target.absolute,
          content,
          view,
          mtimeMs,
          hits,
          totalHits: fileTotalHits,
        });
      }
    }

    if ((maxStopped || fileCapStopped) && !wantExactCountAcrossAllFiles) {
      if (fileIdx < fileOrder.length - 1) exactTotalComplete = false;
      break;
    }
  }

  // Handle files_without_match (-L) immediately
  if (mode === 'files_without_match') {
    if (nonMatchingFiles.length === 0) {
      return {
        ok: true,
        isError: false,
        text: `All ${scanned} scanned file(s) matched /${patterns.join('/, /')}/ — target: ${targetInfo.label}.`,
      };
    }
    const notes: string[] = [`target: ${targetInfo.label}`];
    if (fileCapStopped) notes.push(`stopped at maxFiles=${maxFilesCap}`);
    if (binarySkipped > 0) notes.push(`${binarySkipped} binary file(s) skipped`);
    if (stopFileIdx >= 0) notes.push(`pagination: next "g:${stopFileIdx}:${stopLine}"`);
    return {
      ok: true,
      isError: false,
      text: `${nonMatchingFiles.join('\n')}\n\n[${nonMatchingFiles.length} file(s) without match out of ${scanned} scanned; ${notes.join('; ')}]`,
    };
  }

  if (exactTotalMatches === 0) {
    const scopeParts: string[] = [`target: ${targetInfo.label}`];
    if (globList.length > 0) scopeParts.push(`glob ${globList.join(', ')}`);
    if (excludeList.length > 0) scopeParts.push(`exclude ${excludeList.join(', ')}`);
    const scope = scopeParts.join('; ');

    const alts = patterns.length === 1 && !fixedStrings
      ? splitTopLevelAlternatives(patterns[0])
      : patterns;
    const altNote = alts.length > 1
      ? `\nEvery alternative was tested: ${alts.map((a) => `/${a}/ → 0`).join(', ')} — none matched in target.`
      : '';

    const sepNote = altSeparatorHits > 0
      ? `\nPath-separator hint: swapping ${patternHasSlash ? '"/" → "\\\\"' : '"\\\\" → "/"'} matched ${altSeparatorHits >= 5 ? '5+' : altSeparatorHits} line(s) in target — check separator escaping.`
      : '';

    let probeNote = '';
    const probeHits = probes.filter((p) => p.count > 0);
    const probeMisses = probes.filter((p) => p.count === 0);
    if (probes.length > 0) {
      const lines: string[] = ['Related-token scan (case-insensitive):'];
      for (const p of probeHits) {
        const countLabel = p.capped ? `${p.count}+ hits` : `${p.count} hit(s)`;
        lines.push(`  ${p.t}: ${countLabel}`, ...p.examples.map((e) => `    ${e}`));
      }
      if (probeMisses.length > 0) {
        lines.push(`  ${probeMisses.map((p) => p.t).join(', ')}: 0`);
      }
      probeNote = `\n${lines.join('\n')}`;
    }
    const aliasNote = aliasesUsed.length > 0
      ? `\n[note: "${aliasesUsed.join(', ')}" accepted as alias(es)]`
      : '';
    return {
      ok: true,
      isError: false,
      text: `No matches for /${patterns.join('/, /')}/ — ${scope}; scanned ${scanned} file(s).${altNote}${sepNote}${probeNote}${aliasNote}`,
    };
  }

  if (density) {
    scans.sort((a, b) => b.totalHits - a.totalHits || a.displayPath.localeCompare(b.displayPath));
    if (Number.isFinite(maxResults) && collectedMatches > maxResults) {
      let remaining = maxResults;
      for (const scan of scans) {
        if (remaining <= 0) {
          scan.hits = [];
        } else if (scan.hits.length > remaining) {
          scan.hits = scan.hits.slice(0, remaining);
          remaining = 0;
        } else {
          remaining -= scan.hits.length;
        }
      }
      collectedMatches = maxResults;
      maxStopped = true;
    }
  }

  const wantEnclosing = (args.enclosing === undefined ? true : bool(args, 'enclosing')) && !onlyMatching;
  const foldCache = new Map<string, FoldBlock[] | null>();
  const enclosingCache = new Map<string, { breadcrumb: string; from: number; to: number } | null>();

  const resolveEnclosing = (scan: FileScan, lineNo: number): { breadcrumb: string; from: number; to: number } | null => {
    if (!wantEnclosing) return null;
    const cacheKey = `${scan.displayPath}:${lineNo}`;
    const cached = enclosingCache.get(cacheKey);
    if (cached !== undefined) return cached;

    let resolved: { breadcrumb: string; from: number; to: number } | null = null;
    // Use TS AST for focused hit counts; fall back to single-pass cached fold tree for high-volume files
    if (TS_JS_EXT_RE.test(scan.displayPath) && scan.hits.length <= TS_AST_PER_FILE_HIT_THRESHOLD) {
      resolved = enclosingSymbolSpan(scan.content, scan.displayPath, lineNo);
    }
    if (!resolved) {
      let blocks = foldCache.get(scan.displayPath);
      if (blocks === undefined) {
        const folded = foldContent(scan.content, scan.displayPath);
        blocks = folded.scanned !== 'none' && folded.blocks.length > 0 ? folded.blocks : null;
        foldCache.set(scan.displayPath, blocks);
      }
      if (blocks) {
        resolved = foldEnclosingSpan(blocks, lineNo);
      }
    }
    enclosingCache.set(cacheKey, resolved);
    return resolved;
  };

  const enclosingSuffix = (scan: FileScan, lineNo: number): string => {
    const sym = resolveEnclosing(scan, lineNo);
    return sym ? `  ⟨in ${sym.breadcrumb}⟩` : '';
  };

  const outputLines: string[] = [];
  const renderedRanges = new Map<FileScan, Array<{ from: number; to: number }>>();
  const addRendered = (scan: FileScan, from: number, to: number): void => {
    const ranges = renderedRanges.get(scan);
    if (ranges) ranges.push({ from, to });
    else renderedRanges.set(scan, [{ from, to }]);
  };

  const flatLine = (displayPath: string, lineNo: number, text: string): string =>
    `${displayPath}:${lineNo}: ${text.replace(/\r$/, '')}`;

  const renderMatchesInto = (dest: string[]): void => {
    if (onlyMatching) {
      for (const scan of scans) {
        for (const hit of scan.hits) {
          const rawLine = (scan.view[hit.lineNo - 1] ?? '').replace(/\r$/, '');
          const pieces = extractLineMatches(rawLine, regexes);
          for (const piece of pieces) {
            dest.push(`${scan.displayPath}:${hit.lineNo}: ${piece}`);
          }
        }
      }
      return;
    }

    if (multiPattern) {
      for (let r = 0; r < patterns.length; r += 1) {
        let groupCount = 0;
        const rows: string[] = [];
        for (const scan of scans) {
          for (const hit of scan.hits) {
            if (!hit.matched.includes(r)) continue;
            groupCount += 1;
            rows.push(
              flatLine(scan.displayPath, hit.lineNo, scan.view[hit.lineNo - 1] ?? '') +
                enclosingSuffix(scan, hit.lineNo),
            );
            addRendered(scan, hit.lineNo, hit.lineNo);
          }
        }
        dest.push(`## /${patterns[r]}/ (${groupCount} match(es) shown)`, ...rows);
      }
      return;
    }

    if (!receiptMode) {
      for (const scan of scans) {
        for (const hit of scan.hits) {
          dest.push(
            flatLine(scan.displayPath, hit.lineNo, scan.view[hit.lineNo - 1] ?? '') +
              enclosingSuffix(scan, hit.lineNo),
          );
          addRendered(scan, hit.lineNo, hit.lineNo);
        }
      }
      return;
    }

    for (const scan of scans) {
      if (scan.hits.length === 0) continue;
      const windows: Array<{ from: number; to: number; hits: number; label?: string }> = [];
      for (const hit of scan.hits) {
        let from = Math.max(1, hit.lineNo - beforeCtx);
        let to = Math.min(scan.view.length, hit.lineNo + afterCtx);
        let label: string | undefined;

        if (expandFunction) {
          const span = resolveEnclosing(scan, hit.lineNo);
          if (span) {
            from = Math.max(1, Math.min(from, span.from));
            to = Math.min(scan.view.length, Math.max(to, span.to));
            label = span.breadcrumb;
          }
        }

        const last = windows[windows.length - 1];
        if (last && from <= last.to + 2) {
          last.to = Math.max(last.to, to);
          last.hits += 1;
          if (!last.label && label) last.label = label;
        } else {
          windows.push({ from, to, hits: 1, label });
        }
      }
      const hitLineSet = new Set(scan.hits.map((h) => h.lineNo));
      for (const window of windows) {
        const mergedNote = window.hits > 1 ? ` (${window.hits} hits merged)` : '';
        const fnNote = window.label ? ` · ${window.label}` : '';
        dest.push(`── ${scan.displayPath} · lines ${window.from}–${window.to}${fnNote}${mergedNote}`);
        for (let n = window.from; n <= window.to; n += 1) {
          dest.push(
            `${String(n).padStart(5)}${hitLineSet.has(n) ? '*' : '|'} ${(scan.view[n - 1] ?? '').replace(/\r$/, '')}`,
          );
        }
        addRendered(scan, window.from, window.to);
      }
    }
  };

  if (mode === 'files') {
    for (const scan of scans) {
      outputLines.push(scan.displayPath);
    }
  } else if (mode === 'count') {
    // Never return bare numbers alone: always output per-file counts AND the matched lines (up to maxMatches, default 1000)
    for (const scan of scans) {
      outputLines.push(`${scan.displayPath}: ${scan.totalHits}`);
    }
    if (collectedMatches > 0) {
      outputLines.push(
        '',
        `── matches (showing ${collectedMatches} of ${exactTotalMatches}${exactTotalComplete ? '' : '+'}) ──`,
      );
      renderMatchesInto(outputLines);
    }
  } else {
    renderMatchesInto(outputLines);
  }

  const receiptFooters: string[] = [];
  let receiptWindowCount = 0;
  withBatchedReadPersistence(ctx.sessionId, () => {
    for (const scan of scans) {
      const rawRanges = renderedRanges.get(scan);
      if (!rawRanges || rawRanges.length === 0) continue;
      const merged = mergeRanges(rawRanges);
      const entry = recordReadRanges(ctx.sessionId, scan.absolute, scan.content, scan.mtimeMs, merged);
      receiptWindowCount += merged.length;
      const label =
        merged.length <= 6
          ? merged.map((range) => (range.from === range.to ? `${range.from}` : `${range.from}–${range.to}`)).join(', ')
          : `${merged[0].from}–${merged[merged.length - 1].to} (${merged.length} merged windows)`;
      receiptFooters.push(
        `[${scan.displayPath} | sha256:${sha256(scan.content).slice(0, 12)} | receipts retained for lines ${label} (read#${entry?.rev ?? 1})]`,
      );
    }
  });

  const notes: string[] = [`target: ${targetInfo.label}`];

  if (maxStopped) {
    const remainingParts: string[] = [];
    if (exactTotalComplete) {
      const remainingCount = Math.max(0, exactTotalMatches - collectedMatches);
      if (remainingCount > 0) remainingParts.push(`${remainingCount} more match(es) remaining`);
    } else if (stopFileIdx >= 0) {
      const unscanned = fileOrder.length - stopFileIdx - 1;
      const inScanned = Math.max(0, exactTotalMatches - collectedMatches);
      if (inScanned > 0) remainingParts.push(`${inScanned} more match(es) in scanned file(s)`);
      if (unscanned > 0) remainingParts.push(`${unscanned} file(s) not yet scanned`);
    }
    notes.push(
      `stopped at maxMatches=${maxResults}` +
        (remainingParts.length > 0 ? ` — ${remainingParts.join(', ')}` : '') +
        '; set maxMatches freely (no upper cap, no char limit) or page with continueFrom',
    );
  }
  if (fileCapStopped) notes.push(`stopped at maxFiles=${maxFilesCap}`);
  if (binarySkipped > 0) {
    notes.push(
      `${binarySkipped} binary file(s) skipped${binaryNames.length ? `: ${binaryNames.join(', ')}${binarySkipped > binaryNames.length ? ', …' : ''}` : ''}`,
    );
  }
  if (scans.length >= 2) {
    const ranked = [...scans].sort((a, b) => b.totalHits - a.totalHits).slice(0, 5);
    notes.push(`top files: ${ranked.map((s) => `${s.displayPath}: ${s.totalHits}`).join(', ')}`);
  }
  if (stopFileIdx >= 0 && !density) {
    notes.push(`pagination: next "g:${stopFileIdx}:${stopLine}" — pass back as continueFrom for the next page`);
  } else if (stopFileIdx >= 0 && density) {
    notes.push('pagination unavailable with sort=density — raise maxMatches or narrow target');
  }

  const footers = receiptFooters.length > 0 ? `\n${receiptFooters.join('\n')}` : '';
  const matchSummary =
    mode === 'files'
      ? `${matchedFiles.size} matching file(s) (${exactTotalMatches}${exactTotalComplete ? '' : '+'} total match(es))`
      : collectedMatches < exactTotalMatches || !exactTotalComplete
        ? `showing ${collectedMatches} of ${exactTotalMatches}${exactTotalComplete ? '' : '+'} match(es) in ${matchedFiles.size} file(s)`
        : `${exactTotalMatches} match(es) in ${matchedFiles.size} file(s)`;

  return {
    ok: true,
    isError: false,
    text:
      `${outputLines.join('\n')}${footers}\n\n[${matchSummary}` +
      `${receiptWindowCount > 0 ? `; ${receiptWindowCount} read receipt window(s) granted` : ''}` +
      `${notes.length ? `; ${notes.join('; ')}` : ''}]`,
  };
}
