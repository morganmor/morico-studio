

import { randomUUID } from 'node:crypto';

import {
  evaluateTodoContract,
  formatContractSpecSummary,
  normalizeTodoContract,
  type CodeLineStats,
  type TodoContract,
  type TodoContractChecks,
  type TodoOrigin,
} from '../../shared/todoContract.js';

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
}

export interface OperatorGateRequest {
  id: string;
  sessionId?: string;
  createdAt: number;
  kind: 'lockdown_ack' | 'apology' | 'seize_choice' | 'todo_contract_review';

  enforcementLevel?: 3 | 4 | 5;

  noticePreview?: string;

  apologyText?: string;

  continueCount?: number;

  lastReasoningSnippet?: string;

  todoContract?: TodoContractReviewPayload;
}

export interface OperatorGateDecision {
  verdict: 'accept' | 'reject';

  operatorReason: string;

  updatedContract?: TodoContract;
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

  onGateRequest?: (request: OperatorGateRequest) => void;

  onGateResolved?: (id: string, decision: OperatorGateDecision) => void;
}


const ABORT_DECISION: OperatorGateDecision = {
  verdict: 'reject',
  operatorReason: 'The run ended before the operator decided.',
};


export async function requestOperatorGate(
  request: Omit<OperatorGateRequest, 'id' | 'createdAt'>,
  ctx: OperatorGateContext = {},
): Promise<OperatorGateDecision> {
  const id = randomUUID();
  const full: OperatorGateRequest = { ...request, id, createdAt: Date.now() };

  return new Promise<OperatorGateDecision>((resolve) => {
    let settled = false;
    const entry: PendingGate = {
      request: full,
      resolve: () => undefined,
    };

    const settle = (decision: OperatorGateDecision): void => {
      if (settled) return;
      settled = true;
      if (entry.onAbort && ctx.signal) {
        ctx.signal.removeEventListener('abort', entry.onAbort);
      }
      pending.delete(id);
      ctx.onGateResolved?.(id, decision);
      resolve(decision);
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
    ctx.onGateRequest?.(full);
  });
}


export function decideGate(
  id: string,
  verdict: 'accept' | 'reject',
  operatorReason: string,
  updatedContractRaw?: unknown,
): DecideGateResult {
  const entry = pending.get(id);
  if (!entry) {
    return { ok: false, status: 404, error: 'Unknown or already-decided operator gate.' };
  }

  let updatedContract: TodoContract | undefined;
  if (entry.request.kind === 'todo_contract_review') {
    const payload = entry.request.todoContract;
    if (!payload) {
      return { ok: false, status: 400, error: 'Gate is missing todoContract payload.' };
    }
    if (updatedContractRaw !== undefined && updatedContractRaw !== null) {
      try {
        const normalized = normalizeTodoContract(updatedContractRaw);
        if (!normalized) {
          return { ok: false, status: 400, error: 'Updated contract cannot be empty.' };
        }
        updatedContract = normalized;
      } catch (error) {
        return {
          ok: false,
          status: 400,
          error: error instanceof Error ? error.message : 'Invalid updated contract.',
        };
      }
    }
    const effectiveContract = updatedContract ?? payload.contract;
    if (verdict === 'accept') {
      const checks = evaluateTodoContract(effectiveContract, payload.submittedFile, payload.actualLines);
      if (!checks.allPassed) {
        const reasons: string[] = [];
        if (!checks.fileNameMatches) {
          reasons.push(`file name mismatch (expected "${effectiveContract.expectedFile}", got "${payload.submittedFile}")`);
        }
        if (!checks.minLinesOk) {
          reasons.push(`code line count ${payload.actualLines} is below minimum ${effectiveContract.minLines}`);
        }
        if (!checks.maxLinesOk) {
          reasons.push(`code line count ${payload.actualLines} exceeds maximum ${effectiveContract.maxLines}`);
        }
        return {
          ok: false,
          status: 400,
          error:
            `Cannot accept: submitted file does not match contract ${formatContractSpecSummary(effectiveContract)} — ` +
            `${reasons.join('; ')}. Edit the contract specification in the popup or decline the submission.`,
        };
      }
    }
  }

  entry.resolve({
    verdict,
    operatorReason,
    ...(updatedContract ? { updatedContract } : {}),
  });
  return { ok: true };
}


export function listPendingGates(): OperatorGateRequest[] {
  return [...pending.values()].map((entry) => entry.request);
}
