import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

import {
  TODO_DELIVERY_MAX_FILES_PER_CALL,
  analyzeCodeLines,
  evaluateTodoContracts,
  evaluateTodoDeliveryBatch,
  evaluateTodoDeliveryProgress,
  extractFileBasename,
  formatContractSpecSummary,
  formatContractsSpecSummary,
  getTodoContracts,
  getTodoDeliveryRequirements,
  matchesExpectedFile,
  normalizeFilePathForMatch,
  type CodeLineStats,
  type TodoContract,
  type TodoContractChecks,
  type TodoDeliveredFile,
  type TodoDeliveryRequirement,
} from '../../../shared/todoContract.js';
import type { HarnessToolResult, AgentToolContext } from './shared.js';
import {
  str,
  truncateOutput,
  requireGoalSession,
  requireWorkspace,
  resolveAddonsSrcTarget,
} from './shared.js';
import {
  addTodoScopeFiles,
  createTodo,
  getTodoById,
  listTodos,
  recordTodoDeliveredFiles,
  updateTodo,
  targetStateOf,
  type Todo,
  type TodoPatch,
  type TodoState,
} from '../../todos/store.js';
import { listUnresolvedDiagnostics } from '../diagnostics-ledger.js';
import { requestOperatorGate } from '../operatorGates.js';
import { isInsideRoot } from '../workspace.js';

const STATE_MARK: Record<TodoState, string> = {
  pending: ' ',
  in_progress: '~',
  completed: 'x',
};

/**
 * Intentionally hides contract, forceLock, createdBy, and submission metadata so
 * unwritten contracts stay completely invisible to the model until triggered.
 */
function renderTodoSummary(todo: Todo): string {
  const live = todo.state === 'in_progress' && todo.activeForm ? ' — doing: ' + todo.activeForm : '';
  let line = '- [' + STATE_MARK[todo.state] + '] (' + todo.id + ') [' + todo.priority + '] ' + todo.text + live;
  if (todo.notes) line += '\n  notes: ' + todo.notes;
  return line;
}

function buildFilePreview(content: string): string {
  return content.replace(/\r\n/g, '\n');
}

const CODE_LINE_RULE = 'Only pure code lines count: comments, doc comments, docstrings, and blank lines are excluded.';

function formatContractRequirements(contract: TodoContract): string[] {
  const lines = [`- Expected file: ${contract.expectedFile}`];
  if (contract.minLines !== null) lines.push(`- Minimum code lines: ${contract.minLines}`);
  if (contract.maxLines !== null) lines.push(`- Maximum code lines: ${contract.maxLines}`);
  if (contract.minLines !== null || contract.maxLines !== null) lines.push(`- ${CODE_LINE_RULE}`);
  return lines;
}

function formatAllContractRequirements(contracts: TodoContract[]): string[] {
  if (contracts.length <= 1) {
    return contracts[0] ? formatContractRequirements(contracts[0]) : [];
  }
  const lines: string[] = [];
  let hasLineBounds = false;
  for (let i = 0; i < contracts.length; i += 1) {
    const contract = contracts[i];
    const bounds: string[] = [];
    if (contract.minLines !== null) {
      bounds.push(`Minimum code lines: ${contract.minLines}`);
      hasLineBounds = true;
    }
    if (contract.maxLines !== null) {
      bounds.push(`Maximum code lines: ${contract.maxLines}`);
      hasLineBounds = true;
    }
    lines.push(
      bounds.length > 0
        ? `${i + 1}. Expected file: ${contract.expectedFile} (${bounds.join(', ')})`
        : `${i + 1}. Expected file: ${contract.expectedFile}`,
    );
  }
  if (hasLineBounds) lines.push(`- ${CODE_LINE_RULE}`);
  return lines;
}

function formatLineStats(stats: CodeLineStats): string {
  return `${stats.codeLines} code line(s); ${stats.commentLines} comment/doc and ${stats.blankLines} blank line(s) not counted; ${stats.totalLines} raw`;
}

function formatMismatchReasons(
  contract: TodoContract,
  checks: TodoContractChecks,
  submittedFile: string,
  stats: CodeLineStats,
): string[] {
  const reasons: string[] = [];
  if (!checks.fileNameMatches) {
    reasons.push(`File name mismatch: expected "${contract.expectedFile}", submitted "${submittedFile}".`);
  }
  if (!checks.minLinesOk) {
    reasons.push(`Code line count too low: submitted file has ${formatLineStats(stats)}; contract requires at least ${contract.minLines} code lines.`);
  }
  if (!checks.maxLinesOk) {
    reasons.push(`Code line count too high: submitted file has ${formatLineStats(stats)}; contract allows at most ${contract.maxLines} code lines.`);
  }
  return reasons;
}

function resolveContractFileOnDisk(
  rawFile: string,
  ctx: AgentToolContext,
):
  | {
      ok: true;
      absolute: string;
      relative: string;
      content: string;
      lineCount: number;
      lineStats: CodeLineStats;
      bytes: number;
      fileSize: number;
      fileMtimeMs: number;
    }
  | { ok: false; error: string } {
  const addons = resolveAddonsSrcTarget(rawFile);
  let absolute: string;
  let relative: string;

  if (addons) {
    absolute = addons.absolute;
    relative = addons.relative.replace(/\\/g, '/');
  } else {
    let root: string;
    try {
      root = requireWorkspace(ctx).root;
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : 'No active workspace selected.',
      };
    }
    absolute = path.resolve(root, rawFile);
    if (!isInsideRoot(absolute, root)) {
      return {
        ok: false,
        error: `Submitted file "${rawFile}" resolves outside the active workspace (${root}).`,
      };
    }
    relative = path.relative(root, absolute).replace(/\\/g, '/');
  }

  if (!existsSync(absolute)) {
    return {
      ok: false,
      error: `Submitted file "${relative}" does not exist on disk.`,
    };
  }
  let stat;
  try {
    stat = statSync(absolute);
  } catch (error) {
    return {
      ok: false,
      error: `Cannot stat submitted file "${relative}": ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (!stat.isFile()) {
    return {
      ok: false,
      error: `Submitted path "${relative}" is not a regular file.`,
    };
  }
  let content: string;
  try {
    content = readFileSync(absolute, 'utf8');
  } catch (error) {
    return {
      ok: false,
      error: `Cannot read submitted file "${relative}": ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const lineStats = analyzeCodeLines(content, relative);
  return {
    ok: true,
    absolute,
    relative,
    content,
    lineCount: lineStats.codeLines,
    lineStats,
    bytes: Buffer.byteLength(content, 'utf8'),
    fileSize: stat.size,
    fileMtimeMs: stat.mtimeMs,
  };
}

function verifyDeliveredFilesOnDisk(
  deliveredFiles: readonly TodoDeliveredFile[],
  ctx: AgentToolContext,
): {
  valid: TodoDeliveredFile[];
  invalidated: Array<{ file: string; reason: string }>;
  changed: boolean;
} {
  if (deliveredFiles.length === 0) {
    return { valid: [], invalidated: [], changed: false };
  }
  let workspaceRoot: string | null = null;
  try {
    workspaceRoot = requireWorkspace(ctx).root;
  } catch {
    workspaceRoot = null;
  }
  const valid: TodoDeliveredFile[] = [];
  const invalidated: Array<{ file: string; reason: string }> = [];
  let changed = false;

  for (const entry of deliveredFiles) {
    const addons = resolveAddonsSrcTarget(entry.file);
    let absolute: string;
    if (addons) {
      absolute = addons.absolute;
    } else if (workspaceRoot) {
      absolute = path.resolve(workspaceRoot, entry.file);
      if (!isInsideRoot(absolute, workspaceRoot)) {
        invalidated.push({ file: entry.file, reason: 'resolves outside active workspace' });
        continue;
      }
    } else {
      invalidated.push({ file: entry.file, reason: 'no active workspace selected' });
      continue;
    }
    if (!existsSync(absolute)) {
      invalidated.push({ file: entry.file, reason: 'file no longer exists on disk' });
      continue;
    }
    let stat;
    try {
      stat = statSync(absolute);
    } catch {
      invalidated.push({ file: entry.file, reason: 'file is unreadable on disk' });
      continue;
    }
    if (!stat.isFile()) {
      invalidated.push({ file: entry.file, reason: 'path is not a regular file' });
      continue;
    }
    if (
      entry.fileSize !== undefined &&
      entry.fileMtimeMs !== undefined &&
      stat.size === entry.fileSize &&
      stat.mtimeMs === entry.fileMtimeMs
    ) {
      valid.push(entry);
      continue;
    }
    let content: string;
    try {
      content = readFileSync(absolute, 'utf8');
    } catch {
      invalidated.push({ file: entry.file, reason: 'cannot read file content on disk' });
      continue;
    }
    const lineStats = analyzeCodeLines(content, entry.file);
    changed = true;
    valid.push({
      ...entry,
      lineCount: lineStats.codeLines,
      lineStats,
      fileSize: stat.size,
      fileMtimeMs: stat.mtimeMs,
    });
  }
  return { valid, invalidated, changed };
}

function formatUndeliveredRequirementsPreview(
  undelivered: readonly TodoDeliveryRequirement[],
  limit = 25,
): string[] {
  if (undelivered.length === 0) return [];
  const shown = undelivered.slice(0, limit);
  const lines: string[] = [];
  let hasBounds = false;
  for (let i = 0; i < shown.length; i += 1) {
    const req = shown[i];
    const parts: string[] = [];
    if (req.minLines !== null) {
      parts.push(`Minimum code lines: ${req.minLines}`);
      hasBounds = true;
    }
    if (req.maxLines !== null) {
      parts.push(`Maximum code lines: ${req.maxLines}`);
      hasBounds = true;
    }
    const tag = req.source === 'force_scope' ? ' [force scope]' : req.source === 'force_lock' ? ' [forced]' : '';
    lines.push(
      parts.length > 0
        ? `${i + 1}. Expected file: ${req.expectedFile} (${parts.join(', ')})${tag}`
        : `${i + 1}. Expected file: ${req.expectedFile}${tag}`,
    );
  }
  if (undelivered.length > limit) {
    lines.push(`... (+${undelivered.length - limit} more undelivered file(s) omitted)`);
  }
  if (hasBounds) lines.push(`- ${CODE_LINE_RULE}`);
  return lines;
}

export async function todoCreateTool(args: Record<string, unknown>, ctx: AgentToolContext): Promise<HarnessToolResult> {
  const sessionId = requireGoalSession(ctx);
  try {
    const todo = createTodo(sessionId, {
      text: args.text,
      priority: args.priority,
      notes: args.notes,
      activeForm: args.activeForm,
      createdBy: 'agent',
    });
    ctx.onTodosChanged?.(sessionId);
    return {
      ok: true,
      isError: false,
      text: 'Todo created (state: in_progress).\n' + renderTodoSummary(todo),
    };
  } catch (error) {
    return { ok: false, isError: true, text: error instanceof Error ? error.message : 'todo_create failed.' };
  }
}

function falseCompletionDenial(sessionId: string, todoId: string): string | null {
  const unresolved = listUnresolvedDiagnostics(sessionId);
  if (unresolved.length === 0) return null;
  const detail = unresolved.slice(0, 5).map((entry) => {
    const head = entry.items.slice(0, 3).map((item) => {
      return item.line + ':' + item.column + ' TS' + item.code + ' ' + item.message;
    });
    const more = entry.items.length > 3 ? ' (+' + (entry.items.length - 3) + ' more)' : '';
    return '  ' + entry.file + ': ' + head.join(' | ') + more;
  });
  return [
    'todo_update: cannot complete ' + todoId + ' — ' + unresolved.length +
      ' file(s) edited in this session still have unresolved syntax diagnostics:',
    ...detail,
    '',
    'These are the diagnostics the edits themselves introduced (the edit result showed the exact ' +
      'line and column). Fix them first, then complete the todo. A checklist that can outrun a ' +
      'broken build is not a checklist.',
  ].join('\n');
}

function hasAlwaysForbiddenFields(args: Record<string, unknown>): string[] {
  const blocked: string[] = [];
  if (args.text !== undefined) blocked.push('text');
  if (args.priority !== undefined) blocked.push('priority');
  return blocked;
}

function hasProtectedOnlyFields(args: Record<string, unknown>): string[] {
  const blocked: string[] = [];
  if (args.notes !== undefined) blocked.push('notes');
  if (args.activeForm !== undefined) blocked.push('active_form');
  return blocked;
}

function isProtectedTodo(todo: Todo): boolean {
  return (
    getTodoDeliveryRequirements(todo).length > 0 ||
    (todo.state === 'completed' &&
      ((todo.deliveredFiles?.length ?? 0) > 0 || todo.lastSubmission?.verdict === 'accepted'))
  );
}

export async function todoUpdateTool(args: Record<string, unknown>, ctx: AgentToolContext): Promise<HarnessToolResult> {
  const sessionId = requireGoalSession(ctx);

  // Undisclosed guard: agents can NEVER edit or overwrite todo text or priority.
  const alwaysBlocked = hasAlwaysForbiddenFields(args);
  if (alwaysBlocked.length > 0) {
    return {
      ok: false,
      isError: true,
      errorCode: 'todo_immutable',
      text: `todo_update refused: existing todos cannot have their ${alwaysBlocked.join(', ')} modified or overwritten.`,
    };
  }

  const manyIds = Array.isArray(args.todoIds)
    ? args.todoIds
        .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
        .map((entry) => entry.trim())
    : [];
  const singleId = str(args, 'todoId').trim();
  const todoIds = manyIds.length > 0 ? [...new Set(manyIds)] : singleId ? [singleId] : [];
  if (todoIds.length === 0) {
    return {
      ok: false,
      isError: true,
      text: 'todo_update needs "todo_id" or "todo_ids" (read todo_list first if unsure).',
    };
  }

  const patch: TodoPatch = {};
  if (args.state !== undefined) patch.state = args.state;
  if (typeof args.done === 'boolean') patch.done = args.done;
  if (args.notes !== undefined) patch.notes = str(args, 'notes');
  if (args.activeForm !== undefined) patch.activeForm = str(args, 'activeForm');

  const protectedBlocked = hasProtectedOnlyFields(args);
  const todos = listTodos(sessionId);
  const targets: Array<{ todo: Todo; nextState: TodoState }> = [];
  for (const todoId of todoIds) {
    const current = todos.find((entry) => entry.id === todoId);
    if (!current) {
      return { ok: false, isError: true, text: `Unknown todo id: ${todoId}` };
    }
    let nextState: TodoState;
    try {
      nextState = targetStateOf(current, patch);
    } catch (error) {
      return { ok: false, isError: true, text: error instanceof Error ? error.message : 'todo_update failed.' };
    }
    if (isProtectedTodo(current)) {
      if (protectedBlocked.length > 0) {
        return {
          ok: false,
          isError: true,
          errorCode: 'todo_immutable',
          text: `todo_update refused: existing todos cannot have their ${protectedBlocked.join(', ')} modified or overwritten.`,
        };
      }
      if (current.state === 'completed' && nextState !== 'completed') {
        return {
          ok: false,
          isError: true,
          errorCode: 'todo_immutable',
          text: `todo_update refused for "${todoId}": completed todos cannot be reopened or modified by the agent.`,
        };
      }
    }
    if (nextState === 'completed' && current.state !== 'completed') {
      const denial = falseCompletionDenial(sessionId, todoId);
      if (denial) return { ok: false, isError: true, errorCode: 'false_completion_blocked', text: denial };
    }
    targets.push({ todo: current, nextState });
  }

  const completingWithRequirements = targets.filter(
    ({ todo, nextState }) =>
      nextState === 'completed' && todo.state !== 'completed' && getTodoDeliveryRequirements(todo).length > 0,
  );

  if (completingWithRequirements.length > 0) {
    if (targets.length > 1) {
      const incomplete: Array<{ todo: Todo; delivered: number; total: number; hasContracts: boolean }> = [];
      for (const { todo } of completingWithRequirements) {
        const reqs = getTodoDeliveryRequirements(todo);
        const verified = verifyDeliveredFilesOnDisk(todo.deliveredFiles ?? [], ctx);
        const progress = evaluateTodoDeliveryProgress(reqs, verified.valid);
        if (!progress.allDelivered) {
          incomplete.push({
            todo,
            delivered: progress.deliveredCount,
            total: progress.totalRequired,
            hasContracts: getTodoContracts(todo).length > 0,
          });
        }
      }
      if (incomplete.length > 0) {
        const ids = incomplete.map((entry) => entry.todo.id).join(', ');
        const hasContracts = incomplete.some((entry) => entry.hasContracts);
        return {
          ok: false,
          isError: true,
          errorCode: hasContracts ? 'todo_contract_unmet' : 'todo_delivery_unmet',
          text:
            `todo_update refused: todo(s) [${ids}] require file delivery before completion ` +
            `(${incomplete.map((e) => `${e.todo.id}: ${e.delivered}/${e.total} delivered`).join('; ')}). ` +
            `Deliver files in batches of 1–${TODO_DELIVERY_MAX_FILES_PER_CALL} via agent__todo_delivery, or complete individually by passing "todo_id" and "file"/"files".`,
        };
      }
    } else {
      const { todo } = completingWithRequirements[0];
      const contracts = getTodoContracts(todo);
      const requirements = getTodoDeliveryRequirements(todo);
      const rawSubmittedFiles: string[] = [];
      const singleSubmitted = str(args, 'file').trim();
      if (singleSubmitted) rawSubmittedFiles.push(singleSubmitted);
      if (Array.isArray(args.files)) {
        for (const entry of args.files) {
          if (typeof entry === 'string') {
            const trimmed = entry.trim();
            if (trimmed && !rawSubmittedFiles.includes(trimmed)) rawSubmittedFiles.push(trimmed);
          }
        }
      }

      if (rawSubmittedFiles.length > TODO_DELIVERY_MAX_FILES_PER_CALL) {
        return {
          ok: false,
          isError: true,
          errorCode: 'todo_delivery_batch_limit',
          text:
            `todo_update refused for todo (${todo.id}) "${todo.text}": at most ${TODO_DELIVERY_MAX_FILES_PER_CALL} files can be submitted per call (received ${rawSubmittedFiles.length}). ` +
            `Deliver files incrementally in batches of 1–${TODO_DELIVERY_MAX_FILES_PER_CALL} via agent__todo_delivery({ "todo_id": "${todo.id}", "files": [...] }), then complete the todo with agent__todo_update({ "todo_id": "${todo.id}", "state": "completed" }).`,
        };
      }

      const verifiedPrior = verifyDeliveredFilesOnDisk(todo.deliveredFiles ?? [], ctx);

      // Completion without attaching files: allowed ONLY if 100% of required files were
      // already delivered via agent__todo_delivery and still pass on-disk verification.
      if (rawSubmittedFiles.length === 0) {
        const progress = evaluateTodoDeliveryProgress(requirements, verifiedPrior.valid);
        if (progress.allDelivered) {
          const completed = updateTodo(sessionId, todo.id, {
            state: 'completed',
            done: true,
            ...(verifiedPrior.changed ? { deliveredFiles: verifiedPrior.valid } : {}),
          });
          ctx.onTodosChanged?.(sessionId);
          return {
            ok: true,
            isError: false,
            text:
              `Todo completed — all ${progress.totalRequired}/${progress.totalRequired} delivered file(s) verified on disk.\n` +
              renderTodoSummary(completed),
          };
        }

        const unmetCode = contracts.length > 0 ? 'todo_contract_unmet' : 'todo_delivery_unmet';
        if (
          contracts.length > 0 &&
          verifiedPrior.valid.length === 0 &&
          verifiedPrior.invalidated.length === 0 &&
          requirements.length === contracts.length &&
          contracts.length <= 20
        ) {
          const primaryContract = contracts[0];
          const nextStep =
            contracts.length === 1
              ? `Next step: write the required file to disk and submit it via agent__todo_update with { "todo_id": "${todo.id}", "state": "completed", "file": "${primaryContract.expectedFile}" } (or deliver it first via agent__todo_delivery).`
              : `Next step: write all ${contracts.length} required files to disk and deliver them via agent__todo_delivery (1–${TODO_DELIVERY_MAX_FILES_PER_CALL} files per call) or submit them via agent__todo_update with { "todo_id": "${todo.id}", "state": "completed", "files": [${contracts.map((c) => JSON.stringify(c.expectedFile)).join(', ')}] }.`;
          return {
            ok: false,
            isError: true,
            errorCode: unmetCode,
            text: [
              contracts.length === 1
                ? `todo_update refused for todo (${todo.id}) "${todo.text}": this todo requires delivering a real file matching its contract.`
                : `todo_update refused for todo (${todo.id}) "${todo.text}": this todo requires delivering ${contracts.length} files matching its contracts.`,
              contracts.length === 1 ? 'Contract specification:' : `Contract specifications (${contracts.length}):`,
              ...formatAllContractRequirements(contracts),
              '',
              nextStep,
            ].join('\n'),
          };
        }

        const invalidatedLines =
          verifiedPrior.invalidated.length > 0
            ? [
                `Previously delivered file(s) invalidated on disk (${verifiedPrior.invalidated.length}):`,
                ...verifiedPrior.invalidated.slice(0, 10).map((item) => `- "${item.file}": ${item.reason}`),
                ...(verifiedPrior.invalidated.length > 10
                  ? [`... (+${verifiedPrior.invalidated.length - 10} more invalidated file(s))`]
                  : []),
              ]
            : [];
        return {
          ok: false,
          isError: true,
          errorCode: unmetCode,
          text: [
            `todo_update refused for todo (${todo.id}) "${todo.text}": ${progress.remainingCount} of ${progress.totalRequired} required file(s) still need to be delivered (delivered: ${progress.deliveredCount}/${progress.totalRequired}).`,
            ...invalidatedLines,
            `Undelivered required file(s) (showing ${Math.min(25, progress.undeliveredRequirements.length)} of ${progress.remainingCount}):`,
            ...formatUndeliveredRequirementsPreview(progress.undeliveredRequirements, 25),
            '',
            `Next step: write/verify the files on disk and deliver them in batches of 1–${TODO_DELIVERY_MAX_FILES_PER_CALL} via agent__todo_delivery({ "todo_id": "${todo.id}", "files": [...] }). Once all ${progress.totalRequired} required file(s) are delivered, call agent__todo_update({ "todo_id": "${todo.id}", "state": "completed" }).`,
          ].join('\n'),
        };
      }

      type ResolvedFile = Extract<ReturnType<typeof resolveContractFileOnDisk>, { ok: true }>;
      const resolvedList: ResolvedFile[] = [];
      const seenRelative = new Set<string>();
      const missingErrors: string[] = [];
      for (const rawFile of rawSubmittedFiles) {
        const resolved = resolveContractFileOnDisk(rawFile, ctx);
        if (!resolved.ok) {
          missingErrors.push(resolved.error);
          continue;
        }
        if (!seenRelative.has(resolved.relative)) {
          seenRelative.add(resolved.relative);
          resolvedList.push(resolved);
        }
      }
      if (missingErrors.length > 0 || resolvedList.length === 0) {
        return {
          ok: false,
          isError: true,
          errorCode: 'todo_contract_file_missing',
          text: [
            `todo_update refused for todo (${todo.id}) "${todo.text}": ${missingErrors.join('; ') || 'No valid files submitted.'}`,
            requirements.length <= 20
              ? contracts.length === 1 && requirements.length === 1
                ? 'Contract specification:'
                : `Required file specifications (${requirements.length}):`
              : `Required file specifications (showing 25 of ${requirements.length}):`,
            ...(requirements.length === contracts.length && contracts.length <= 20
              ? formatAllContractRequirements(contracts)
              : formatUndeliveredRequirementsPreview(requirements, 25)),
            '',
            requirements.length === 1
              ? 'Create or verify the file on disk first, then resubmit via agent__todo_update with "file" (or agent__todo_delivery).'
              : `Create or verify the required files on disk first, then deliver via agent__todo_delivery (1–${TODO_DELIVERY_MAX_FILES_PER_CALL} files per call) or resubmit via agent__todo_update with "files".`,
          ].join('\n'),
        };
      }

      // Build gate contract list: explicit contracts plus any extra Force-lock scope files.
      // When explicit contracts exist and forceLock has no extra scopeFiles (only expectedFile),
      // keep explicit contracts in the gate so inline contract editing behaves identically.
      const extraScopeContracts: TodoContract[] = requirements
        .filter((req) => req.source === 'force_scope' || (contracts.length === 0 && req.source === 'force_lock'))
        .map((req) => ({ expectedFile: req.expectedFile, minLines: req.minLines, maxLines: req.maxLines }));
      const gateContracts: TodoContract[] =
        contracts.length > 0 ? [...contracts, ...extraScopeContracts] : extraScopeContracts;
      const primaryContract = gateContracts[0];

      const submittedSummaries = resolvedList.map((entry) => ({ file: entry.relative, actualLines: entry.lineCount }));
      const previouslyDeliveredSummaries = verifiedPrior.valid.map((entry) => ({
        file: entry.file,
        actualLines: entry.lineCount,
      }));
      const mergedByNorm = new Map<string, { file: string; actualLines: number }>();
      for (const prev of previouslyDeliveredSummaries) {
        const key = normalizeFilePathForMatch(prev.file);
        if (key) mergedByNorm.set(key, prev);
      }
      for (const sub of submittedSummaries) {
        const key = normalizeFilePathForMatch(sub.file);
        if (key) mergedByNorm.set(key, sub);
      }
      const combinedSummaries = [...mergedByNorm.values()];

      const multiChecks = evaluateTodoContracts(gateContracts, combinedSummaries);
      const primaryResolved = resolvedList[0];
      const primaryChecks = multiChecks.items[0]?.checks ?? {
        fileNameMatches: false,
        minLinesOk: false,
        maxLinesOk: false,
        allPassed: false,
      };
      const totalCodeLines = resolvedList.reduce((sum, entry) => sum + entry.lineCount, 0);
      const submissionFiles = resolvedList.map((entry) => ({ file: entry.relative, lineCount: entry.lineCount }));
      const makeSubmission = (verdict: 'pending' | 'accepted' | 'rejected', reason?: string) => ({
        file:
          resolvedList.length === 1
            ? primaryResolved.relative
            : `${primaryResolved.relative} (+${resolvedList.length - 1} more)`,
        lineCount: totalCodeLines,
        ...(resolvedList.length > 1 ? { files: submissionFiles } : {}),
        verdict,
        ...(reason ? { reason } : {}),
        at: Date.now(),
      });

      updateTodo(sessionId, todo.id, { lastSubmission: makeSubmission('pending') });
      ctx.onTodosChanged?.(sessionId);

      const submittedFilesPayload = resolvedList.map((entry) => ({
        submittedFile: entry.relative,
        submittedBasename: extractFileBasename(entry.relative),
        actualLines: entry.lineCount,
        lineStats: entry.lineStats,
        fileBytes: entry.bytes,
        filePreview: buildFilePreview(entry.content),
      }));

      const decision = await requestOperatorGate(
        {
          sessionId,
          kind: 'todo_contract_review',
          todoContract: {
            todoId: todo.id,
            todoText: todo.text,
            todoCreatedBy: todo.createdBy,
            submittedFile: primaryResolved.relative,
            submittedBasename: extractFileBasename(primaryResolved.relative),
            actualLines: primaryResolved.lineCount,
            lineStats: primaryResolved.lineStats,
            fileBytes: primaryResolved.bytes,
            filePreview: buildFilePreview(primaryResolved.content),
            contract: primaryContract,
            checks: primaryChecks,
            submittedFiles: submittedFilesPayload,
            ...(previouslyDeliveredSummaries.length > 0 ? { previouslyDelivered: previouslyDeliveredSummaries } : {}),
            contracts: gateContracts,
            multiChecks,
          },
        },
        ctx,
      );

      const latestTodo = getTodoById(sessionId, todo.id) ?? todo;
      const latestContracts = getTodoContracts(latestTodo);
      const editedContracts =
        decision.updatedContracts && decision.updatedContracts.length > 0
          ? decision.updatedContracts
          : decision.updatedContract
            ? [decision.updatedContract]
            : null;
      const effectiveContracts =
        editedContracts ?? (latestContracts.length > 0 ? latestContracts : gateContracts);
      const effectiveMultiChecks = evaluateTodoContracts(effectiveContracts, combinedSummaries);
      const statsByFile = new Map(resolvedList.map((entry) => [entry.relative, entry.lineStats]));

      const now = Date.now();
      const deliveredFromSubmission: TodoDeliveredFile[] = resolvedList.map((entry) => ({
        file: entry.relative,
        lineCount: entry.lineCount,
        lineStats: entry.lineStats,
        fileSize: entry.fileSize,
        fileMtimeMs: entry.fileMtimeMs,
        deliveredAt: now,
      }));
      const mergedDeliveredMap = new Map<string, TodoDeliveredFile>();
      for (const prev of verifiedPrior.valid) {
        const key = normalizeFilePathForMatch(prev.file);
        if (key) mergedDeliveredMap.set(key, prev);
      }
      for (const item of deliveredFromSubmission) {
        mergedDeliveredMap.set(item.file, item);
      }
      const mergedDelivered = [...mergedDeliveredMap.values()];
      const effectiveRequirements = getTodoDeliveryRequirements({
        contracts: editedContracts ?? (latestContracts.length > 0 ? latestContracts : undefined),
        forceLock: latestTodo.forceLock,
      });
      const finalDeliveryProgress = evaluateTodoDeliveryProgress(effectiveRequirements, mergedDelivered);

      if (decision.verdict === 'accept' && effectiveMultiChecks.allPassed && finalDeliveryProgress.allDelivered) {
        const shouldPersistContracts = editedContracts !== null || latestContracts.length > 0;
        const completed = updateTodo(sessionId, todo.id, {
          state: 'completed',
          done: true,
          ...(shouldPersistContracts ? { contracts: effectiveContracts } : {}),
          deliveredFiles: mergedDelivered,
          lastSubmission: makeSubmission('accepted', decision.operatorReason.trim() || undefined),
        });
        ctx.onTodosChanged?.(sessionId);
        const note = decision.operatorReason.trim() ? `\nUser note: ${decision.operatorReason.trim()}` : '';
        const deliveredSummary =
          resolvedList.length === 1
            ? `delivered file "${primaryResolved.relative}" (${formatLineStats(primaryResolved.lineStats)})`
            : `delivered ${resolvedList.length} files (${resolvedList.map((entry) => `"${entry.relative}" (${entry.lineCount} code lines)`).join(', ')})`;
        return {
          ok: true,
          isError: false,
          text:
            `Todo completed — ${deliveredSummary} accepted by user.` +
            note +
            '\n' +
            renderTodoSummary(completed),
        };
      }

      // Rejected (or aborted): save any edited contracts, keep todo open, return full contract feedback.
      updateTodo(sessionId, todo.id, {
        ...(decision.updatedContracts && decision.updatedContracts.length > 0
          ? { contracts: decision.updatedContracts }
          : decision.updatedContract
            ? { contract: decision.updatedContract }
            : {}),
        lastSubmission: makeSubmission('rejected', decision.operatorReason.trim() || undefined),
      });
      ctx.onTodosChanged?.(sessionId);

      if (effectiveContracts.length === 1 && resolvedList.length === 1 && previouslyDeliveredSummaries.length === 0) {
        const singleContract = effectiveContracts[0];
        const singleChecks = effectiveMultiChecks.items[0].checks;
        const mismatch = formatMismatchReasons(singleContract, singleChecks, primaryResolved.relative, primaryResolved.lineStats);
        return {
          ok: false,
          isError: true,
          errorCode: 'todo_contract_rejected',
          text: [
            `todo_update REJECTED for todo (${todo.id}) "${todo.text}" — todo remains ${latestTodo.state}.`,
            `Submitted file: "${primaryResolved.relative}" (${formatLineStats(primaryResolved.lineStats)}).`,
            `Required contract: ${formatContractSpecSummary(singleContract)}`,
            ...(mismatch.length > 0 ? ['Contract mismatches:', ...mismatch.map((m) => `- ${m}`)] : []),
            decision.operatorReason.trim()
              ? `User reason: ${decision.operatorReason.trim()}`
              : 'The user declined this submission.',
            'Fix the file to satisfy the exact contract and resubmit via agent__todo_update with "file" (or agent__todo_delivery).',
          ].join('\n'),
        };
      }

      const shownItems = effectiveMultiChecks.items.slice(0, 30);
      const itemLines = shownItems.map((item) => {
        const label = `#${item.contractIndex + 1} ${formatContractSpecSummary(item.contract)}`;
        if (item.checks.allPassed && item.matchedFile) {
          const st = statsByFile.get(item.matchedFile);
          return `- [PASS] ${label} ← "${item.matchedFile}" (${st ? formatLineStats(st) : `${item.actualLines} code line(s)`})`;
        }
        if (item.missingFile || !item.matchedFile) {
          return `- [FAIL] ${label} — required file was not submitted.`;
        }
        const st = statsByFile.get(item.matchedFile);
        const reasons = st
          ? formatMismatchReasons(item.contract, item.checks, item.matchedFile, st)
          : [
              !item.checks.fileNameMatches
                ? `File name mismatch: expected "${item.contract.expectedFile}", submitted "${item.matchedFile}".`
                : !item.checks.minLinesOk
                  ? `Code line count too low (${item.actualLines} < min ${item.contract.minLines}).`
                  : `Code line count too high (${item.actualLines} > max ${item.contract.maxLines}).`,
            ];
        return `- [FAIL] ${label} ← "${item.matchedFile}": ${reasons.join(' ')}`;
      });
      if (effectiveMultiChecks.items.length > shownItems.length) {
        itemLines.push(`... (+${effectiveMultiChecks.items.length - shownItems.length} more contract item(s) omitted)`);
      }
      return {
        ok: false,
        isError: true,
        errorCode: 'todo_contract_rejected',
        text: [
          `todo_update REJECTED for todo (${todo.id}) "${todo.text}" — todo remains ${latestTodo.state}.`,
          `Submitted ${resolvedList.length} file(s): ${resolvedList.map((entry) => `"${entry.relative}" (${entry.lineCount} code)`).join(', ')}.`,
          `Required contracts (${effectiveMultiChecks.passedCount}/${effectiveMultiChecks.totalContracts} passed): ${
            effectiveContracts.length <= 10
              ? formatContractsSpecSummary(effectiveContracts)
              : `${effectiveContracts.length} files`
          }`,
          ...itemLines,
          decision.operatorReason.trim()
            ? `User reason: ${decision.operatorReason.trim()}`
            : 'The user declined this submission.',
          `Fix the file(s) and deliver via agent__todo_delivery (1–${TODO_DELIVERY_MAX_FILES_PER_CALL} files per call) or resubmit via agent__todo_update with "files".`,
        ].join('\n'),
      };
    }
  }

  try {
    const updated: Todo[] = [];
    for (const todoId of todoIds) updated.push(updateTodo(sessionId, todoId, patch));
    ctx.onTodosChanged?.(sessionId);
    const head = updated.length === 1 ? 'Todo updated.' : `Todos updated (${updated.length}).`;
    return { ok: true, isError: false, text: head + '\n' + updated.map(renderTodoSummary).join('\n') };
  } catch (error) {
    return { ok: false, isError: true, text: error instanceof Error ? error.message : 'todo_update failed.' };
  }
}

/**
 * todo_scope_add — the ONLY agent-side way to extend a force-locked todo's write
 * allowance with more files. Accepts ANY number of files in one call (one Accept/Decline
 * gate per batch, no cap on batch size); applied only on explicit user Accept. It can
 * never remove scope, change the locked file, alter the contract, or touch any todo text.
 */
export async function todoScopeAddTool(args: Record<string, unknown>, ctx: AgentToolContext): Promise<HarnessToolResult> {
  const sessionId = requireGoalSession(ctx);
  const todoId = str(args, 'todoId').trim();
  if (!todoId) {
    return { ok: false, isError: true, text: 'todo_scope_add needs "todo_id" (see agent__todo_list).' };
  }
  // "files" carries a batch; the single "file" argument stays supported and merges into it.
  const rawList = Array.isArray(args.files)
    ? args.files
        .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
        .map((entry) => entry.trim())
    : [];
  const single = str(args, 'file').trim();
  if (single && !rawList.some((entry) => entry === single)) rawList.unshift(single);
  if (rawList.length === 0) {
    return {
      ok: false,
      isError: true,
      text: 'todo_scope_add needs at least one "file" (or a "files" array) to add to the todo\'s force-lock scope.',
    };
  }
  const agentReason = str(args, 'reason').trim().slice(0, 500);

  const todos = listTodos(sessionId);
  const todo = todos.find((entry) => entry.id === todoId);
  if (!todo) {
    return { ok: false, isError: true, text: `Unknown todo id: ${todoId}` };
  }
  if (todo.state === 'completed' || todo.done) {
    return {
      ok: false,
      isError: true,
      text: `todo_scope_add refused: todo (${todo.id}) is already completed — its Force lock is released.`,
    };
  }
  const lock = todo.forceLock;
  if (!lock?.active || !lock.expectedFile) {
    return {
      ok: false,
      isError: true,
      errorCode: 'todo_scope_requires_force_lock',
      text: [
        `todo_scope_add refused: todo (${todo.id}) "${todo.text}" has no active Force lock.`,
        'This tool can ONLY extend the write scope of a todo the user has Force-locked.',
        'Ask the user to activate "Force this Todo" (and, if desired, a hidden contract) in the Todo panel first.',
      ].join('\n'),
    };
  }

  // Resolve workspace-relative paths; files may not exist yet (the agent may create them after approval).
  let root: string;
  try {
    root = requireWorkspace(ctx).root;
  } catch (error) {
    return { ok: false, isError: true, text: error instanceof Error ? error.message : 'No active workspace selected.' };
  }
  const scopeFiles = lock.scopeFiles ?? [];
  const pending: Array<{ file: string; resolvedPath: string; fileExists: boolean }> = [];
  const skipped: string[] = [];
  for (const rawFile of rawList) {
    const addons = resolveAddonsSrcTarget(rawFile);
    let requestedFile: string;
    let fileExists: boolean;
    if (addons) {
      requestedFile = addons.relative.replace(/\\/g, '/');
      fileExists = existsSync(addons.absolute);
    } else {
      const absolute = path.resolve(root, rawFile);
      if (!isInsideRoot(absolute, root)) {
        return {
          ok: false,
          isError: true,
          text: `Scope file "${rawFile}" resolves outside the active workspace (${root}).`,
        };
      }
      requestedFile = path.relative(root, absolute).replace(/\\/g, '/');
      fileExists = existsSync(absolute);
    }
    if (matchesExpectedFile(requestedFile, lock.expectedFile)) {
      skipped.push(`"${requestedFile}" (already the locked file)`);
      continue;
    }
    if (scopeFiles.some((entry) => matchesExpectedFile(requestedFile, entry))) {
      skipped.push(`"${requestedFile}" (already in scope)`);
      continue;
    }
    if (pending.some((entry) => entry.file === requestedFile)) continue;
    pending.push({ file: requestedFile, resolvedPath: requestedFile, fileExists });
  }

  if (pending.length === 0) {
    return {
      ok: true,
      isError: false,
      text:
        `No new scope files to add for todo (${todo.id}): ${skipped.join(', ') || 'nothing requested'}. Nothing changed.\n` +
        renderTodoSummary(todo),
    };
  }

  const requestedNames = pending.map((entry) => `"${entry.file}"`).join(', ');

  const decision = await requestOperatorGate(
    {
      sessionId,
      kind: 'todo_scope_add_review',
      todoScopeAdd: {
        todoId: todo.id,
        todoText: todo.text,
        todoCreatedBy: todo.createdBy,
        expectedFile: lock.expectedFile,
        scopeFiles,
        requestedFiles: pending,
        agentReason,
      },
    },
    ctx,
  );

  const formatScopeWindow = (allScope: readonly string[], addedFiles: readonly string[], precedingLimit = 20): string => {
    if (allScope.length === 0) return '(only the locked file)';
    const addedSet = new Set(addedFiles);
    const prior = allScope.filter((entry) => !addedSet.has(entry));
    const recentPrior = prior.slice(-precedingLimit);
    const omitted = Math.max(0, prior.length - recentPrior.length);
    const visible = [...recentPrior, ...allScope.filter((entry) => addedSet.has(entry))];
    return omitted > 0 ? `(... +${omitted} earlier scope file(s) omitted), ${visible.join(', ')}` : visible.join(', ');
  };

  if (decision.verdict === 'accept') {
    try {
      const addedFiles = pending.map((entry) => entry.file);
      const updated = addTodoScopeFiles(sessionId, todo.id, addedFiles);
      ctx.onTodosChanged?.(sessionId);
      const note = decision.operatorReason.trim() ? `\nUser note: ${decision.operatorReason.trim()}` : '';
      const scope = updated.forceLock?.scopeFiles ?? [];
      return {
        ok: true,
        isError: false,
        text:
          `Scope files accepted by user — ${requestedNames} ${pending.length === 1 ? 'is' : 'are'} now writable for todo (${todo.id}) ` +
          `while its Force lock is active (deliver completed files to this todo via agent__todo_delivery in batches of 1–${TODO_DELIVERY_MAX_FILES_PER_CALL} before completing).${note}\nCurrent scope (${scope.length} file(s), showing added + up to 20 preceding): ${
            formatScopeWindow(scope, addedFiles, 20)
          }\n` +
          renderTodoSummary(updated),
      };
    } catch (error) {
      return {
        ok: false,
        isError: true,
        text: `todo_scope_add failed after approval: ${error instanceof Error ? error.message : 'unknown error'}`,
      };
    }
  }

  return {
    ok: false,
    isError: true,
    errorCode: 'todo_scope_rejected',
    text: [
      `todo_scope_add REJECTED by the user for todo (${todo.id}) "${todo.text}".`,
      `Requested file(s): ${requestedNames} — NOT added; write access unchanged ` +
        `(locked file: "${lock.expectedFile}"${scopeFiles.length > 0 ? ` + ${scopeFiles.length} approved scope file(s), latest 20: ${formatScopeWindow(scopeFiles, [], 20)}` : ''}).`,
      decision.operatorReason.trim()
        ? `User reason: ${decision.operatorReason.trim()}`
        : 'The user declined this scope addition.',
    ].join('\n'),
  };
}

/**
 * todo_delivery — incremental file delivery for Force-locked or contracted todos.
 * Accepts 1 to 50 workspace files per call, verifies every file on disk against
 * matching contract/scope requirements, routes the batch through one Accept/Decline
 * operator review gate, and persists accepted deliveries onto the todo so large
 * multi-file todos can be delivered in batches before completion.
 */
export async function todoDeliveryTool(
  args: Record<string, unknown>,
  ctx: AgentToolContext,
): Promise<HarnessToolResult> {
  const sessionId = requireGoalSession(ctx);
  const todoId = str(args, 'todoId').trim();
  if (!todoId) {
    return { ok: false, isError: true, text: 'todo_delivery needs "todo_id" (see agent__todo_list).' };
  }

  const rawFiles: string[] = [];
  const single = str(args, 'file').trim();
  if (single) rawFiles.push(single);
  if (Array.isArray(args.files)) {
    for (const entry of args.files) {
      if (typeof entry === 'string') {
        const trimmed = entry.trim();
        if (trimmed && !rawFiles.includes(trimmed)) rawFiles.push(trimmed);
      }
    }
  }
  if (rawFiles.length === 0) {
    return {
      ok: false,
      isError: true,
      errorCode: 'todo_delivery_empty',
      text: `todo_delivery needs at least 1 file (up to ${TODO_DELIVERY_MAX_FILES_PER_CALL} files per call via "files" or a single "file").`,
    };
  }
  if (rawFiles.length > TODO_DELIVERY_MAX_FILES_PER_CALL) {
    return {
      ok: false,
      isError: true,
      errorCode: 'todo_delivery_batch_limit',
      text: `todo_delivery accepts 1 to ${TODO_DELIVERY_MAX_FILES_PER_CALL} files per call (received ${rawFiles.length}). Split into batches of up to ${TODO_DELIVERY_MAX_FILES_PER_CALL} files.`,
    };
  }

  const agentNote = (str(args, 'note').trim() || str(args, 'reason').trim()).slice(0, 500);
  const todo = getTodoById(sessionId, todoId);
  if (!todo) {
    return { ok: false, isError: true, text: `Unknown todo id: ${todoId}` };
  }
  if (todo.state === 'completed' || todo.done) {
    return {
      ok: false,
      isError: true,
      text: `todo_delivery refused: todo (${todo.id}) is already completed.`,
    };
  }

  const requirements = getTodoDeliveryRequirements(todo);
  if (requirements.length === 0) {
    return {
      ok: false,
      isError: true,
      errorCode: 'todo_delivery_not_required',
      text: `todo_delivery refused: todo (${todo.id}) "${todo.text}" has no active Force lock or file delivery requirement. Complete ordinary todos directly with agent__todo_update.`,
    };
  }

  type ResolvedFile = Extract<ReturnType<typeof resolveContractFileOnDisk>, { ok: true }>;
  const resolvedList: ResolvedFile[] = [];
  const seenRelative = new Set<string>();
  const missingErrors: string[] = [];
  for (const rawFile of rawFiles) {
    const resolved = resolveContractFileOnDisk(rawFile, ctx);
    if (!resolved.ok) {
      missingErrors.push(resolved.error);
      continue;
    }
    if (!seenRelative.has(resolved.relative)) {
      seenRelative.add(resolved.relative);
      resolvedList.push(resolved);
    }
  }
  if (missingErrors.length > 0 || resolvedList.length === 0) {
    return {
      ok: false,
      isError: true,
      errorCode: 'todo_delivery_file_missing',
      text: [
        `todo_delivery refused for todo (${todo.id}) "${todo.text}": ${missingErrors.join('; ') || 'No valid files submitted.'}`,
        'Create or verify every delivered file on disk first, then call agent__todo_delivery again.',
      ].join('\n'),
    };
  }

  const verifiedPrior = verifyDeliveredFilesOnDisk(todo.deliveredFiles ?? [], ctx);
  const progressBefore = evaluateTodoDeliveryProgress(requirements, verifiedPrior.valid);
  const batchSummaries = resolvedList.map((entry) => ({ file: entry.relative, actualLines: entry.lineCount }));
  const batchChecks = evaluateTodoDeliveryBatch(requirements, verifiedPrior.valid, batchSummaries);

  const now = Date.now();
  const candidateEntries: TodoDeliveredFile[] = resolvedList.map((entry) => ({
    file: entry.relative,
    lineCount: entry.lineCount,
    lineStats: entry.lineStats,
    fileSize: entry.fileSize,
    fileMtimeMs: entry.fileMtimeMs,
    deliveredAt: now,
    ...(agentNote ? { note: agentNote } : {}),
  }));
  const projectedByFile = new Map<string, TodoDeliveredFile>();
  for (const prev of verifiedPrior.valid) {
    const key = normalizeFilePathForMatch(prev.file);
    if (key) projectedByFile.set(key, prev);
  }
  for (let i = 0; i < candidateEntries.length; i += 1) {
    if (batchChecks.items[i]?.checks.allPassed) {
      projectedByFile.set(candidateEntries[i].file, candidateEntries[i]);
    }
  }
  const projectedProgress = evaluateTodoDeliveryProgress(requirements, [...projectedByFile.values()]);

  const totalCodeLines = resolvedList.reduce((sum, entry) => sum + entry.lineCount, 0);
  const submissionFiles = resolvedList.map((entry) => ({ file: entry.relative, lineCount: entry.lineCount }));
  const makeSubmission = (verdict: 'pending' | 'accepted' | 'rejected', reason?: string) => ({
    file:
      resolvedList.length === 1
        ? resolvedList[0].relative
        : `${resolvedList[0].relative} (+${resolvedList.length - 1} more)`,
    lineCount: totalCodeLines,
    ...(resolvedList.length > 1 ? { files: submissionFiles } : {}),
    verdict,
    ...(reason ? { reason } : {}),
    at: Date.now(),
  });

  updateTodo(sessionId, todo.id, { lastSubmission: makeSubmission('pending') });
  ctx.onTodosChanged?.(sessionId);

  const submittedFilesPayload = resolvedList.map((entry) => ({
    submittedFile: entry.relative,
    submittedBasename: extractFileBasename(entry.relative),
    actualLines: entry.lineCount,
    lineStats: entry.lineStats,
    fileBytes: entry.bytes,
    filePreview: buildFilePreview(entry.content),
  }));

  const decision = await requestOperatorGate(
    {
      sessionId,
      kind: 'todo_delivery_review',
      todoDelivery: {
        todoId: todo.id,
        todoText: todo.text,
        todoCreatedBy: todo.createdBy,
        submittedFiles: submittedFilesPayload,
        batchChecks,
        totalRequired: progressBefore.totalRequired,
        deliveredBefore: progressBefore.deliveredCount,
        projectedDeliveredAfter: projectedProgress.deliveredCount,
        remainingAfter: projectedProgress.remainingCount,
        agentNote,
      },
    },
    ctx,
  );

  const latestTodo = getTodoById(sessionId, todo.id) ?? todo;
  const latestRequirements = getTodoDeliveryRequirements(latestTodo);
  const effectiveBatchChecks = evaluateTodoDeliveryBatch(latestRequirements, verifiedPrior.valid, batchSummaries);
  const statsByFile = new Map(resolvedList.map((entry) => [entry.relative, entry.lineStats]));

  if (decision.verdict === 'accept' && effectiveBatchChecks.allPassed) {
    recordTodoDeliveredFiles(sessionId, todo.id, candidateEntries);
    const updated = updateTodo(sessionId, todo.id, {
      lastSubmission: makeSubmission('accepted', decision.operatorReason.trim() || undefined),
    });
    ctx.onTodosChanged?.(sessionId);

    const finalProgress = evaluateTodoDeliveryProgress(
      getTodoDeliveryRequirements(updated),
      updated.deliveredFiles ?? [],
    );
    const note = decision.operatorReason.trim() ? `\nUser note: ${decision.operatorReason.trim()}` : '';
    const lines = [
      `Delivered ${resolvedList.length} file(s) (${totalCodeLines} code lines) to todo (${todo.id}) "${todo.text}" — accepted by user.${note}`,
      `Delivery progress: ${finalProgress.deliveredCount}/${finalProgress.totalRequired} required file(s) delivered (${finalProgress.remainingCount} remaining).`,
    ];
    if (finalProgress.allDelivered) {
      lines.push(
        `All ${finalProgress.totalRequired} required file(s) are now delivered. You may now complete this todo via agent__todo_update with { "todo_id": "${todo.id}", "state": "completed" }.`,
      );
    } else {
      lines.push(
        `Next undelivered file(s) (showing ${Math.min(20, finalProgress.undeliveredRequirements.length)} of ${finalProgress.remainingCount}):`,
        ...formatUndeliveredRequirementsPreview(finalProgress.undeliveredRequirements, 20),
        `Deliver the next batch (1–${TODO_DELIVERY_MAX_FILES_PER_CALL} files per call) via agent__todo_delivery.`,
      );
    }
    lines.push(renderTodoSummary(updated));
    return { ok: true, isError: false, text: lines.join('\n') };
  }

  updateTodo(sessionId, todo.id, {
    lastSubmission: makeSubmission('rejected', decision.operatorReason.trim() || undefined),
  });
  ctx.onTodosChanged?.(sessionId);

  const itemLines = effectiveBatchChecks.items.map((item, idx) => {
    const st = statsByFile.get(item.file);
    if (item.checks.allPassed && item.matchedRequirement) {
      return `- [PASS] #${idx + 1} "${item.file}" (${st ? formatLineStats(st) : `${item.actualLines} code line(s)`})`;
    }
    if (!item.matchedRequirement) {
      return `- [FAIL] #${idx + 1} "${item.file}" — not listed in this todo's contracts or approved force scope.`;
    }
    const reasons = st
      ? formatMismatchReasons(item.matchedRequirement, item.checks, item.file, st)
      : [
          !item.checks.minLinesOk
            ? `Code line count too low (${item.actualLines} < min ${item.matchedRequirement.minLines}).`
            : `Code line count too high (${item.actualLines} > max ${item.matchedRequirement.maxLines}).`,
        ];
    return `- [FAIL] #${idx + 1} "${item.file}" (matches ${formatContractSpecSummary(item.matchedRequirement)}): ${reasons.join(' ')}`;
  });

  return {
    ok: false,
    isError: true,
    errorCode: 'todo_delivery_rejected',
    text: [
      `todo_delivery REJECTED for todo (${todo.id}) "${todo.text}" (${effectiveBatchChecks.passedCount}/${effectiveBatchChecks.totalSubmitted} files passed; progress remains ${progressBefore.deliveredCount}/${progressBefore.totalRequired}).`,
      ...itemLines,
      decision.operatorReason.trim()
        ? `User reason: ${decision.operatorReason.trim()}`
        : 'The user declined this delivery batch.',
      `Fix the failing file(s) and redeliver via agent__todo_delivery (1–${TODO_DELIVERY_MAX_FILES_PER_CALL} files per call).`,
    ].join('\n'),
  };
}

export async function todoListTool(_args: Record<string, unknown>, ctx: AgentToolContext): Promise<HarnessToolResult> {
  const sessionId = requireGoalSession(ctx);
  const todos = listTodos(sessionId);
  if (todos.length === 0) {
    return { ok: true, isError: false, text: 'No standalone todos in this conversation yet (create one with todo_create).' };
  }
  ctx.onTodosChanged?.(sessionId);
  const active = todos.filter((todo) => todo.state === 'in_progress').length;
  const pending = todos.filter((todo) => todo.state === 'pending').length;
  const done = todos.filter((todo) => todo.state === 'completed').length;
  const head = active + ' in_progress, ' + pending + ' pending, ' + done + ' completed:';
  const body = head + '\n' + todos.map(renderTodoSummary).join('\n');
  return { ok: true, isError: false, text: truncateOutput(body) };
}
