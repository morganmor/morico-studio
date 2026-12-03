/**
 * Non-blocking harness supervision wired into the tool pipeline.
 *
 * Pre-execute records mutation targets and their pre-write content. It NEVER
 * rejects a write/edit/delete/shell command under any circumstance.
 *
 * Transform reads the mutation back from disk, always refreshes the dependency
 * graph and the LSP cache, and (in Strict mode only) appends a
 * `── HARNESS SUPERVISORY ADVISORY ──` block with compiler/structural notes.
 * Nothing is rolled back, rewritten, auto-wired or locked.
 */

import path from 'node:path';
import type { HarnessToolResult } from './tools/shared.js';
import {
  requireWorkspace,
  resolveAddonsSrcTarget,
  str,
} from './tools/shared.js';
import { isInsideRoot } from './workspace.js';
import type { PipelineCall, ToolHook, ToolPipelineError } from './pipeline.js';
import { isHarnessTypeScriptFile } from './harness-gate.js';
import {
  isHarnessOpenFree,
  normalizeHarnessPath,
} from './harness-state.js';
import {
  captureTypeScriptDiagnostics,
  collectSupervisoryAdvisory,
  formatSupervisoryAdvisory,
  hasNodeModules,
  readFileSafe,
  type MutationRecord,
} from './harness-verify.js';
import { invalidateDepsGraph } from './deps.js';
import { bumpFileVersion } from './lsp-service.js';
import { parsePatch } from './tools/patch.js';

const MUTATION_TOOLS = new Set([
  'write', 'overwrite', 'apply_patch',
  'edit_file', 'multi_edit', 'edit_lines', 'edit_between', 'insert_at_line', 'layout_edit',
  'delete', 'move', 'rename', 'copy', 'download',
]);

interface MutationTarget {
  relative: string;
  absolute: string;
}

function toPosix(value: string): string {
  return value.split('\\').join('/');
}

function samePath(left: string, right: string): boolean {
  const a = normalizeHarnessPath(left);
  const b = normalizeHarnessPath(right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function workspaceRootOf(call: PipelineCall): string | null {
  try {
    return requireWorkspace(call.ctx).root;
  } catch {
    return null;
  }
}

function resolveTarget(root: string, raw: string): { relative: string; absolute: string } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const addons = resolveAddonsSrcTarget(trimmed);
  if (addons) return { relative: toPosix(addons.relative), absolute: addons.absolute };
  const absolute = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(root, trimmed);
  const relative = isInsideRoot(absolute, root) ? toPosix(path.relative(root, absolute)) : toPosix(trimmed);
  return { relative, absolute };
}

function collectTargets(call: PipelineCall, root: string): MutationTarget[] {
  const out: MutationTarget[] = [];
  const pushTarget = (raw: string): void => {
    const resolved = resolveTarget(root, raw);
    if (!resolved) return;
    if (out.some((entry) => samePath(entry.relative, resolved.relative))) return;
    out.push({ relative: resolved.relative, absolute: resolved.absolute });
  };

  if (call.name === 'apply_patch') {
    const patch = str(call.args, 'patch');
    try {
      const parsed = parsePatch(patch);
      for (const file of parsed.files) {
        const target = file.newPath || file.oldPath;
        if (target && target !== '/dev/null') pushTarget(target);
      }
    } catch {
      return [];
    }
    return out;
  }

  if (call.name === 'move' || call.name === 'copy') {
    pushTarget(str(call.args, 'from'));
    pushTarget(str(call.args, 'to'));
    return out;
  }
  if (call.name === 'rename') {
    const rawPath = str(call.args, 'path');
    pushTarget(rawPath);
    const name = str(call.args, 'name').trim();
    if (rawPath && name) {
      const normalized = rawPath.replace(/\\/g, '/');
      const parent = normalized.includes('/') ? normalized.slice(0, normalized.lastIndexOf('/')) : '';
      pushTarget(parent ? `${parent}/${name}` : name);
    }
    return out;
  }

  const rawPath = str(call.args, 'path');
  if (rawPath) pushTarget(rawPath);
  return out;
}

export const harnessEnforcementHook: ToolHook = {
  name: 'harnessEnforcement',
  async preExecute(call: PipelineCall): Promise<ToolPipelineError | null> {
    const root = workspaceRootOf(call);
    if (!root) return null;

    // Every mutation is allowed through to disk. We only record targets and
    // pre-write content so the transform can report a non-blocking advisory.
    if (!MUTATION_TOOLS.has(call.name)) return null;
    if (call.args.dryRun === true) return null;

    const targets = collectTargets(call, root);
    if (targets.length === 0) return null;

    const records: MutationRecord[] = targets.map((target) => ({
      relative: target.relative,
      absolute: target.absolute,
      before: readFileSafe(target.absolute),
      after: null,
      tool: call.name,
    }));
    call.harnessMutations = records;

    if (hasNodeModules(root)) {
      call.harnessDiagnosticsBefore = new Map();
      for (const record of records) {
        if (!isHarnessTypeScriptFile(record.relative) || record.before === null) continue;
        call.harnessDiagnosticsBefore.set(
          record.relative,
          captureTypeScriptDiagnostics(root, record.absolute),
        );
      }
    }
    return null;
  },
  postExecute(): void {
    // All state settling happens in the transform; there is nothing to release.
  },
};

function applyHarnessPostWrite(call: PipelineCall, result: HarnessToolResult): HarnessToolResult {
  if (!result.ok || result.isError) return result;
  if (!call.harnessMutations || call.harnessMutations.length === 0) return result;
  if (call.args.dryRun === true) return result;
  const root = workspaceRootOf(call);
  if (!root) return result;

  // Dependency graph and language service stay fresh for every policy mode.
  invalidateDepsGraph(root);

  const records: MutationRecord[] = call.harnessMutations.map((record) => {
    const after = readFileSafe(record.absolute);
    return { ...record, after, changed: after !== record.before };
  });
  call.harnessMutations = records;
  for (const record of records) bumpFileVersion(record.absolute);

  // OpenFree is silent: no advisory, no extra inspection.
  if (isHarnessOpenFree(call.ctx.sessionId)) return result;

  const notes: string[] = [];
  for (const record of records) {
    if (record.changed === false) continue;
    const baseline = call.harnessDiagnosticsBefore?.get(record.relative) ?? null;
    notes.push(...collectSupervisoryAdvisory(root, record, baseline));
  }
  if (notes.length === 0) return result;

  return {
    ...result,
    text: `${result.text}\n\n${formatSupervisoryAdvisory(notes)}`,
  };
}

export const harnessPostWriteHook: ToolHook = {
  name: 'harnessPostWrite',
  async preExecute(): Promise<ToolPipelineError | null> {
    return null;
  },
  transform(call: PipelineCall, result: HarnessToolResult): HarnessToolResult {
    if (!result.ok || result.isError) return result;
    if (!call.harnessMutations || call.harnessMutations.length === 0) return result;
    try {
      return applyHarnessPostWrite(call, result);
    } catch {
      // A supervision failure must never turn a successful write into an error.
      return result;
    }
  },
  postExecute(): void {
    // Nothing to settle.
  },
};
