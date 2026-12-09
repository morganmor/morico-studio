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

import type { HarnessToolResult } from './tools/shared.js';
import { requireWorkspace } from './tools/shared.js';
import type { PipelineCall, ToolHook, ToolPipelineError } from './pipeline.js';
import { isHarnessTypeScriptFile } from './harness-gate.js';
import { isHarnessOpenFree } from './harness-state.js';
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
import { describeToolMutation } from './mutationTools.js';

const SUPERVISED_MUTATION_TOOLS = new Set([
  'write', 'overwrite', 'apply_patch',
  'edit_file', 'multi_edit', 'edit_lines', 'edit_between', 'insert_at_line',
  'delete', 'move', 'rename', 'copy', 'download',
]);

function workspaceRootOf(call: PipelineCall): string | null {
  try {
    return requireWorkspace(call.ctx).root;
  } catch {
    return null;
  }
}

export const harnessEnforcementHook: ToolHook = {
  name: 'harnessEnforcement',
  async preExecute(call: PipelineCall): Promise<ToolPipelineError | null> {
    const root = workspaceRootOf(call);
    if (!root) return null;

    // Every mutation is allowed through to disk. We only record targets and
    // pre-write content so the transform can report a non-blocking advisory.
    if (!SUPERVISED_MUTATION_TOOLS.has(call.name)) return null;
    if (call.args.dryRun === true) return null;

    const targets = describeToolMutation(call.name, call.args, root).targets;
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
