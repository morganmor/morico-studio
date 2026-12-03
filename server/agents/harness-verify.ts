/**
 * Non-destructive post-write supervision.
 *
 * Strict mode is an ADVISOR: after a mutation lands on disk this module reads
 * the file back, runs cheap structural checks (TODO/stub/degenerate constructs,
 * syntax) and, when the workspace has dependencies installed, diffs TypeScript
 * compiler diagnostics against the pre-write baseline.
 *
 * It never writes, rewrites, auto-wires a barrel, rolls back a transaction or
 * locks a path. Findings are returned as plain notes for the caller to append
 * to the tool result; the mutation itself always stands.
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import * as ts from 'typescript';
import {
  isHarnessSourceFile,
  isHarnessTypeScriptFile,
  newFindingsOnly,
  scanForbiddenConstructs,
  syntaxErrors,
} from './harness-gate.js';
import { getLanguageService } from './lsp-service.js';
import { isHarnessScratchPath } from './harness-state.js';

export interface MutationRecord {
  relative: string;
  absolute: string;
  before: string | null;
  after: string | null;
  tool: string;
  changed?: boolean;
}

const diagnosticCaptureCache = new Map<string, { mtimeMs: number; signatures: Set<string> }>();

export function readFileSafe(absolute: string): string | null {
  try {
    return readFileSync(absolute, 'utf8');
  } catch {
    return null;
  }
}

/**
 * The compiler probe is only meaningful when dependencies are installed. Walk
 * a few directories up so a workspace nested inside a monorepo still resolves.
 */
export function hasNodeModules(root: string): boolean {
  let dir = path.resolve(root);
  for (let depth = 0; depth < 4; depth += 1) {
    if (existsSync(path.join(dir, 'node_modules'))) return true;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return false;
}

export function collectTypeScriptDiagnostics(root: string, absolute: string): string[] {
  if (!isHarnessTypeScriptFile(absolute)) return [];
  try {
    const service = getLanguageService(absolute, root);
    const diagnostics = [
      ...service.getSyntacticDiagnostics(absolute),
      ...service.getSemanticDiagnostics(absolute),
    ];
    const errors = diagnostics
      .filter((diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error)
      .map((diagnostic) => {
        const file = diagnostic.file;
        let location = '';
        if (file && diagnostic.start !== undefined) {
          const pos = file.getLineAndCharacterOfPosition(diagnostic.start);
          location = `${pos.line + 1}:${pos.character + 1} `;
        }
        return `${location}TS${diagnostic.code}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, ' ')}`;
      });
    const unique = [...new Set(errors)];
    try {
      diagnosticCaptureCache.set(absolute, { mtimeMs: statSync(absolute).mtimeMs, signatures: new Set(unique) });
    } catch {
      // The file may have been removed between read and diagnostic collection.
    }
    return unique;
  } catch (error) {
    return [`compiler probe failed: ${error instanceof Error ? error.message : String(error)}`];
  }
}

export function captureTypeScriptDiagnostics(root: string, absolute: string): Set<string> {
  let mtimeMs = 0;
  try {
    mtimeMs = statSync(absolute).mtimeMs;
  } catch {
    return new Set();
  }
  const cached = diagnosticCaptureCache.get(absolute);
  if (cached && cached.mtimeMs === mtimeMs) return new Set(cached.signatures);
  const signatures = new Set(collectTypeScriptDiagnostics(root, absolute));
  diagnosticCaptureCache.set(absolute, { mtimeMs, signatures });
  return signatures;
}

/**
 * Returns a de-duplicated list of advisory notes for one changed file. An empty
 * array means the file looks clean and no advisory should be shown.
 */
export function collectSupervisoryAdvisory(
  root: string,
  record: MutationRecord,
  baseline: Set<string> | null = null,
): string[] {
  if (record.changed === false) return [];
  if (isHarnessScratchPath(record.relative)) return [];
  if (!existsSync(record.absolute)) return [];
  const content = readFileSafe(record.absolute);
  if (content === null) return [];

  const notes: string[] = [];

  if (isHarnessSourceFile(record.relative)) {
    const beforeFindings = record.before ? scanForbiddenConstructs(record.relative, record.before) : [];
    const afterFindings = scanForbiddenConstructs(record.relative, content);
    for (const finding of newFindingsOnly(afterFindings, beforeFindings).slice(0, 6)) {
      notes.push(`${record.relative}: L${finding.line} ${finding.label}`);
    }
    for (const issue of syntaxErrors(record.relative, content).slice(0, 4)) {
      notes.push(`${record.relative}: syntax ${issue}`);
    }
  }

  if (isHarnessTypeScriptFile(record.relative) && hasNodeModules(root)) {
    const errors = collectTypeScriptDiagnostics(root, record.absolute);
    for (const error of errors) {
      if (baseline?.has(error)) continue;
      notes.push(`${record.relative}: ${error}`);
    }
  }

  return [...new Set(notes)].slice(0, 12);
}

export function formatSupervisoryAdvisory(notes: string[]): string {
  return [
    '── HARNESS SUPERVISORY ADVISORY ──',
    ...notes.map((note) => `• ${note}`),
    'Advisory only: the file is already saved on disk. Nothing was rolled back, rewritten or locked.',
  ].join('\n');
}
