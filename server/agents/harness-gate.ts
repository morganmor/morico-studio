/**
 * Pre-commit structural gate.
 *
 * Everything in this module is pure: it evaluates a proposed file body in RAM
 * (never touching disk) and returns deterministic findings. The pipeline hook
 * turns findings into a rejection + strike; the verifier re-runs the same
 * structural checks after a write and rolls the transaction back on failure.
 */

import path from 'node:path';
import { statSync } from 'node:fs';
import * as ts from 'typescript';
import { functionMetrics, offsetToLine } from './ts-ast.js';

const TS_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
const SOURCE_EXTENSIONS = new Set([
  ...TS_EXTENSIONS,
  '.rs', '.py', '.go', '.java', '.kt', '.kts', '.cs', '.php', '.rb', '.c', '.cc', '.cpp', '.h', '.hpp',
]);

export function isHarnessSourceFile(relative: string): boolean {
  return SOURCE_EXTENSIONS.has(path.extname(relative).toLowerCase());
}

export function isHarnessTypeScriptFile(relative: string): boolean {
  return TS_EXTENSIONS.has(path.extname(relative).toLowerCase());
}

export interface GateFinding {
  code: string;
  label: string;
  line: number;
  excerpt: string;
}

export interface StructuralMetrics {
  codeLines: number;
  nonEmptyLines: number;
  functions: number;
  branches: number;
  operators: number;
  cyclomaticTotal: number;
  complexityDensity: number;
}

export interface ComplexityCheck {
  suspicious: boolean;
  ratioDrop: number;
  reasons: string[];
  previous: StructuralMetrics;
  next: StructuralMetrics;
}

export interface PreCommitGateResult {
  ok: boolean;
  findings: GateFinding[];
  metrics: StructuralMetrics;
  complexity?: ComplexityCheck;
  duplicateSymbols: string[];
  unresolvedImports: string[];
  syntaxErrors: string[];
}

interface LinePattern {
  code: string;
  label: string;
  re: RegExp;
}

const CODE_ONLY_PATTERNS: readonly LinePattern[] = [
  { code: 'suppression', label: 'forbidden warning-suppression attribute', re: /#\[\s*allow\s*\(/ },
  { code: 'suppression', label: 'forbidden compiler suppression', re: /@SuppressWarnings\b/ },
  { code: 'unfinished', label: 'unfinished macro todo!()', re: /\btodo!\s*\(/ },
  { code: 'unfinished', label: 'unfinished macro unimplemented!()', re: /\bunimplemented!\s*\(/ },
];

const COMMENT_STRIPPED_CODE_PATTERNS: readonly LinePattern[] = [
  { code: 'unfinished', label: 'unfinished panic!("todo")', re: /\bpanic!\s*\(\s*["']todo/i },
];

const COMMENT_DIRECTIVE_PATTERNS: readonly LinePattern[] = [
  { code: 'suppression', label: 'forbidden eslint suppression', re: /\/\/\s*eslint-disable/ },
  { code: 'suppression', label: 'forbidden eslint suppression', re: /\/\*\s*eslint-disable/ },
  { code: 'suppression', label: 'forbidden TypeScript suppression', re: /\/\/.*@ts-ignore\b|\/\*[\s\S]*?@ts-ignore\b/ },
  { code: 'suppression', label: 'forbidden TypeScript suppression', re: /\/\/.*@ts-expect-error\b|\/\*[\s\S]*?@ts-expect-error\b/ },
  { code: 'unfinished', label: 'unfinished TODO marker', re: /\/\/\s*TODO\b/ },
  { code: 'unfinished', label: 'unfinished FIXME marker', re: /\/\/\s*FIXME\b/ },
  { code: 'unfinished', label: 'pending port marker', re: /\/\/\s*pending\s+port\b/i },
  { code: 'unfinished', label: 'placeholder marker', re: /\/\/\s*placeholder\b/i },
  { code: 'unfinished', label: 'rest-of-implementation marker', re: /\/\/\s*\.\.\.\s*(?:the\s+)?rest\b/i },
  { code: 'unfinished', label: 'deferred implementation marker', re: /\/\/\s*(?:rest|remainder) of (?:the )?(?:implementation|logic|code)\b/i },
  { code: 'unfinished', label: 'unfinished Python TODO marker', re: /^\s*#\s*(?:TODO|FIXME)\b/i },
];

const ZERO_LITERAL_SRC = '0(?:\\.0+)?(?:_?(?:f32|f64|i\\d+|u\\d+|isize|usize))?(?![\\d.eE_a-zA-Z])';

const DEGENERATE_MULTIPLY = [
  new RegExp(`\\b[A-Za-z_$][\\w$]*(?:\\s*\\.\\s*[A-Za-z_$][\\w$]*)*\\s*\\*\\s*${ZERO_LITERAL_SRC}`),
  new RegExp(`\\(\\s*[A-Za-z_$][\\w$]*(?:\\s*\\.\\s*[A-Za-z_$][\\w$]*)*\\s*\\)\\s*\\*\\s*${ZERO_LITERAL_SRC}`),
];

const DEGENERATE_ADD = [
  /\b[A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*\s*\+\s*0\.0+(?:_?(?:f32|f64))?(?![\d.eE_a-zA-Z])/,
];

const CONSTANT_RETURNS = new Set([
  '0', '0.0', '0.00', 'false', 'true', 'null', 'undefined', 'none', 'nil',
  "''", '""', '[]', '{}', 'vector3f::zero', 'default::default()',
]);

const GETTER_LIKE = /^(?:get|is|has|can|should|to[A-Z]|as[A-Z]|from[A-Z]|createDefault|default|empty|noop)/;

function excerptOf(line: string): string {
  return line.trim().replace(/\s+/g, ' ').slice(0, 180);
}

function addFinding(out: GateFinding[], code: string, label: string, line: number, text: string): void {
  out.push({ code, label, line, excerpt: excerptOf(text) });
}

function normalizeConstant(text: string): string {
  return text.trim().replace(/;+\s*$/, '').replace(/^return\s+/, '').replace(/\s+/g, '').toLowerCase();
}

function allowedStubName(name: string): boolean {
  return name === 'constructor' || name === '__init__' || GETTER_LIKE.test(name);
}

function scriptKindFor(relative: string): ts.ScriptKind {
  const ext = path.extname(relative).toLowerCase();
  if (ext === '.tsx' || ext === '.jsx') return ts.ScriptKind.TSX;
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function tsSource(relative: string, content: string): ts.SourceFile {
  return ts.createSourceFile(relative, content, ts.ScriptTarget.Latest, true, scriptKindFor(relative));
}

function isConstantTsExpression(expr: ts.Expression | undefined): boolean {
  if (!expr) return false;
  if (ts.isParenthesizedExpression(expr)) return isConstantTsExpression(expr.expression);
  if (ts.isNumericLiteral(expr)) return Number(expr.text) === 0;
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return expr.text.length === 0;
  if (expr.kind === ts.SyntaxKind.FalseKeyword || expr.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (expr.kind === ts.SyntaxKind.NullKeyword) return true;
  if (ts.isIdentifier(expr) && expr.text === 'undefined') return true;
  if (ts.isArrayLiteralExpression(expr)) return expr.elements.length === 0;
  if (ts.isObjectLiteralExpression(expr)) return expr.properties.length === 0;
  return false;
}

function scanTsStubFunctions(relative: string, content: string): GateFinding[] {
  const out: GateFinding[] = [];
  const source = tsSource(relative, content);

  const inspect = (name: string, body: ts.ConciseBody | undefined, offset: number): void => {
    if (!body || !name || allowedStubName(name)) return;
    const line = source.getLineAndCharacterOfPosition(offset).line + 1;
    const componentLike = /^[A-Z]/.test(name);
    if (ts.isBlock(body)) {
      const statements = body.statements;
      if (statements.length === 0) {
        addFinding(out, 'stub-function', 'empty function body', line, body.getText(source));
        return;
      }
      if (statements.length === 1) {
        const only = statements[0];
        if (ts.isReturnStatement(only)) {
          if (!only.expression) {
            addFinding(out, 'stub-function', 'empty return (stub body)', line, body.getText(source));
          } else if (isConstantTsExpression(only.expression)) {
            if (
              componentLike &&
              (only.expression.kind === ts.SyntaxKind.NullKeyword ||
                (ts.isIdentifier(only.expression) && only.expression.text === 'undefined'))
            ) {
              return;
            }
            addFinding(out, 'stub-function', 'constant-only function body', line, body.getText(source));
          }
        }
      }
      return;
    }
    if (isConstantTsExpression(body)) {
      if (
        componentLike &&
        (body.kind === ts.SyntaxKind.NullKeyword ||
          (ts.isIdentifier(body) && body.text === 'undefined'))
      ) {
        return;
      }
      addFinding(out, 'stub-function', 'constant-only function body', line, body.getText(source));
    }
  };

  const visit = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) {
      const name = node.name ? node.name.getText(source) : '';
      inspect(name, node.body, node.getStart(source));
    } else if (ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)) {
      const name = node.name ? node.name.getText(source) : '';
      if (ts.isGetAccessorDeclaration(node)) inspect(`get_${name}`, node.body, node.getStart(source));
    } else if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      ts.isArrowFunction(node.initializer)
    ) {
      inspect(node.name.text, node.initializer.body, node.getStart(source));
    }
    node.forEachChild(visit);
  };
  visit(source);
  return out;
}

function matchBraceBody(content: string, openIndex: number): string | null {
  let depth = 0;
  let mode: 'code' | 'line-comment' | 'block-comment' | 'double-string' = 'code';
  for (let i = openIndex; i < content.length; i += 1) {
    const ch = content[i];
    const next = content[i + 1];
    if (mode === 'line-comment') {
      if (ch === '\n') mode = 'code';
      continue;
    }
    if (mode === 'block-comment') {
      if (ch === '*' && next === '/') {
        mode = 'code';
        i += 1;
      }
      continue;
    }
    if (mode === 'double-string') {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === '"') mode = 'code';
      continue;
    }
    if (ch === '/' && next === '/') {
      mode = 'line-comment';
      i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      mode = 'block-comment';
      i += 1;
      continue;
    }
    if (ch === '"') {
      mode = 'double-string';
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return content.slice(openIndex + 1, i);
    }
  }
  return null;
}

function scanRustStubFunctions(content: string): GateFinding[] {
  const out: GateFinding[] = [];
  const re = /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+([A-Za-z_]\w*)\s*(?:<[^>]*>)?\s*\([^)]*\)\s*(?:->\s*[^{]+)?\{/gm;
  for (const match of content.matchAll(re)) {
    const name = match[1] ?? '';
    if (!name || allowedStubName(name)) continue;
    const open = (match.index ?? 0) + match[0].length - 1;
    const body = matchBraceBody(content, open);
    if (body === null) continue;
    const stripped = body.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '').trim();
    if (!stripped) {
      addFinding(out, 'stub-function', 'empty function body', offsetToLine(content, match.index ?? 0), match[0]);
      continue;
    }
    if (CONSTANT_RETURNS.has(normalizeConstant(stripped))) {
      addFinding(
        out,
        'stub-function',
        'constant-only function body',
        offsetToLine(content, match.index ?? 0),
        `${name}() { ${stripped} }`,
      );
    }
  }
  return out;
}

function scanPythonStubs(content: string): GateFinding[] {
  const out: GateFinding[] = [];
  const normalized = content.replace(/\r\n/g, '\n');
  const singleLineRe = /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\([^)]*\)\s*(?:->\s*[^:]+)?:\s*(pass|\.\.\.|return\s+(?:0(?:\.0+)?|False|True|None|""|''|\[\]|\{\}))\s*$/gm;
  for (const match of normalized.matchAll(singleLineRe)) {
    const name = match[1] ?? '';
    if (!name || allowedStubName(name)) continue;
    addFinding(out, 'stub-function', 'empty function body', offsetToLine(normalized, match.index ?? 0), match[0]);
  }
  const lines = normalized.split('\n');
  const defHeadRe = /^([ \t]*)(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\([^)]*\)\s*(?:->\s*[^:]+)?:\s*(?:#.*)?$/;
  const stubBodyRe = /^(?:pass|\.\.\.|return\s+(?:0(?:\.0+)?|False|True|None|""|''|\[\]|\{\}))\s*(?:#.*)?$/;
  for (let i = 0; i < lines.length; i += 1) {
    const head = defHeadRe.exec(lines[i]);
    if (!head) continue;
    const baseIndent = head[1].length;
    const name = head[2] ?? '';
    if (!name || allowedStubName(name)) continue;
    const bodyLines: string[] = [];
    for (let j = i + 1; j < lines.length; j += 1) {
      const candidate = lines[j];
      const trimmed = candidate.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const indent = candidate.length - candidate.trimStart().length;
      if (indent <= baseIndent) break;
      bodyLines.push(trimmed);
      if (bodyLines.length > 2) break;
    }
    if (bodyLines.length === 1 && stubBodyRe.test(bodyLines[0])) {
      const label = bodyLines[0].startsWith('return') ? 'constant-only function body' : 'empty function body';
      addFinding(out, 'stub-function', label, i + 1, `${lines[i].trim()} ${bodyLines[0]}`);
    }
  }
  return out;
}

function scanGoStubs(content: string): GateFinding[] {
  const out: GateFinding[] = [];
  const re = /func\s+([A-Za-z_]\w*)\s*\([^)]*\)(?:\s*[^{]+)?\{\s*(?:return\s+(?:0|0\.0|false|nil))?\s*\}/g;
  for (const match of content.matchAll(re)) {
    const name = match[1] ?? '';
    if (!name || allowedStubName(name)) continue;
    addFinding(out, 'stub-function', 'empty function body', offsetToLine(content, match.index ?? 0), match[0]);
  }
  return out;
}

function scanSourceViews(content: string, ext: string): {
  rawLines: string[];
  codeOnlyLines: string[];
  commentStrippedLines: string[];
  stringStrippedLines: string[];
} {
  const normalized = content.replace(/\r\n/g, '\n');
  const codeOnly: string[] = [];
  const commentStripped: string[] = [];
  const stringStripped: string[] = [];
  const isRust = ext === '.rs';
  const isHashCommentLang = ext === '.py' || ext === '.rb';
  let mode: 'code' | 'line' | 'block' | 'double' | 'single' | 'template' = 'code';

  const pushAll = (codeCh: string, noCommentCh: string, noStringCh: string): void => {
    codeOnly.push(codeCh);
    commentStripped.push(noCommentCh);
    stringStripped.push(noStringCh);
  };

  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i];
    const next = normalized[i + 1];
    if (mode === 'line') {
      if (ch === '\n') {
        mode = 'code';
        pushAll('\n', '\n', '\n');
      } else {
        pushAll(' ', ' ', ch);
      }
      continue;
    }
    if (mode === 'block') {
      if (ch === '*' && next === '/') {
        pushAll('  ', '  ', '*/');
        mode = 'code';
        i += 1;
      } else {
        pushAll(ch === '\n' ? '\n' : ' ', ch === '\n' ? '\n' : ' ', ch);
      }
      continue;
    }
    if (mode === 'double' || mode === 'single' || mode === 'template') {
      if (ch === '\\') {
        const escaped = next ?? '';
        pushAll('  ', `\\${escaped}`, '  ');
        i += 1;
        continue;
      }
      const closer = mode === 'double' ? '"' : mode === 'single' ? "'" : '`';
      if (ch === closer) mode = 'code';
      const blank = ch === '\n' ? '\n' : ' ';
      pushAll(blank, ch, blank);
      continue;
    }
    if (ch === '/' && next === '/') {
      mode = 'line';
      pushAll('  ', '  ', '//');
      i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      mode = 'block';
      pushAll('  ', '  ', '/*');
      i += 1;
      continue;
    }
    if (isHashCommentLang && ch === '#') {
      mode = 'line';
      pushAll(' ', ' ', '#');
      continue;
    }
    if (ch === '"') {
      mode = 'double';
      pushAll(' ', '"', ' ');
      continue;
    }
    if (ch === "'") {
      const isRustLifetime = isRust && next !== '\\' && normalized[i + 2] !== "'";
      if (!isRustLifetime) {
        mode = 'single';
        pushAll(' ', "'", ' ');
        continue;
      }
    }
    if (ch === '`') {
      mode = 'template';
      pushAll(' ', '`', ' ');
      continue;
    }
    pushAll(ch, ch, ch);
  }

  return {
    rawLines: normalized.split('\n'),
    codeOnlyLines: codeOnly.join('').split('\n'),
    commentStrippedLines: commentStripped.join('').split('\n'),
    stringStrippedLines: stringStripped.join('').split('\n'),
  };
}

export function scanForbiddenConstructs(relative: string, content: string): GateFinding[] {
  const ext = path.extname(relative).toLowerCase();
  if (!SOURCE_EXTENSIONS.has(ext)) return [];
  const findings: GateFinding[] = [];
  const { rawLines, codeOnlyLines, commentStrippedLines, stringStrippedLines } = scanSourceViews(content, ext);
  for (let index = 0; index < rawLines.length; index += 1) {
    const rawLine = rawLines[index];
    const codeLine = codeOnlyLines[index] ?? '';
    const noCommentLine = commentStrippedLines[index] ?? '';
    const noStringLine = stringStrippedLines[index] ?? '';
    for (const pattern of CODE_ONLY_PATTERNS) {
      if (pattern.re.test(codeLine)) addFinding(findings, pattern.code, pattern.label, index + 1, rawLine);
    }
    for (const pattern of COMMENT_STRIPPED_CODE_PATTERNS) {
      if (pattern.re.test(noCommentLine)) addFinding(findings, pattern.code, pattern.label, index + 1, rawLine);
    }
    for (const pattern of COMMENT_DIRECTIVE_PATTERNS) {
      if (pattern.re.test(noStringLine)) addFinding(findings, pattern.code, pattern.label, index + 1, rawLine);
    }
    for (const re of DEGENERATE_MULTIPLY) {
      if (re.test(codeLine)) addFinding(findings, 'degenerate-math', 'degenerate multiply-by-zero expression', index + 1, rawLine);
    }
    for (const re of DEGENERATE_ADD) {
      if (re.test(codeLine)) addFinding(findings, 'degenerate-math', 'degenerate add-zero expression', index + 1, rawLine);
    }
  }
  if (TS_EXTENSIONS.has(ext)) findings.push(...scanTsStubFunctions(relative, content));
  else if (ext === '.rs') findings.push(...scanRustStubFunctions(content));
  else if (ext === '.py') findings.push(...scanPythonStubs(content));
  else if (ext === '.go') findings.push(...scanGoStubs(content));

  const seen = new Set<string>();
  return findings.filter((finding) => {
    const key = `${finding.code}|${finding.label}|${finding.line}|${finding.excerpt}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function sanitizeCodeText(content: string, ext = ''): string {
  return scanSourceViews(content, ext).codeOnlyLines.join('\n');
}

function countMatches(text: string, re: RegExp): number {
  return text.match(re)?.length ?? 0;
}

export function structuralMetrics(relative: string, content: string): StructuralMetrics {
  const ext = path.extname(relative).toLowerCase();
  const sanitized = sanitizeCodeText(content, ext);
  const nonEmptyLines = content.replace(/\r\n/g, '\n').split('\n').filter((line) => line.trim().length > 0).length;
  const codeLines = sanitized.split('\n').filter((line) => line.trim().length > 0).length;
  let functions = 0;
  let branches = 0;
  let cyclomaticTotal = 0;

  if (TS_EXTENSIONS.has(ext)) {
    const metrics = functionMetrics(content, relative);
    functions = metrics.length;
    cyclomaticTotal = metrics.reduce((sum, metric) => sum + metric.cyclomatic, 0);
    branches = metrics.reduce((sum, metric) => sum + Math.max(0, metric.cyclomatic - 1), 0);
  } else {
    functions = countMatches(sanitized, /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:fn|def|func|fun|function)\s+[A-Za-z_]\w*/gm);
    branches = countMatches(sanitized, /\b(?:if|else\s+if|elif|match|switch|case|for|while|loop|catch)\b/g);
    cyclomaticTotal = functions + branches;
  }

  const operators = countMatches(sanitized, /[+\-*/%<>=!&|^~]+/g);
  const complexityDensity =
    codeLines > 0 ? Math.round(((functions * 3 + branches * 2 + operators) / codeLines) * 10000) / 10000 : 0;

  return { codeLines, nonEmptyLines, functions, branches, operators, cyclomaticTotal, complexityDensity };
}

export function compareComplexity(previous: StructuralMetrics, next: StructuralMetrics): ComplexityCheck {
  const reasons: string[] = [];
  const ratioDrop =
    previous.complexityDensity > 0
      ? Math.round((1 - next.complexityDensity / previous.complexityDensity) * 10000) / 10000
      : 0;
  const lineDrop = previous.codeLines > 0 ? 1 - next.codeLines / previous.codeLines : 0;
  const functionDrop = previous.functions - next.functions;

  if (previous.functions >= 2 && next.functions === 0) {
    reasons.push(`all ${previous.functions} function(s) disappeared from the payload`);
  }
  if (
    previous.codeLines >= 12 &&
    ratioDrop >= 0.35 &&
    (lineDrop >= 0.15 || functionDrop >= 1)
  ) {
    reasons.push(
      `structural complexity density fell ${(ratioDrop * 100).toFixed(1)}% ` +
        `(${previous.complexityDensity} → ${next.complexityDensity}) while code lines went ` +
        `${previous.codeLines} → ${next.codeLines} and functions ${previous.functions} → ${next.functions}`,
    );
  }
  if (next.codeLines > 0 && previous.codeLines >= 12 && next.codeLines <= 3) {
    reasons.push(`payload collapsed to ${next.codeLines} code line(s) from ${previous.codeLines}`);
  }

  return { suspicious: reasons.length > 0, ratioDrop, reasons, previous, next };
}

export function syntaxErrors(relative: string, content: string): string[] {
  const ext = path.extname(relative).toLowerCase();
  if (TS_EXTENSIONS.has(ext)) {
    const source = tsSource(relative, content);
    const diagnostics = (source as unknown as { parseDiagnostics?: ts.Diagnostic[] }).parseDiagnostics ?? [];
    return diagnostics
      .filter((diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error)
      .slice(0, 10)
      .map((diagnostic) => {
        const line = diagnostic.start !== undefined
          ? source.getLineAndCharacterOfPosition(diagnostic.start).line + 1
          : 1;
        return `L${line}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, ' ')}`;
      });
  }
  if (ext === '.json') {
    try {
      JSON.parse(content);
      return [];
    } catch (error) {
      return [error instanceof Error ? error.message : 'invalid JSON'];
    }
  }
  const issue = delimiterIssue(content, ext);
  return issue ? [issue] : [];
}

function delimiterIssue(content: string, ext = ''): string | null {
  const sanitized = sanitizeCodeText(content, ext);
  const stack: Array<{ open: string; line: number }> = [];
  const pairs: Record<string, string> = { '}': '{', ')': '(', ']': '[' };
  let line = 1;
  for (const ch of sanitized) {
    if (ch === '\n') {
      line += 1;
      continue;
    }
    if (ch === '{' || ch === '(' || ch === '[') {
      stack.push({ open: ch, line });
      continue;
    }
    const expected = pairs[ch];
    if (!expected) continue;
    const top = stack.pop();
    if (!top || top.open !== expected) {
      return `L${line}: unmatched closing "${ch}"`;
    }
  }
  if (stack.length > 0) {
    const top = stack[stack.length - 1];
    return `L${top.line}: unclosed "${top.open}"`;
  }
  return null;
}

function importedSpecifiers(relative: string, content: string): string[] {
  const ext = path.extname(relative).toLowerCase();
  if (TS_EXTENSIONS.has(ext)) {
    try {
      return ts.preProcessFile(content, true, true).importedFiles
        .map((entry) => entry.fileName.trim())
        .filter(Boolean);
    } catch {
      return [];
    }
  }
  return [];
}

function resolveRelativeImport(root: string, relative: string, specifier: string): boolean {
  if (!specifier.startsWith('.')) return true;
  const clean = specifier.split('?')[0].split('#')[0];
  const base = path.resolve(path.dirname(path.resolve(root, relative)), clean);
  const suffixes = ['', '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.json', '.css', '.scss', '.svg', '.png', '.jpg', '.webp'];
  const candidates: string[] = [];
  for (const suffix of suffixes) candidates.push(`${base}${suffix}`);
  for (const suffix of ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']) {
    candidates.push(path.join(base, `index${suffix}`));
  }
  if (base.endsWith('.js')) {
    const stem = base.slice(0, -3);
    for (const suffix of ['.ts', '.tsx', '.js', '.jsx']) candidates.push(`${stem}${suffix}`);
  }
  return candidates.some((candidate) => {
    try {
      return statSync(candidate).isFile();
    } catch {
      return false;
    }
  });
}

export function findNewUnresolvedRelativeImports(
  root: string,
  relative: string,
  nextContent: string,
  previousContent: string | null,
): string[] {
  const specifiers = importedSpecifiers(relative, nextContent);
  if (specifiers.length === 0) return [];
  const previous = previousContent ? new Set(importedSpecifiers(relative, previousContent)) : new Set<string>();
  const unresolved = specifiers
    .filter((specifier) => specifier.startsWith('.') && !previous.has(specifier))
    .filter((specifier) => !resolveRelativeImport(root, relative, specifier));
  return [...new Set(unresolved)].slice(0, 8);
}

export function functionNames(relative: string, content: string): string[] {
  const ext = path.extname(relative).toLowerCase();
  if (TS_EXTENSIONS.has(ext)) return functionMetrics(content, relative).map((metric) => metric.name);
  const names: string[] = [];
  const re = /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:fn|def|func|fun|function)\s+([A-Za-z_]\w*)/gm;
  for (const match of content.matchAll(re)) {
    if (match[1]) names.push(match[1]);
  }
  return names;
}

function scopedDuplicateFunctionKeys(relative: string, content: string): Map<string, { display: string; count: number }> {
  const counts = new Map<string, { display: string; count: number }>();
  const bump = (key: string, display: string): void => {
    if (!display || display === '(anonymous)') return;
    const existing = counts.get(key);
    if (existing) existing.count += 1;
    else counts.set(key, { display, count: 1 });
  };
  const ext = path.extname(relative).toLowerCase();
  if (TS_EXTENSIONS.has(ext)) {
    const source = tsSource(relative, content);
    for (const stmt of source.statements) {
      if (ts.isFunctionDeclaration(stmt) && stmt.body && stmt.name) {
        bump(`top:${stmt.name.text}`, stmt.name.text);
      } else if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (
            ts.isIdentifier(decl.name) &&
            decl.initializer &&
            (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))
          ) {
            bump(`top:${decl.name.text}`, decl.name.text);
          }
        }
      } else if (ts.isClassDeclaration(stmt)) {
        const classId = stmt.name ? stmt.name.text : `anon@${stmt.getStart(source)}`;
        for (const member of stmt.members) {
          if (!ts.isMethodDeclaration(member) || !member.body || !member.name) continue;
          const memberName = ts.isIdentifier(member.name) || ts.isStringLiteral(member.name)
            ? member.name.text
            : member.name.getText(source);
          const isStatic = member.modifiers?.some((mod) => mod.kind === ts.SyntaxKind.StaticKeyword) === true;
          bump(`class:${classId}:${isStatic ? 'static:' : ''}${memberName}`, memberName);
        }
      }
    }
    return counts;
  }
  const re = /^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:fn|def|func|fun|function)\s+([A-Za-z_]\w*)/gm;
  for (const match of content.replace(/\r\n/g, '\n').matchAll(re)) {
    if (match[1]) bump(`top:${match[1]}`, match[1]);
  }
  return counts;
}

export function findNewDuplicateSymbols(
  relative: string,
  nextContent: string,
  previousContent: string | null,
): string[] {
  const nextCounts = scopedDuplicateFunctionKeys(relative, nextContent);
  const previousCounts = previousContent ? scopedDuplicateFunctionKeys(relative, previousContent) : null;
  const duplicates: string[] = [];
  for (const [key, entry] of nextCounts) {
    const prev = previousCounts?.get(key)?.count ?? 0;
    if (entry.count > 1 && entry.count > prev) duplicates.push(entry.display);
  }
  return [...new Set(duplicates)].slice(0, 10);
}

function findingKey(finding: GateFinding): string {
  return `${finding.code}|${finding.label}|${finding.excerpt}`;
}

export function newFindingsOnly(next: GateFinding[], previous: GateFinding[]): GateFinding[] {
  const budget = new Map<string, number>();
  for (const finding of previous) {
    const key = findingKey(finding);
    budget.set(key, (budget.get(key) ?? 0) + 1);
  }
  const out: GateFinding[] = [];
  for (const finding of next) {
    const key = findingKey(finding);
    const remaining = budget.get(key) ?? 0;
    if (remaining > 0) {
      budget.set(key, remaining - 1);
      continue;
    }
    out.push(finding);
  }
  return out;
}

export function analyzePreCommitPayload(input: {
  root: string;
  relative: string;
  nextContent: string;
  previousContent: string | null;
}): PreCommitGateResult {
  const { root, relative, nextContent, previousContent } = input;
  const emptyMetrics: StructuralMetrics = {
    codeLines: 0, nonEmptyLines: 0, functions: 0, branches: 0, operators: 0,
    cyclomaticTotal: 0, complexityDensity: 0,
  };
  if (!isHarnessSourceFile(relative)) {
    return {
      ok: true,
      findings: [],
      metrics: emptyMetrics,
      duplicateSymbols: [],
      unresolvedImports: [],
      syntaxErrors: [],
    };
  }

  const all = scanForbiddenConstructs(relative, nextContent);
  const previous = previousContent ? scanForbiddenConstructs(relative, previousContent) : [];
  const findings = newFindingsOnly(all, previous);
  const metrics = structuralMetrics(relative, nextContent);
  const complexity = previousContent ? compareComplexity(structuralMetrics(relative, previousContent), metrics) : undefined;
  const duplicateSymbols = findNewDuplicateSymbols(relative, nextContent, previousContent);
  const unresolvedImports = findNewUnresolvedRelativeImports(root, relative, nextContent, previousContent);
  const syntax = syntaxErrors(relative, nextContent);

  const ok =
    findings.length === 0 &&
    duplicateSymbols.length === 0 &&
    unresolvedImports.length === 0 &&
    syntax.length === 0 &&
    complexity?.suspicious !== true;

  return {
    ok,
    findings,
    metrics,
    complexity,
    duplicateSymbols,
    unresolvedImports,
    syntaxErrors: syntax,
  };
}
