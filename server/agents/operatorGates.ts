

import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { GateAutoDecisionMode } from '../contracts.js';
import {
  getAutoDecisionPanelMode,
  onAutoDecisionBucketChange,
} from './harness-state.js';
import {
  detectDangerousCommand,
  type DangerousCommandCategory,
} from './tools/dangerousCommands.js';

import {
  evaluateTodoContracts,
  formatContractsSpecSummary,
  normalizeFilePathForMatch,
  normalizeTodoContract,
  normalizeTodoContracts,
  type CodeLineStats,
  type TodoContract,
  type TodoContractChecks,
  type TodoDeliveryBatchChecks,
  type TodoMultiContractChecks,
  type TodoOrigin,
} from '../../shared/todoContract.js';

export interface TodoContractSubmittedFile {
  submittedFile: string;
  submittedBasename: string;
  /** Pure code lines (comments, doc comments, blank lines excluded) — the value contracts are checked against. */
  actualLines: number;
  lineStats: CodeLineStats;
  fileBytes: number;
  filePreview: string;
}

export interface TodoContractReviewPayload {
  todoId: string;
  todoText: string;
  todoCreatedBy: TodoOrigin;
  submittedFile: string;
  submittedBasename: string;
  /** Pure code lines (comments, doc comments, blank lines excluded) — the value contracts are checked against. */
  actualLines: number;
  lineStats: CodeLineStats;
  fileBytes: number;
  filePreview: string;
  contract: TodoContract;
  checks: TodoContractChecks;
  submittedFiles?: TodoContractSubmittedFile[];
  previouslyDelivered?: Array<{ file: string; actualLines: number }>;
  contracts?: TodoContract[];
  multiChecks?: TodoMultiContractChecks;
}

export type TodoDeliverySubmittedFile = TodoContractSubmittedFile;

export interface TodoDeliveryReviewPayload {
  todoId: string;
  todoText: string;
  todoCreatedBy: TodoOrigin;
  submittedFiles: TodoDeliverySubmittedFile[];
  batchChecks: TodoDeliveryBatchChecks;
  totalRequired: number;
  deliveredBefore: number;
  projectedDeliveredAfter: number;
  remainingAfter: number;
  agentNote: string;
}

/**
 * Payload for `todo_scope_add_review`: an agent asks to extend a force-locked todo's
 * write allowance with more files. Accept adds them to TodoForceLock.scopeFiles;
 * Decline keeps the lock untouched and returns the reason to the agent.
 */
export interface TodoScopeAddFile {
  /** Normalized requested file (basename or workspace-relative path). */
  file: string;
  /** Workspace-relative path as resolved on disk (same as file when not on disk yet). */
  resolvedPath: string;
  fileExists: boolean;
}

export interface TodoScopeAddPayload {
  todoId: string;
  todoText: string;
  todoCreatedBy: TodoOrigin;
  expectedFile: string;
  /** Files already approved in this lock's scope. */
  scopeFiles: string[];
  /** Files requested in this batch — uncapped; the user decides via one Accept/Decline. */
  requestedFiles: TodoScopeAddFile[];
  agentReason: string;
}

export interface ForceShellReviewPayload {
  tool: 'shell_run' | 'shell_background' | 'shell_wait';
  command?: string;
  cwd?: string;
  taskId?: string;
  timeoutSec?: number;
  timeoutMs?: number;
  workspaceRoot?: string;
  isDangerous?: boolean;
  dangerReason?: string;
  dangerCategory?: DangerousCommandCategory;
  forcedTodos: Array<{ todoId: string; todoText: string; expectedFile: string }>;
}

export interface OperatorGateRequest {
  id: string;
  sessionId?: string;
  createdAt: number;
  kind:
    | 'lockdown_ack'
    | 'apology'
    | 'seize_choice'
    | 'todo_contract_review'
    | 'todo_delivery_review'
    | 'todo_scope_add_review'
    | 'force_shell_review';

  enforcementLevel?: 3 | 4 | 5;

  noticePreview?: string;

  apologyText?: string;

  continueCount?: number;

  lastReasoningSnippet?: string;

  todoContract?: TodoContractReviewPayload;

  todoDelivery?: TodoDeliveryReviewPayload;

  todoScopeAdd?: TodoScopeAddPayload;

  forceShell?: ForceShellReviewPayload;

  autoDecision?: GateAutoDecisionMode;

  autoDecisionAt?: number;
}

export const GATE_AUTO_DECISION_TIMEOUT_MS = 60_000;

export interface OperatorGateDecision {
  verdict: 'accept' | 'reject';

  operatorReason: string;

  updatedContract?: TodoContract;

  updatedContracts?: TodoContract[];
}

export type DecideGateResult =
  | { ok: true }
  | { ok: false; status: 400 | 404; error: string };

interface PendingGate {
  request: OperatorGateRequest;
  resolve: (decision: OperatorGateDecision) => void;
  onAbort?: () => void;
}

const pending = new Map<string, PendingGate>();


export interface OperatorGateContext {
  signal?: AbortSignal;

  autoDecisionTimeoutMs?: number;

  onGateRequest?: (request: OperatorGateRequest) => void;

  onGateResolved?: (id: string, decision: OperatorGateDecision) => void;
}


const ABORT_DECISION: OperatorGateDecision = {
  verdict: 'reject',
  operatorReason: 'The run ended before the operator decided.',
};

/**
 * Evaluates whether a Force Lock Shell gate request invokes a dangerous command
 * defined in `dangerousCommands.ts`. Re-runs `detectDangerousCommand` as defense-in-depth
 * even if the caller did not pre-populate `isDangerous`.
 */
export function evaluateForceShellDanger(forceShell?: ForceShellReviewPayload): {
  isDangerous: boolean;
  dangerReason?: string;
  dangerCategory?: DangerousCommandCategory;
} {
  if (!forceShell) return { isDangerous: false };
  const command = typeof forceShell.command === 'string' ? forceShell.command.trim() : '';
  if (command) {
    const cwdRaw = typeof forceShell.cwd === 'string' && forceShell.cwd.trim() ? forceShell.cwd.trim() : '.';
    const resolvedCwd = forceShell.workspaceRoot
      ? path.resolve(forceShell.workspaceRoot, cwdRaw)
      : path.isAbsolute(cwdRaw)
        ? cwdRaw
        : undefined;
    const match = detectDangerousCommand(command, forceShell.workspaceRoot, resolvedCwd);
    if (match) {
      return {
        isDangerous: true,
        dangerReason: forceShell.dangerReason ?? match.description,
        dangerCategory: forceShell.dangerCategory ?? match.category,
      };
    }
  }
  if (forceShell.isDangerous === true) {
    return {
      isDangerous: true,
      ...(forceShell.dangerReason ? { dangerReason: forceShell.dangerReason } : {}),
      ...(forceShell.dangerCategory ? { dangerCategory: forceShell.dangerCategory } : {}),
    };
  }
  return { isDangerous: false };
}

/**
 * Resolves the verdict enforced by the harness when an Auto-Decision timeout expires.
 * Even when a gate is configured to Auto-Accept, safety invariants override the
 * timeout verdict to `'reject'` for dangerous Force Lock Shell commands and failing
 * todo contract/delivery checks.
 */
export function resolveAutoTimeoutVerdict(
  request: OperatorGateRequest,
  mode: Exclude<GateAutoDecisionMode, 'off'>,
): 'accept' | 'reject' {
  if (mode === 'reject') return 'reject';

  if (request.kind === 'force_shell_review') {
    if (evaluateForceShellDanger(request.forceShell).isDangerous) {
      return 'reject';
    }
    return 'accept';
  }

  if (request.kind === 'todo_contract_review') {
    const contractPassed = request.todoContract
      ? request.todoContract.multiChecks
        ? request.todoContract.multiChecks.allPassed
        : request.todoContract.checks.allPassed
      : true;
    return contractPassed ? 'accept' : 'reject';
  }

  if (request.kind === 'todo_delivery_review') {
    const batchPassed = request.todoDelivery
      ? request.todoDelivery.batchChecks.allPassed
      : false;
    return batchPassed ? 'accept' : 'reject';
  }

  return 'accept';
}


export async function requestOperatorGate(
  request: Omit<OperatorGateRequest, 'id' | 'createdAt'>,
  ctx: OperatorGateContext = {},
): Promise<OperatorGateDecision> {
  const id = randomUUID();
  const createdAt = Date.now();
  const timeoutMs =
    typeof ctx.autoDecisionTimeoutMs === 'number' && Number.isFinite(ctx.autoDecisionTimeoutMs) && ctx.autoDecisionTimeoutMs > 0
      ? ctx.autoDecisionTimeoutMs
      : GATE_AUTO_DECISION_TIMEOUT_MS;
  const explicitMode = request.autoDecision;
  const resolveEffectiveMode = (): GateAutoDecisionMode =>
    explicitMode ?? getAutoDecisionPanelMode(request.kind);
  const initialMode = resolveEffectiveMode();
  let normalizedForceShell = request.forceShell;
  if (request.kind === 'force_shell_review' && request.forceShell) {
    const danger = evaluateForceShellDanger(request.forceShell);
    if (danger.isDangerous) {
      normalizedForceShell = {
        ...request.forceShell,
        isDangerous: true,
        ...(danger.dangerReason ? { dangerReason: danger.dangerReason } : {}),
        ...(danger.dangerCategory ? { dangerCategory: danger.dangerCategory } : {}),
      };
    }
  }
  const full: OperatorGateRequest = {
    ...request,
    ...(normalizedForceShell ? { forceShell: normalizedForceShell } : {}),
    id,
    createdAt,
    ...(initialMode !== 'off' ? { autoDecision: initialMode, autoDecisionAt: createdAt + timeoutMs } : {}),
  };

  return new Promise<OperatorGateDecision>((resolve) => {
    let settled = false;
    let autoTimer: ReturnType<typeof setTimeout> | null = null;
    let unsubscribeBucket: (() => void) | null = null;
    let activeMode: GateAutoDecisionMode = initialMode;
    const entry: PendingGate = {
      request: full,
      resolve: () => undefined,
    };

    const clearAutoTimer = (): void => {
      if (autoTimer !== null) {
        clearTimeout(autoTimer);
        autoTimer = null;
      }
    };

    const settle = (decision: OperatorGateDecision): void => {
      if (settled) return;
      settled = true;
      clearAutoTimer();
      unsubscribeBucket?.();
      unsubscribeBucket = null;
      if (entry.onAbort && ctx.signal) {
        ctx.signal.removeEventListener('abort', entry.onAbort);
      }
      pending.delete(id);
      ctx.onGateResolved?.(id, decision);
      resolve(decision);
    };

    const armAutoTimer = (mode: GateAutoDecisionMode): void => {
      clearAutoTimer();
      if (mode === 'off') {
        delete entry.request.autoDecision;
        delete entry.request.autoDecisionAt;
        return;
      }
      const deadline = Date.now() + timeoutMs;
      entry.request.autoDecision = mode;
      entry.request.autoDecisionAt = deadline;
      autoTimer = setTimeout(() => {
        if (settled) return;
        const verdict = resolveAutoTimeoutVerdict(entry.request, mode);
        const res = decideGate(id, verdict, '');
        if (!res.ok) settle({ verdict: 'reject', operatorReason: '' });
      }, timeoutMs);
    };

    entry.resolve = settle;
    if (ctx.signal) {
      if (ctx.signal.aborted) {
        settle(ABORT_DECISION);
        return;
      }
      entry.onAbort = () => settle(ABORT_DECISION);
      ctx.signal.addEventListener('abort', entry.onAbort, { once: true });
    }

    pending.set(id, entry);
    if (initialMode !== 'off') {
      armAutoTimer(initialMode);
    }
    unsubscribeBucket = onAutoDecisionBucketChange(() => {
      if (settled) return;
      const nextMode = resolveEffectiveMode();
      if (nextMode !== activeMode) {
        activeMode = nextMode;
        armAutoTimer(nextMode);
      }
    });
    ctx.onGateRequest?.(full);
  });
}


export function decideGate(
  id: string,
  verdict: 'accept' | 'reject',
  operatorReason: string,
  updatedContractRaw?: unknown,
  updatedContractsRaw?: unknown,
): DecideGateResult {
  const entry = pending.get(id);
  if (!entry) {
    return { ok: false, status: 404, error: 'Unknown or already-decided operator gate.' };
  }

  let updatedContract: TodoContract | undefined;
  let updatedContracts: TodoContract[] | undefined;
  if (entry.request.kind === 'todo_contract_review') {
    const payload = entry.request.todoContract;
    if (!payload) {
      return { ok: false, status: 400, error: 'Gate is missing todoContract payload.' };
    }
    if (updatedContractsRaw !== undefined && updatedContractsRaw !== null) {
      try {
        const normalizedList = normalizeTodoContracts(updatedContractsRaw);
        if (normalizedList.length === 0) {
          return { ok: false, status: 400, error: 'Updated contracts cannot be empty.' };
        }
        updatedContracts = normalizedList;
        updatedContract = normalizedList[0];
      } catch (error) {
        return {
          ok: false,
          status: 400,
          error: error instanceof Error ? error.message : 'Invalid updated contracts.',
        };
      }
    } else if (updatedContractRaw !== undefined && updatedContractRaw !== null) {
      try {
        const normalized = normalizeTodoContract(updatedContractRaw);
        if (!normalized) {
          return { ok: false, status: 400, error: 'Updated contract cannot be empty.' };
        }
        updatedContract = normalized;
        updatedContracts = [normalized];
      } catch (error) {
        return {
          ok: false,
          status: 400,
          error: error instanceof Error ? error.message : 'Invalid updated contract.',
        };
      }
    }
    const effectiveContracts =
      updatedContracts ??
      (Array.isArray(payload.contracts) && payload.contracts.length > 0 ? payload.contracts : [payload.contract]);
    const rawSubmitted =
      Array.isArray(payload.submittedFiles) && payload.submittedFiles.length > 0
        ? payload.submittedFiles.map((file) => ({ file: file.submittedFile, actualLines: file.actualLines }))
        : [{ file: payload.submittedFile, actualLines: payload.actualLines }];
    const submittedByNorm = new Map<string, { file: string; actualLines: number }>();
    for (const prev of payload.previouslyDelivered ?? []) {
      const key = normalizeFilePathForMatch(prev.file);
      if (key) submittedByNorm.set(key, prev);
    }
    for (const sub of rawSubmitted) {
      const key = normalizeFilePathForMatch(sub.file);
      if (key) submittedByNorm.set(key, sub);
    }
    const effectiveSubmitted = [...submittedByNorm.values()];
    if (verdict === 'accept') {
      const multiChecks = evaluateTodoContracts(effectiveContracts, effectiveSubmitted);
      if (!multiChecks.allPassed) {
        const reasons: string[] = [];
        for (const item of multiChecks.items) {
          if (item.checks.allPassed) continue;
          const prefix = effectiveContracts.length > 1 ? `[#${item.contractIndex + 1} ${item.contract.expectedFile}] ` : '';
          if (item.missingFile) {
            reasons.push(`${prefix}required file "${item.contract.expectedFile}" was not submitted`);
            continue;
          }
          if (!item.checks.fileNameMatches) {
            reasons.push(`${prefix}file name mismatch (expected "${item.contract.expectedFile}", got "${item.matchedFile}")`);
          }
          if (!item.checks.minLinesOk) {
            reasons.push(`${prefix}code line count ${item.actualLines} is below minimum ${item.contract.minLines}`);
          }
          if (!item.checks.maxLinesOk) {
            reasons.push(`${prefix}code line count ${item.actualLines} exceeds maximum ${item.contract.maxLines}`);
          }
        }
        return {
          ok: false,
          status: 400,
          error:
            `Cannot accept: submitted ${effectiveSubmitted.length === 1 ? 'file does' : 'files do'} not match contract ${formatContractsSpecSummary(effectiveContracts)} — ` +
            `${reasons.join('; ')}. Edit the contract specification in the popup or decline the submission.`,
        };
      }
    }
  } else if (entry.request.kind === 'todo_delivery_review') {
    const payload = entry.request.todoDelivery;
    if (!payload) {
      return { ok: false, status: 400, error: 'Gate is missing todoDelivery payload.' };
    }
    if (verdict === 'accept' && !payload.batchChecks.allPassed) {
      const reasons: string[] = [];
      for (const item of payload.batchChecks.items) {
        if (item.checks.allPassed) continue;
        if (!item.matchedRequirement) {
          reasons.push(`"${item.file}" is not in this todo's contracts or approved force scope`);
          continue;
        }
        if (!item.checks.minLinesOk) {
          reasons.push(
            `"${item.file}" has ${item.actualLines} code lines (below minimum ${item.matchedRequirement.minLines})`,
          );
        }
        if (!item.checks.maxLinesOk) {
          reasons.push(
            `"${item.file}" has ${item.actualLines} code lines (exceeds maximum ${item.matchedRequirement.maxLines})`,
          );
        }
      }
      return {
        ok: false,
        status: 400,
        error:
          `Cannot accept delivery batch (${payload.batchChecks.passedCount}/${payload.batchChecks.totalSubmitted} passed): ` +
          `${reasons.slice(0, 8).join('; ')}${reasons.length > 8 ? ` (+${reasons.length - 8} more)` : ''}. Decline the batch so the model fixes the failing file(s).`,
      };
    }
  }

  entry.resolve({
    verdict,
    operatorReason,
    ...(updatedContract ? { updatedContract } : {}),
    ...(updatedContracts ? { updatedContracts } : {}),
  });
  return { ok: true };
}


export function listPendingGates(): OperatorGateRequest[] {
  return [...pending.values()].map((entry) => entry.request);
}
