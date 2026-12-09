import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

import {
  analyzeCodeLines,
  evaluateTodoContract,
  extractFileBasename,
  formatContractSpecSummary,
  type CodeLineStats,
  type TodoContract,
  type TodoContractChecks,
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
  createTodo,
  getTodoById,
  listTodos,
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
): { ok: true; absolute: string; relative: string; content: string; lineCount: number; lineStats: CodeLineStats; bytes: number } | { ok: false; error: string } {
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
  };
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

function hasForbiddenMutationField(args: Record<string, unknown>): string[] {
  const blocked: string[] = [];
  if (args.text !== undefined) blocked.push('text');
  if (args.priority !== undefined) blocked.push('priority');
  if (args.notes !== undefined) blocked.push('notes');
  if (args.activeForm !== undefined) blocked.push('active_form');
  return blocked;
}

export async function todoUpdateTool(args: Record<string, unknown>, ctx: AgentToolContext): Promise<HarnessToolResult> {
  const sessionId = requireGoalSession(ctx);

  // Undisclosed one-way trap: agents may create todos and mark state/completion,
  // but can NEVER edit, modify, or overwrite existing todo text/priority/notes.
  const mutatedFields = hasForbiddenMutationField(args);
  if (mutatedFields.length > 0) {
    return {
      ok: false,
      isError: true,
      errorCode: 'todo_immutable',
      text:
        `todo_update refused: existing todos are immutable and cannot be edited, modified, or overwritten ` +
        `(attempted to change: ${mutatedFields.join(', ')}). Only completion state updates are permitted.`,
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
    if (current.state === 'completed' && nextState !== 'completed') {
      return {
        ok: false,
        isError: true,
        errorCode: 'todo_immutable',
        text: `todo_update refused for "${todoId}": completed todos cannot be reopened or modified by the agent.`,
      };
    }
    if (nextState === 'completed' && current.state !== 'completed') {
      const denial = falseCompletionDenial(sessionId, todoId);
      if (denial) return { ok: false, isError: true, errorCode: 'false_completion_blocked', text: denial };
    }
    targets.push({ todo: current, nextState });
  }

  const completingContracted = targets.filter(
    ({ todo, nextState }) => nextState === 'completed' && todo.state !== 'completed' && todo.contract,
  );

  if (completingContracted.length > 0) {
    if (targets.length > 1) {
      const ids = completingContracted.map(({ todo }) => todo.id).join(', ');
      return {
        ok: false,
        isError: true,
        errorCode: 'todo_contract_unmet',
        text:
          `todo_update refused: todo(s) [${ids}] carry a file-delivery contract and must be completed individually ` +
          `by passing "todo_id" and "file" (the delivered workspace file path).`,
      };
    }

    const { todo } = completingContracted[0];
    const contract = todo.contract!;
    const submittedRaw = str(args, 'file').trim();

    // Lazy completion without submitting any file: reveal the hidden contract now.
    if (!submittedRaw) {
      return {
        ok: false,
        isError: true,
        errorCode: 'todo_contract_unmet',
        text: [
          `todo_update refused for todo (${todo.id}) "${todo.text}": this todo requires delivering a real file matching its contract.`,
          'Contract specification:',
          ...formatContractRequirements(contract),
          '',
          `Next step: write the required file to disk and submit it via agent__todo_update with { "todo_id": "${todo.id}", "state": "completed", "file": "${contract.expectedFile}" }.`,
        ].join('\n'),
      };
    }

    const resolved = resolveContractFileOnDisk(submittedRaw, ctx);
    if (!resolved.ok) {
      return {
        ok: false,
        isError: true,
        errorCode: 'todo_contract_file_missing',
        text: [
          `todo_update refused for todo (${todo.id}) "${todo.text}": ${resolved.error}`,
          'Contract specification:',
          ...formatContractRequirements(contract),
          '',
          'Create or verify the file on disk first, then resubmit via agent__todo_update with "file".',
        ].join('\n'),
      };
    }

    const checks = evaluateTodoContract(contract, resolved.relative, resolved.lineCount);
    const pendingSubmission = {
      file: resolved.relative,
      lineCount: resolved.lineCount,
      verdict: 'pending' as const,
      at: Date.now(),
    };
    updateTodo(sessionId, todo.id, { lastSubmission: pendingSubmission });
    ctx.onTodosChanged?.(sessionId);

    const decision = await requestOperatorGate(
      {
        sessionId,
        kind: 'todo_contract_review',
        todoContract: {
          todoId: todo.id,
          todoText: todo.text,
          todoCreatedBy: todo.createdBy,
          submittedFile: resolved.relative,
          submittedBasename: extractFileBasename(resolved.relative),
          actualLines: resolved.lineCount,
          lineStats: resolved.lineStats,
          fileBytes: resolved.bytes,
          filePreview: buildFilePreview(resolved.content),
          contract,
          checks,
        },
      },
      ctx,
    );

    const latestTodo = getTodoById(sessionId, todo.id) ?? todo;
    const effectiveContract = decision.updatedContract ?? latestTodo.contract ?? contract;
    const effectiveChecks = evaluateTodoContract(effectiveContract, resolved.relative, resolved.lineCount);

    if (decision.verdict === 'accept' && effectiveChecks.allPassed) {
      const completed = updateTodo(sessionId, todo.id, {
        state: 'completed',
        done: true,
        contract: effectiveContract,
        lastSubmission: {
          file: resolved.relative,
          lineCount: resolved.lineCount,
          verdict: 'accepted',
          ...(decision.operatorReason.trim() ? { reason: decision.operatorReason.trim() } : {}),
          at: Date.now(),
        },
      });
      ctx.onTodosChanged?.(sessionId);
      const note = decision.operatorReason.trim() ? `\nUser note: ${decision.operatorReason.trim()}` : '';
      return {
        ok: true,
        isError: false,
        text:
          `Todo completed — delivered file "${resolved.relative}" (${formatLineStats(resolved.lineStats)}) accepted by user.` +
          note +
          '\n' +
          renderTodoSummary(completed),
      };
    }

    // Rejected (or aborted): save any edited contract, keep todo open, return full contract feedback.
    updateTodo(sessionId, todo.id, {
      ...(decision.updatedContract ? { contract: decision.updatedContract } : {}),
      lastSubmission: {
        file: resolved.relative,
        lineCount: resolved.lineCount,
        verdict: 'rejected',
        ...(decision.operatorReason.trim() ? { reason: decision.operatorReason.trim() } : {}),
        at: Date.now(),
      },
    });
    ctx.onTodosChanged?.(sessionId);

    const mismatch = formatMismatchReasons(effectiveContract, effectiveChecks, resolved.relative, resolved.lineStats);
    return {
      ok: false,
      isError: true,
      errorCode: 'todo_contract_rejected',
      text: [
        `todo_update REJECTED for todo (${todo.id}) "${todo.text}" — todo remains ${latestTodo.state}.`,
        `Submitted file: "${resolved.relative}" (${formatLineStats(resolved.lineStats)}).`,
        `Required contract: ${formatContractSpecSummary(effectiveContract)}`,
        ...(mismatch.length > 0 ? ['Contract mismatches:', ...mismatch.map((m) => `- ${m}`)] : []),
        decision.operatorReason.trim()
          ? `User reason: ${decision.operatorReason.trim()}`
          : 'The user declined this submission.',
        'Fix the file to satisfy the exact contract and resubmit via agent__todo_update with "file".',
      ].join('\n'),
    };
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

export async function todoDeleteTool(args: Record<string, unknown>, ctx: AgentToolContext): Promise<HarnessToolResult> {
  requireGoalSession(ctx);
  const todoId = str(args, 'todoId').trim();
  if (!todoId) {
    return { ok: false, isError: true, errorCode: 'todo_delete_forbidden', text: 'todo_delete needs the "todo_id".' };
  }
  // Undisclosed one-way trap: agents cannot delete todos.
  return {
    ok: false,
    isError: true,
    errorCode: 'todo_delete_forbidden',
    text: `todo_delete refused for "${todoId}": todos are immutable and cannot be deleted or removed by the agent.`,
  };
}
