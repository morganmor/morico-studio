export type TodoOrigin = 'user' | 'agent';

export interface TodoContract {
  expectedFile: string;
  minLines: number | null;
  maxLines: number | null;
}

export interface TodoForceLock {
  active: boolean;
  expectedFile: string;
  /**
   * Extra workspace files the agent may write/edit while this force lock is active.
   * Entries can only be added through the user-approved scope gate (agent__todo_scope_add)
   * and disappear together with the lock itself.
   */
  scopeFiles: string[];
}

export interface TodoContractChecks {
  fileNameMatches: boolean;
  minLinesOk: boolean;
  maxLinesOk: boolean;
  allPassed: boolean;
}

export interface TodoContractItemEvaluation {
  contractIndex: number;
  contract: TodoContract;
  matchedFile: string | null;
  actualLines: number | null;
  missingFile: boolean;
  checks: TodoContractChecks;
}

export interface TodoMultiContractChecks {
  items: TodoContractItemEvaluation[];
  matchedCount: number;
  passedCount: number;
  totalContracts: number;
  extraSubmittedFiles: string[];
  allPassed: boolean;
}

export const TODO_DELIVERY_MAX_FILES_PER_CALL = 50;

export type TodoDeliveryRequirementSource = 'contract' | 'force_lock' | 'force_scope';

export interface TodoDeliveryRequirement extends TodoContract {
  source: TodoDeliveryRequirementSource;
  contractIndex?: number;
}

export interface TodoDeliveredFile {
  file: string;
  lineCount: number;
  lineStats?: CodeLineStats;
  fileSize?: number;
  fileMtimeMs?: number;
  deliveredAt: number;
  note?: string;
}

export interface TodoDeliveryBatchItemEvaluation {
  file: string;
  actualLines: number;
  matchedRequirement: TodoDeliveryRequirement | null;
  alreadyDelivered: boolean;
  checks: TodoContractChecks;
}

export interface TodoDeliveryBatchChecks {
  items: TodoDeliveryBatchItemEvaluation[];
  matchedCount: number;
  passedCount: number;
  totalSubmitted: number;
  allPassed: boolean;
}

export interface TodoDeliveryProgress {
  totalRequired: number;
  deliveredCount: number;
  remainingCount: number;
  allDelivered: boolean;
  deliveredRequirements: Array<{
    requirement: TodoDeliveryRequirement;
    delivered: TodoDeliveredFile;
  }>;
  undeliveredRequirements: TodoDeliveryRequirement[];
  deliveredExpectedFiles: string[];
}

export interface TodoContractSubmission {
  file: string;
  lineCount: number;
  files?: Array<{ file: string; lineCount: number }>;
  verdict: 'pending' | 'accepted' | 'rejected';
  reason?: string;
  at: number;
}

const MAX_FILE_SPEC_LEN = 320;

export function normalizeFilePathForMatch(raw: string): string {
  const normalized = raw
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/')
    .replace(/^(?:\.\/)+/, '')
    .replace(/\/+$/, '');
  return normalized;
}

export function extractFileBasename(raw: string): string {
  const normalized = normalizeFilePathForMatch(raw);
  if (!normalized) return '';
  const idx = normalized.lastIndexOf('/');
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

export function matchesExpectedFile(candidatePath: string, expectedFile: string): boolean {
  const candidate = normalizeFilePathForMatch(candidatePath);
  const expected = normalizeFilePathForMatch(expectedFile);
  if (!candidate || !expected) return false;

  if (expected.includes('/')) {
    return candidate === expected || candidate.endsWith(`/${expected}`);
  }
  return extractFileBasename(candidate) === expected;
}

function parseOptionalLineBound(raw: unknown, fieldName: 'minLines' | 'maxLines'): number | null {
  if (raw === undefined || raw === null || raw === '') return null;
  const parsed = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw.trim()) : Number.NaN;
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`Contract "${fieldName}" must be a non-negative integer.`);
  }
  return parsed;
}

export function normalizeTodoContract(raw: unknown): TodoContract | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Todo contract must be an object with "expectedFile", optional "minLines", and optional "maxLines".');
  }
  const input = raw as Record<string, unknown>;
  const rawFile = typeof input.expectedFile === 'string' ? input.expectedFile : '';
  const expectedFile = normalizeFilePathForMatch(rawFile).slice(0, MAX_FILE_SPEC_LEN);
  if (!expectedFile) {
    throw new Error('Contract "expectedFile" must be a non-empty file name or relative path.');
  }
  if (expectedFile === '.' || expectedFile === '..' || expectedFile.split('/').includes('..')) {
    throw new Error('Contract "expectedFile" cannot contain parent traversal segments ("..").');
  }

  const minLines = parseOptionalLineBound(input.minLines, 'minLines');
  const maxLines = parseOptionalLineBound(input.maxLines, 'maxLines');
  if (minLines !== null && maxLines !== null && minLines > maxLines) {
    throw new Error(`Contract "minLines" (${minLines}) cannot exceed "maxLines" (${maxLines}).`);
  }

  return { expectedFile, minLines, maxLines };
}

export function normalizeTodoContracts(raw: unknown): TodoContract[] {
  if (raw === null || raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new Error('Todo contracts must be an array of contract specifications.');
  }
  const out: TodoContract[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    let normalized: TodoContract | null;
    try {
      normalized = normalizeTodoContract(item);
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'Invalid contract specification.';
      throw new Error(`Contract #${i + 1}: ${detail}`);
    }
    if (!normalized) {
      throw new Error(`Contract #${i + 1}: expectedFile must be a non-empty file name or relative path.`);
    }
    const key = normalized.expectedFile;
    if (seen.has(key)) {
      throw new Error(`Duplicate contract for "${key}".`);
    }
    seen.add(key);
    out.push(normalized);
  }
  return out;
}

export function getTodoContracts(
  source?: { contract?: TodoContract | null; contracts?: TodoContract[] | null } | null,
): TodoContract[] {
  if (Array.isArray(source?.contracts) && source.contracts.length > 0) {
    return source.contracts;
  }
  if (source?.contract) {
    return [source.contract];
  }
  return [];
}

function collectPathSuffixes(normalizedPath: string): string[] {
  const suffixes = [normalizedPath];
  let slash = normalizedPath.indexOf('/');
  while (slash >= 0) {
    const tail = normalizedPath.slice(slash + 1);
    if (tail) suffixes.push(tail);
    slash = normalizedPath.indexOf('/', slash + 1);
  }
  return suffixes;
}

/**
 * Returns every required file delivery for a todo, combining explicit contracts
 * (which carry optional min/max code line bounds) with any active Force Lock
 * target file and approved scope files. Deduplicates in O(N + M) so todos with
 * thousands of contracts and scope files evaluate instantaneously.
 */
export function getTodoDeliveryRequirements(
  source?: {
    contract?: TodoContract | null;
    contracts?: TodoContract[] | null;
    forceLock?: TodoForceLock | null;
  } | null,
): TodoDeliveryRequirement[] {
  const requirements: TodoDeliveryRequirement[] = [];
  const exactPaths = new Set<string>();
  const pathSuffixes = new Set<string>();
  const bareBasenames = new Set<string>();
  const allBasenames = new Set<string>();

  const registerSpec = (spec: string): void => {
    const norm = normalizeFilePathForMatch(spec);
    if (!norm) return;
    const base = extractFileBasename(norm);
    if (base) allBasenames.add(base);
    if (norm.includes('/')) {
      exactPaths.add(norm);
      for (const suffix of collectPathSuffixes(norm)) {
        if (suffix.includes('/')) pathSuffixes.add(suffix);
      }
    } else {
      bareBasenames.add(norm);
    }
  };

  const isCovered = (spec: string): boolean => {
    const norm = normalizeFilePathForMatch(spec);
    if (!norm) return true;
    const base = extractFileBasename(norm);
    if (bareBasenames.has(base)) return true;
    if (!norm.includes('/')) {
      return allBasenames.has(norm);
    }
    if (exactPaths.has(norm) || pathSuffixes.has(norm)) return true;
    for (const suffix of collectPathSuffixes(norm)) {
      if (suffix.includes('/') && exactPaths.has(suffix)) return true;
    }
    return false;
  };

  const contracts = getTodoContracts(source);
  for (let i = 0; i < contracts.length; i += 1) {
    const contract = contracts[i];
    requirements.push({
      expectedFile: contract.expectedFile,
      minLines: contract.minLines,
      maxLines: contract.maxLines,
      source: 'contract',
      contractIndex: i,
    });
    registerSpec(contract.expectedFile);
  }

  const lock = source?.forceLock;
  if (lock?.active && lock.expectedFile) {
    const lockedExpected = normalizeFilePathForMatch(lock.expectedFile);
    if (lockedExpected && !isCovered(lockedExpected)) {
      requirements.push({
        expectedFile: lockedExpected,
        minLines: null,
        maxLines: null,
        source: 'force_lock',
      });
      registerSpec(lockedExpected);
    }
    for (const rawScope of lock.scopeFiles ?? []) {
      const normalizedScope = normalizeFilePathForMatch(rawScope);
      if (!normalizedScope || isCovered(normalizedScope)) continue;
      requirements.push({
        expectedFile: normalizedScope,
        minLines: null,
        maxLines: null,
        source: 'force_scope',
      });
      registerSpec(normalizedScope);
    }
  }

  return requirements;
}

export function normalizeTodoDeliveredFiles(raw: unknown): TodoDeliveredFile[] {
  if (raw === null || raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new Error('Todo deliveredFiles must be an array.');
  }
  const byFile = new Map<string, TodoDeliveredFile>();
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('Each delivered file entry must be an object.');
    }
    const record = item as Record<string, unknown>;
    const rawFile = typeof record.file === 'string' ? record.file : '';
    const file = normalizeFilePathForMatch(rawFile).slice(0, MAX_FILE_SPEC_LEN);
    if (!file) {
      throw new Error('Delivered file "file" must be a non-empty path.');
    }
    if (file === '.' || file === '..' || file.split('/').includes('..')) {
      throw new Error('Delivered file "file" cannot contain parent traversal segments ("..").');
    }
    const lineCount =
      typeof record.lineCount === 'number' && Number.isFinite(record.lineCount) && record.lineCount >= 0
        ? Math.trunc(record.lineCount)
        : 0;
    const deliveredAt =
      typeof record.deliveredAt === 'number' && Number.isFinite(record.deliveredAt)
        ? record.deliveredAt
        : Date.now();
    const entry: TodoDeliveredFile = { file, lineCount, deliveredAt };
    if (record.lineStats && typeof record.lineStats === 'object' && !Array.isArray(record.lineStats)) {
      const ls = record.lineStats as Record<string, unknown>;
      if (
        typeof ls.codeLines === 'number' &&
        typeof ls.commentLines === 'number' &&
        typeof ls.blankLines === 'number' &&
        typeof ls.totalLines === 'number' &&
        typeof ls.language === 'string'
      ) {
        entry.lineStats = {
          codeLines: Math.max(0, Math.trunc(ls.codeLines)),
          commentLines: Math.max(0, Math.trunc(ls.commentLines)),
          blankLines: Math.max(0, Math.trunc(ls.blankLines)),
          totalLines: Math.max(0, Math.trunc(ls.totalLines)),
          language: ls.language.slice(0, 40),
        };
      }
    }
    if (typeof record.fileSize === 'number' && Number.isFinite(record.fileSize) && record.fileSize >= 0) {
      entry.fileSize = Math.trunc(record.fileSize);
    }
    if (typeof record.fileMtimeMs === 'number' && Number.isFinite(record.fileMtimeMs) && record.fileMtimeMs >= 0) {
      entry.fileMtimeMs = record.fileMtimeMs;
    }
    if (typeof record.note === 'string' && record.note.trim()) {
      entry.note = record.note.trim().slice(0, 500);
    }
    byFile.set(file, entry);
  }
  return [...byFile.values()];
}

/**
 * Validate + normalize a force-lock scope-file list. Order is preserved, duplicates
 * removed, entries already covered by the locked file itself are dropped. There is NO
 * cap on how many scope files a lock may carry — the user decides via the gate.
 * Throws on invalid input so callers (routes / tools) can surface a precise 400.
 */
export function normalizeScopeFileList(raw: unknown, expectedFile: string): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new Error('Force lock "scopeFiles" must be an array of file names or relative paths.');
  }
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') {
      throw new Error('Force lock "scopeFiles" entries must be strings.');
    }
    const normalized = normalizeFilePathForMatch(entry).slice(0, MAX_FILE_SPEC_LEN);
    if (!normalized) {
      throw new Error('Force lock "scopeFiles" entries cannot be empty.');
    }
    if (normalized === '.' || normalized === '..' || normalized.split('/').includes('..')) {
      throw new Error('Force lock "scopeFiles" entries cannot contain parent traversal segments ("..").');
    }
    if (expectedFile && matchesExpectedFile(normalized, expectedFile)) continue;
    if (!out.includes(normalized)) out.push(normalized);
  }
  return out;
}

export function normalizeTodoForceLock(raw: unknown): TodoForceLock | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Todo forceLock must be null or { active, expectedFile }.');
  }
  const input = raw as Record<string, unknown>;
  if (input.active === false) return null;
  if (input.active !== true) {
    throw new Error('Todo forceLock.active must be a boolean.');
  }
  const rawFile = typeof input.expectedFile === 'string' ? input.expectedFile : '';
  const expectedFile = normalizeFilePathForMatch(rawFile).slice(0, MAX_FILE_SPEC_LEN);
  if (!expectedFile) {
    throw new Error('Force lock requires a non-empty "expectedFile" name.');
  }
  if (expectedFile === '.' || expectedFile === '..' || expectedFile.split('/').includes('..')) {
    throw new Error('Force lock "expectedFile" cannot contain parent traversal segments ("..").');
  }
  const scopeFiles = normalizeScopeFileList(input.scopeFiles, expectedFile);
  return { active: true, expectedFile, scopeFiles };
}

/**
 * Contract line accounting counts PURE CODE only: comment lines, doc comments
 * (`///`, `//!`, JSDoc blocks, Python docstrings, ...) and blank lines never count.
 * A line with code plus a trailing comment counts as one code line.
 */
export interface CodeLineStats {
  codeLines: number;
  commentLines: number;
  blankLines: number;
  totalLines: number;
  /** Comment syntax family used; `plain` = no comment syntax known, every non-blank line is code. */
  language: string;
}

interface CommentSyntax {
  language: string;
  line: string[];
  block: Array<[string, string]>;
  nestedBlock: boolean;
  quotes: string[];
  multilineQuotes: string[];
  tripleQuotes: boolean;
  pythonDocstrings: boolean;
  rust: boolean;
}

function syntax(language: string, partial: Partial<Omit<CommentSyntax, 'language'>>): CommentSyntax {
  return {
    language,
    line: [],
    block: [],
    nestedBlock: false,
    quotes: [],
    multilineQuotes: [],
    tripleQuotes: false,
    pythonDocstrings: false,
    rust: false,
    ...partial,
  };
}

const C_BLOCK: Array<[string, string]> = [['/*', '*/']];
const C_FAMILY = syntax('c-family', { line: ['//'], block: C_BLOCK, quotes: ['"', "'", '`'], multilineQuotes: ['`'] });
const C_NESTED_TRIPLE = syntax('c-family', {
  line: ['//'],
  block: C_BLOCK,
  nestedBlock: true,
  quotes: ['"', "'"],
  tripleQuotes: true,
});
const JAVA_LIKE = syntax('c-family', { line: ['//'], block: C_BLOCK, quotes: ['"', "'"], tripleQuotes: true });
const RUST = syntax('rust', { line: ['//'], block: C_BLOCK, nestedBlock: true, quotes: ['"'], multilineQuotes: ['"'], rust: true });
const PYTHON = syntax('python', { line: ['#'], quotes: ['"', "'"], tripleQuotes: true, pythonDocstrings: true });
const HASH = syntax('hash', { line: ['#'], quotes: ['"', "'"], multilineQuotes: ['"', "'"] });
const POWERSHELL = syntax('powershell', { line: ['#'], block: [['<#', '#>']], quotes: ['"', "'"], multilineQuotes: ['"', "'"] });
const RUBY = syntax('ruby', { line: ['#'], block: [['=begin', '=end']], quotes: ['"', "'"], multilineQuotes: ['"', "'"] });
const INI = syntax('ini', { line: ['#', ';'] });
const SQL = syntax('sql', { line: ['--'], block: C_BLOCK, quotes: ['"', "'"], multilineQuotes: ["'"] });
const LUA = syntax('lua', { line: ['--'], block: [['--[[', ']]']], quotes: ['"', "'"] });
const HASKELL = syntax('haskell', { line: ['--'], block: [['{-', '-}']], nestedBlock: true, quotes: ['"'] });
const CSS = syntax('css', { block: C_BLOCK, quotes: ['"', "'"] });
const SCSS = syntax('scss', { line: ['//'], block: C_BLOCK, quotes: ['"', "'"] });
const PHP = syntax('php', { line: ['//', '#'], block: C_BLOCK, quotes: ['"', "'"], multilineQuotes: ['"', "'"] });
const MARKUP = syntax('markup', { block: [['<!--', '-->']] });
const PLAIN = syntax('plain', {});

const SYNTAX_BY_EXT: Record<string, CommentSyntax> = {
  rs: RUST,
  ts: C_FAMILY, tsx: C_FAMILY, mts: C_FAMILY, cts: C_FAMILY,
  js: C_FAMILY, jsx: C_FAMILY, mjs: C_FAMILY, cjs: C_FAMILY,
  go: C_FAMILY, c: C_FAMILY, h: C_FAMILY, cpp: C_FAMILY, cc: C_FAMILY, cxx: C_FAMILY,
  hpp: C_FAMILY, hh: C_FAMILY, hxx: C_FAMILY, cs: C_FAMILY, zig: C_FAMILY, proto: C_FAMILY,
  sol: C_FAMILY, json: C_FAMILY, jsonc: C_FAMILY, json5: C_FAMILY, glsl: C_FAMILY, wgsl: C_FAMILY,
  hlsl: C_FAMILY, frag: C_FAMILY, vert: C_FAMILY,
  java: JAVA_LIKE, groovy: JAVA_LIKE, gradle: JAVA_LIKE,
  kt: C_NESTED_TRIPLE, kts: C_NESTED_TRIPLE, swift: C_NESTED_TRIPLE, scala: C_NESTED_TRIPLE, dart: C_NESTED_TRIPLE,
  py: PYTHON, pyi: PYTHON, pyw: PYTHON,
  sh: HASH, bash: HASH, zsh: HASH, fish: HASH, yaml: HASH, yml: HASH, toml: HASH,
  r: HASH, pl: HASH, pm: HASH, nim: HASH, cmake: HASH, mk: HASH, tf: HASH, hcl: HASH,
  ps1: POWERSHELL, psm1: POWERSHELL, psd1: POWERSHELL,
  rb: RUBY,
  ini: INI, cfg: INI, conf: INI, properties: INI,
  sql: SQL,
  lua: LUA,
  hs: HASKELL,
  css: CSS,
  scss: SCSS, less: SCSS,
  php: PHP,
  html: MARKUP, htm: MARKUP, xml: MARKUP, svg: MARKUP, vue: MARKUP, svelte: MARKUP, xaml: MARKUP,
};

const SYNTAX_BY_BASENAME: Record<string, CommentSyntax> = {
  dockerfile: HASH,
  makefile: HASH,
  gnumakefile: HASH,
  cmakelists: HASH,
};

function resolveCommentSyntax(filePath: string): CommentSyntax {
  const base = extractFileBasename(filePath).toLowerCase();
  const dot = base.lastIndexOf('.');
  const ext = dot > 0 ? base.slice(dot + 1) : '';
  const stem = dot > 0 ? base.slice(0, dot) : base;
  return SYNTAX_BY_EXT[ext] ?? SYNTAX_BY_BASENAME[base] ?? SYNTAX_BY_BASENAME[stem] ?? PLAIN;
}

const RUST_CHAR_LITERAL = /^'(?:\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F]{1,6}\}|.)|[^'\\\n])'/;
const RUST_RAW_STRING = /^b?r(#*)"/;
const PY_DOCSTRING_OPEN = /^[rRuUbB]{0,2}("""|''')/;
const IDENT_CHAR = /[A-Za-z0-9_]/;

export function analyzeCodeLines(content: string, filePath: string): CodeLineStats {
  const lang = resolveCommentSyntax(filePath);
  const normalized = content.replace(/\r\n?/g, '\n');
  const text = normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized;
  if (!text) {
    return { codeLines: 0, commentLines: 0, blankLines: 0, totalLines: 0, language: lang.language };
  }
  const lines = text.split('\n');
  const hasCode = new Uint8Array(lines.length);

  let ln = 0;
  let tokenOnLine = false;
  let i = 0;
  const n = text.length;
  const newline = (): void => {
    ln += 1;
    tokenOnLine = false;
  };

  while (i < n) {
    const c = text[i];
    if (c === '\n') {
      newline();
      i += 1;
      continue;
    }
    if (c === ' ' || c === '\t' || c === '\f' || c === '\v') {
      i += 1;
      continue;
    }
    const firstTokenOnLine = !tokenOnLine;
    tokenOnLine = true;

    // Python docstring: a triple-quoted string that starts a statement is documentation.
    if (lang.pythonDocstrings && firstTokenOnLine) {
      const doc = PY_DOCSTRING_OPEN.exec(text.slice(i, i + 5));
      if (doc) {
        const close = doc[1];
        i += doc[0].length;
        while (i < n && !text.startsWith(close, i)) {
          if (text[i] === '\\') i += 1;
          if (text[i] === '\n') newline();
          i += 1;
        }
        i += close.length;
        continue;
      }
    }

    // Block comments are checked before line comments (Lua `--[[` vs `--`).
    const block = lang.block.find(([open]) => text.startsWith(open, i));
    if (block) {
      const [open, close] = block;
      let depth = 1;
      i += open.length;
      while (i < n && depth > 0) {
        if (lang.nestedBlock && text.startsWith(open, i)) {
          depth += 1;
          i += open.length;
        } else if (text.startsWith(close, i)) {
          depth -= 1;
          i += close.length;
        } else {
          if (text[i] === '\n') newline();
          i += 1;
        }
      }
      continue;
    }

    if (lang.line.some((token) => text.startsWith(token, i))) {
      while (i < n && text[i] !== '\n') i += 1;
      continue;
    }

    if (lang.rust) {
      const prev = i > 0 ? text[i - 1] : '';
      if ((c === 'r' || c === 'b') && !IDENT_CHAR.test(prev)) {
        const raw = RUST_RAW_STRING.exec(text.slice(i, i + 260));
        if (raw) {
          const close = `"${raw[1]}`;
          hasCode[ln] = 1;
          i += raw[0].length;
          while (i < n && !text.startsWith(close, i)) {
            if (text[i] === '\n') newline();
            else if (text[i].trim()) hasCode[ln] = 1;
            i += 1;
          }
          if (i < n) hasCode[ln] = 1;
          i += close.length;
          continue;
        }
      }
      if (c === "'") {
        const ch = RUST_CHAR_LITERAL.exec(text.slice(i, i + 16));
        hasCode[ln] = 1;
        i += ch ? ch[0].length : 1; // no char literal match = lifetime / label
        continue;
      }
    }

    if (lang.tripleQuotes && (text.startsWith('"""', i) || text.startsWith("'''", i))) {
      const close = text.slice(i, i + 3);
      hasCode[ln] = 1;
      i += 3;
      while (i < n && !text.startsWith(close, i)) {
        if (text[i] === '\\') i += 1;
        if (text[i] === '\n') newline();
        else if (text[i] && text[i].trim()) hasCode[ln] = 1;
        i += 1;
      }
      if (i < n) hasCode[ln] = 1;
      i += 3;
      continue;
    }

    if (lang.quotes.includes(c)) {
      const multiline = lang.multilineQuotes.includes(c);
      hasCode[ln] = 1;
      i += 1;
      while (i < n && text[i] !== c) {
        if (text[i] === '\\') {
          i += 1;
          if (text[i] === '\n') newline();
          i += 1;
          continue;
        }
        if (text[i] === '\n') {
          if (!multiline) break;
          newline();
        } else if (text[i].trim()) {
          hasCode[ln] = 1;
        }
        i += 1;
      }
      if (i < n && text[i] === c) {
        hasCode[ln] = 1;
        i += 1;
      }
      continue;
    }

    hasCode[ln] = 1;
    i += 1;
  }

  let codeLines = 0;
  let blankLines = 0;
  for (let index = 0; index < lines.length; index += 1) {
    if (hasCode[index]) codeLines += 1;
    else if (!lines[index].trim()) blankLines += 1;
  }
  return {
    codeLines,
    commentLines: lines.length - codeLines - blankLines,
    blankLines,
    totalLines: lines.length,
    language: lang.language,
  };
}

export function evaluateTodoContract(
  contract: TodoContract,
  submittedPath: string,
  actualLines: number,
): TodoContractChecks {
  const fileNameMatches = matchesExpectedFile(submittedPath, contract.expectedFile);
  const minLinesOk = contract.minLines === null || actualLines >= contract.minLines;
  const maxLinesOk = contract.maxLines === null || actualLines <= contract.maxLines;
  return {
    fileNameMatches,
    minLinesOk,
    maxLinesOk,
    allPassed: fileNameMatches && minLinesOk && maxLinesOk,
  };
}

export function evaluateTodoContracts(
  contracts: TodoContract[],
  submittedFiles: Array<{ file: string; actualLines: number }>,
): TodoMultiContractChecks {
  const used = new Set<number>();
  const matchedIndices: Array<number | undefined> = new Array(contracts.length).fill(undefined);

  // Build O(M) lookup buckets so matching 1,000+ contracts against 1,000+ files stays sub-millisecond
  // while preserving exact first-unused matching semantics.
  const bySuffix = new Map<string, number[]>();
  const byBasename = new Map<string, number[]>();
  for (let j = 0; j < submittedFiles.length; j += 1) {
    const norm = normalizeFilePathForMatch(submittedFiles[j].file);
    if (!norm) continue;
    const base = extractFileBasename(norm);
    if (base) {
      let list = byBasename.get(base);
      if (!list) {
        list = [];
        byBasename.set(base, list);
      }
      list.push(j);
    }
    if (norm.includes('/')) {
      const seenForFile = new Set<string>();
      for (const suffix of collectPathSuffixes(norm)) {
        if (!suffix.includes('/') || seenForFile.has(suffix)) continue;
        seenForFile.add(suffix);
        let list = bySuffix.get(suffix);
        if (!list) {
          list = [];
          bySuffix.set(suffix, list);
        }
        list.push(j);
      }
    }
  }

  for (let i = 0; i < contracts.length; i += 1) {
    const expected = normalizeFilePathForMatch(contracts[i].expectedFile);
    if (!expected) continue;
    const bucket = expected.includes('/') ? bySuffix.get(expected) : byBasename.get(expected);
    if (!bucket) continue;
    for (let k = 0; k < bucket.length; k += 1) {
      const j = bucket[k];
      if (used.has(j)) continue;
      used.add(j);
      matchedIndices[i] = j;
      break;
    }
  }

  let nextFallbackSub = 0;
  for (let i = 0; i < contracts.length; i += 1) {
    if (matchedIndices[i] !== undefined) continue;
    while (nextFallbackSub < submittedFiles.length && used.has(nextFallbackSub)) {
      nextFallbackSub += 1;
    }
    if (nextFallbackSub >= submittedFiles.length) break;
    used.add(nextFallbackSub);
    matchedIndices[i] = nextFallbackSub;
    nextFallbackSub += 1;
  }

  const items: TodoContractItemEvaluation[] = contracts.map((contract, contractIndex) => {
    const subIdx = matchedIndices[contractIndex];
    if (subIdx === undefined) {
      return {
        contractIndex,
        contract,
        matchedFile: null,
        actualLines: null,
        missingFile: true,
        checks: {
          fileNameMatches: false,
          minLinesOk: false,
          maxLinesOk: false,
          allPassed: false,
        },
      };
    }
    const sub = submittedFiles[subIdx];
    const checks = evaluateTodoContract(contract, sub.file, sub.actualLines);
    return {
      contractIndex,
      contract,
      matchedFile: sub.file,
      actualLines: sub.actualLines,
      missingFile: false,
      checks,
    };
  });

  const extraSubmittedFiles: string[] = [];
  for (let j = 0; j < submittedFiles.length; j += 1) {
    if (!used.has(j)) extraSubmittedFiles.push(submittedFiles[j].file);
  }

  const matchedCount = items.filter((item) => !item.missingFile && item.checks.fileNameMatches).length;
  const passedCount = items.filter((item) => item.checks.allPassed).length;

  return {
    items,
    matchedCount,
    passedCount,
    totalContracts: contracts.length,
    extraSubmittedFiles,
    allPassed: contracts.length > 0 && passedCount === contracts.length,
  };
}

/**
 * Evaluates cumulative delivery progress of a todo against all its requirements
 * (explicit contracts + active Force Lock target & approved scope files).
 * A delivered file only satisfies a requirement when both filename and any line bounds pass.
 */
export function evaluateTodoDeliveryProgress(
  requirements: readonly TodoDeliveryRequirement[],
  deliveredFiles: readonly TodoDeliveredFile[],
): TodoDeliveryProgress {
  if (requirements.length === 0) {
    return {
      totalRequired: 0,
      deliveredCount: 0,
      remainingCount: 0,
      allDelivered: true,
      deliveredRequirements: [],
      undeliveredRequirements: [],
      deliveredExpectedFiles: [],
    };
  }

  const bySuffix = new Map<string, number[]>();
  const byBasename = new Map<string, number[]>();
  for (let j = 0; j < deliveredFiles.length; j += 1) {
    const norm = normalizeFilePathForMatch(deliveredFiles[j].file);
    if (!norm) continue;
    const base = extractFileBasename(norm);
    if (base) {
      let list = byBasename.get(base);
      if (!list) {
        list = [];
        byBasename.set(base, list);
      }
      list.push(j);
    }
    if (norm.includes('/')) {
      const seenForFile = new Set<string>();
      for (const suffix of collectPathSuffixes(norm)) {
        if (!suffix.includes('/') || seenForFile.has(suffix)) continue;
        seenForFile.add(suffix);
        let list = bySuffix.get(suffix);
        if (!list) {
          list = [];
          bySuffix.set(suffix, list);
        }
        list.push(j);
      }
    }
  }

  const used = new Set<number>();
  const deliveredRequirements: Array<{ requirement: TodoDeliveryRequirement; delivered: TodoDeliveredFile }> = [];
  const undeliveredRequirements: TodoDeliveryRequirement[] = [];
  const deliveredExpectedFiles: string[] = [];

  for (const requirement of requirements) {
    const expected = normalizeFilePathForMatch(requirement.expectedFile);
    const bucket = expected
      ? expected.includes('/')
        ? bySuffix.get(expected)
        : byBasename.get(expected)
      : undefined;
    let matchedIdx = -1;
    if (bucket) {
      for (let k = 0; k < bucket.length; k += 1) {
        const j = bucket[k];
        if (used.has(j)) continue;
        const candidate = deliveredFiles[j];
        if (evaluateTodoContract(requirement, candidate.file, candidate.lineCount).allPassed) {
          matchedIdx = j;
          break;
        }
      }
    }
    if (matchedIdx >= 0) {
      used.add(matchedIdx);
      deliveredRequirements.push({ requirement, delivered: deliveredFiles[matchedIdx] });
      deliveredExpectedFiles.push(requirement.expectedFile);
    } else {
      undeliveredRequirements.push(requirement);
    }
  }

  return {
    totalRequired: requirements.length,
    deliveredCount: deliveredRequirements.length,
    remainingCount: undeliveredRequirements.length,
    allDelivered: undeliveredRequirements.length === 0,
    deliveredRequirements,
    undeliveredRequirements,
    deliveredExpectedFiles,
  };
}

/**
 * Evaluates a batch of 1..50 delivered files submitted via `agent__todo_delivery`.
 * Every submitted file must match a requirement of the todo (contract or force scope)
 * and satisfy its pure code line bounds.
 */
export function evaluateTodoDeliveryBatch(
  requirements: readonly TodoDeliveryRequirement[],
  alreadyDelivered: readonly TodoDeliveredFile[],
  batchFiles: ReadonlyArray<{ file: string; actualLines: number }>,
): TodoDeliveryBatchChecks {
  const priorProgress = evaluateTodoDeliveryProgress(requirements, alreadyDelivered);
  const priorDeliveredSet = new Set(priorProgress.deliveredExpectedFiles);

  // Index requirements by exact/suffix path (with '/') and by bare basename (without '/').
  const reqByPath = new Map<string, number[]>();
  const reqByBasename = new Map<string, number[]>();
  for (let i = 0; i < requirements.length; i += 1) {
    const norm = normalizeFilePathForMatch(requirements[i].expectedFile);
    if (!norm) continue;
    const map = norm.includes('/') ? reqByPath : reqByBasename;
    let list = map.get(norm);
    if (!list) {
      list = [];
      map.set(norm, list);
    }
    list.push(i);
  }

  const claimedInBatch = new Set<number>();

  const pickRequirement = (candidatePath: string): TodoDeliveryRequirement | null => {
    const norm = normalizeFilePathForMatch(candidatePath);
    if (!norm) return null;
    const candidateIndices: number[] = [];
    if (norm.includes('/')) {
      for (const suffix of collectPathSuffixes(norm)) {
        if (!suffix.includes('/')) continue;
        const hits = reqByPath.get(suffix);
        if (hits) candidateIndices.push(...hits);
      }
    }
    const base = extractFileBasename(norm);
    const baseHits = base ? reqByBasename.get(base) : undefined;
    if (baseHits) candidateIndices.push(...baseHits);
    if (candidateIndices.length === 0) return null;

    // Prefer an unclaimed & undelivered requirement first, then unclaimed already-delivered, then any match.
    const preferUndelivered = candidateIndices.find(
      (idx) => !claimedInBatch.has(idx) && !priorDeliveredSet.has(requirements[idx].expectedFile),
    );
    if (preferUndelivered !== undefined) {
      claimedInBatch.add(preferUndelivered);
      return requirements[preferUndelivered];
    }
    const preferUnclaimed = candidateIndices.find((idx) => !claimedInBatch.has(idx));
    if (preferUnclaimed !== undefined) {
      claimedInBatch.add(preferUnclaimed);
      return requirements[preferUnclaimed];
    }
    return requirements[candidateIndices[0]];
  };

  const items: TodoDeliveryBatchItemEvaluation[] = batchFiles.map((sub) => {
    const matched = pickRequirement(sub.file);
    if (!matched) {
      return {
        file: sub.file,
        actualLines: sub.actualLines,
        matchedRequirement: null,
        alreadyDelivered: false,
        checks: {
          fileNameMatches: false,
          minLinesOk: false,
          maxLinesOk: false,
          allPassed: false,
        },
      };
    }
    const checks = evaluateTodoContract(matched, sub.file, sub.actualLines);
    return {
      file: sub.file,
      actualLines: sub.actualLines,
      matchedRequirement: matched,
      alreadyDelivered: priorDeliveredSet.has(matched.expectedFile),
      checks,
    };
  });

  const matchedCount = items.filter((item) => item.matchedRequirement !== null).length;
  const passedCount = items.filter((item) => item.checks.allPassed).length;

  return {
    items,
    matchedCount,
    passedCount,
    totalSubmitted: batchFiles.length,
    allPassed: batchFiles.length > 0 && passedCount === batchFiles.length,
  };
}

export function formatContractSpecSummary(contract: TodoContract): string {
  const bounds: string[] = [];
  if (contract.minLines !== null) bounds.push(`min ${contract.minLines} code lines`);
  if (contract.maxLines !== null) bounds.push(`max ${contract.maxLines} code lines`);
  return bounds.length > 0
    ? `${contract.expectedFile} (${bounds.join(', ')})`
    : contract.expectedFile;
}

export function formatContractsSpecSummary(contracts: TodoContract[]): string {
  if (contracts.length === 0) return '';
  if (contracts.length === 1) return formatContractSpecSummary(contracts[0]);
  return `${contracts.length} files (${contracts.map(formatContractSpecSummary).join('; ')})`;
}
