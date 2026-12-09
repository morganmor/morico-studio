export type TodoOrigin = 'user' | 'agent';

export interface TodoContract {
  expectedFile: string;
  minLines: number | null;
  maxLines: number | null;
}

export interface TodoForceLock {
  active: boolean;
  expectedFile: string;
}

export interface TodoContractChecks {
  fileNameMatches: boolean;
  minLinesOk: boolean;
  maxLinesOk: boolean;
  allPassed: boolean;
}

export interface TodoContractSubmission {
  file: string;
  lineCount: number;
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
  return { active: true, expectedFile };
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

export function formatContractSpecSummary(contract: TodoContract): string {
  const bounds: string[] = [];
  if (contract.minLines !== null) bounds.push(`min ${contract.minLines} code lines`);
  if (contract.maxLines !== null) bounds.push(`max ${contract.maxLines} code lines`);
  return bounds.length > 0
    ? `${contract.expectedFile} (${bounds.join(', ')})`
    : contract.expectedFile;
}
