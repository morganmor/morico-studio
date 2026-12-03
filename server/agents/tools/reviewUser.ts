import { randomUUID } from 'node:crypto';

import { listGoals } from '../../goals/store.js';
import { listTodos } from '../../todos/store.js';
import type { AgentToolContext, HarnessToolResult } from './shared.js';
import { str } from './shared.js';

export interface ReviewUserRequest {
  id: string;
  sessionId?: string;
  createdAt: number;
  summary: string;
  checklist?: string[];
}

export interface ReviewUserDecision {
  status: 'accepted' | 'declined';
  reason?: string;
}

export interface ReviewUserResolvedEvent {
  id: string;
  sessionId?: string;
  status: 'accepted' | 'declined';
  reason?: string;
  aborted?: boolean;
}

interface PendingReview {
  request: ReviewUserRequest;
  promise: Promise<{ status: 'accepted' | 'declined'; reason: string; aborted?: boolean }>;
  resolve: (outcome: { status: 'accepted' | 'declined'; reason: string; aborted?: boolean }) => void;
  onAbort?: () => void;
}

const pending = new Map<string, PendingReview>();

export function hasSessionTodoOrGoalWork(sessionId?: string): boolean {
  if (!sessionId) return false;
  for (const todo of listTodos(sessionId)) {
    if (!todo.sweptAt) return true;
  }
  for (const goal of listGoals(sessionId)) {
    if (goal.status === 'running') return true;
  }
  return false;
}

export function collectOpenTodoItems(sessionId?: string): string[] {
  if (!sessionId) return [];
  const open: string[] = [];

  for (const todo of listTodos(sessionId)) {
    if (todo.sweptAt) continue;
    if (!todo.done || todo.state === 'pending' || todo.state === 'in_progress') {
      open.push(`[${todo.state}] (${todo.id}) ${todo.text}`);
    }
  }

  for (const goal of listGoals(sessionId)) {
    if (goal.status !== 'running') continue;
    for (const item of goal.todos) {
      if (!item.done) {
        open.push(`[goal:${goal.title}] (${item.id}) ${item.text}`);
      }
    }
  }

  return open;
}

export function reviewVerdictFromToolOutput(text: string): 'accepted' | 'declined' | null {
  const firstLine = text.split('\n')[0]?.trim() ?? '';
  if (!firstLine.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(firstLine) as { status?: unknown };
    if (parsed.status === 'accepted') return 'accepted';
    if (parsed.status === 'declined') return 'declined';
  } catch {
  }
  return null;
}

export async function reviewUserTool(
  args: Record<string, unknown>,
  ctx: AgentToolContext,
): Promise<HarnessToolResult> {
  const openTodos = collectOpenTodoItems(ctx.sessionId);
  if (openTodos.length > 0) {
    return {
      ok: false,
      isError: true,
      errorCode: 'open_todos_remaining',
      text: [
        `CALL REFUSED — agent__review_user cannot be called while ${openTodos.length} todo(s) are still unfinished:`,
        ...openTodos.slice(0, 12).map((entry) => `- ${entry}`),
        '',
        'Complete and verify every open todo first, mark them completed with agent__todo_update (or agent__goal_update), and only then call agent__review_user.',
      ].join('\n'),
    };
  }

  const summary = str(args, 'summary').trim();
  const rawChecklist = Array.isArray(args.checklist) ? args.checklist : undefined;
  const checklist = rawChecklist
    ?.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    .map((item) => item.trim())
    .slice(0, 20);

  if (ctx.sessionId) {
    const existingForSession = [...pending.values()].find(
      (item) => item.request.sessionId === ctx.sessionId,
    );
    if (existingForSession) {
      const sharedOutcome = await existingForSession.promise;
      if (sharedOutcome.aborted) {
        return {
          ok: false,
          isError: true,
          errorCode: 'aborted',
          text: '[aborted — the generation was stopped before review_user completed]',
        };
      }
      if (sharedOutcome.status === 'accepted') {
        const payload: Record<string, unknown> = { status: 'accepted' };
        if (sharedOutcome.reason) payload.note = sharedOutcome.reason;
        return {
          ok: true,
          isError: false,
          text:
            `${JSON.stringify(payload)}\n\n` +
            'The user ACCEPTED your review. The turn lock is now released — conclude your turn concisely now without repeating your full report.',
        };
      }
      const effectiveSharedReason =
        sharedOutcome.reason ||
        'Declined by user without extra text — inspect the live output carefully and fix remaining issues.';
      return {
        ok: true,
        isError: false,
        text:
          `${JSON.stringify({ status: 'declined', reason: effectiveSharedReason })}\n\n` +
          'REVIEW DECLINED BY USER. Turn completion stays LOCKED. Immediately address every point in "reason" using your tools, then call agent__review_user again once resolved.',
      };
    }
  }

  const id = randomUUID();
  const request: ReviewUserRequest = {
    id,
    sessionId: ctx.sessionId,
    createdAt: Date.now(),
    summary,
    ...(checklist && checklist.length > 0 ? { checklist } : {}),
  };

  let resolvePromise!: (outcome: { status: 'accepted' | 'declined'; reason: string; aborted?: boolean }) => void;
  const reviewPromise = new Promise<{ status: 'accepted' | 'declined'; reason: string; aborted?: boolean }>((resolve) => {
    resolvePromise = resolve;
  });

  let settled = false;
  const entry: PendingReview = {
    request,
    promise: reviewPromise,
    resolve: () => undefined,
  };

  const settle = (decision: { status: 'accepted' | 'declined'; reason: string; aborted?: boolean }): void => {
    if (settled) return;
    settled = true;
    if (entry.onAbort && ctx.signal) {
      ctx.signal.removeEventListener('abort', entry.onAbort);
    }
    pending.delete(id);
    ctx.onReviewUserResolved?.({
      id,
      sessionId: ctx.sessionId,
      status: decision.status,
      ...(decision.reason ? { reason: decision.reason } : {}),
      ...(decision.aborted ? { aborted: true } : {}),
    });
    resolvePromise(decision);
  };

  entry.resolve = settle;
  if (ctx.signal) {
    if (ctx.signal.aborted) {
      settle({ status: 'declined', reason: 'The run was stopped before the user decided.', aborted: true });
    } else {
      entry.onAbort = () =>
        settle({ status: 'declined', reason: 'The run was stopped before the user decided.', aborted: true });
      ctx.signal.addEventListener('abort', entry.onAbort, { once: true });
    }
  }

  if (!settled) {
    pending.set(id, entry);
    ctx.onReviewUserRequest?.(request);
  }

  const outcome = await reviewPromise;

  if (outcome.aborted) {
    return {
      ok: false,
      isError: true,
      errorCode: 'aborted',
      text: '[aborted — the generation was stopped before review_user completed]',
    };
  }

  if (outcome.status === 'accepted') {
    const payload: Record<string, unknown> = { status: 'accepted' };
    if (outcome.reason) payload.note = outcome.reason;
    return {
      ok: true,
      isError: false,
      text:
        `${JSON.stringify(payload)}\n\n` +
        'The user ACCEPTED your review. The turn lock is now released — conclude your turn concisely now without repeating your full report (do not call further mutation tools unless explicitly asked in note).',
    };
  }

  const effectiveReason =
    outcome.reason || 'Declined by user without extra text — inspect the live output carefully and fix remaining issues.';
  return {
    ok: true,
    isError: false,
    text:
      `${JSON.stringify({ status: 'declined', reason: effectiveReason })}\n\n` +
      'REVIEW DECLINED BY USER. Turn completion stays LOCKED. Immediately address every point in "reason" using your tools (create/update todos if needed, modify code, and verify), then call agent__review_user again once resolved.',
  };
}

export function decideReviewUser(
  id: string,
  status: 'accepted' | 'declined',
  reason = '',
): ReviewUserRequest | null {
  const entry = pending.get(id);
  if (!entry) return null;
  const req = entry.request;
  entry.resolve({ status, reason: reason.trim() });
  return req;
}

export function listPendingReviews(sessionId?: string): ReviewUserRequest[] {
  const all = [...pending.values()].map((entry) => entry.request);
  if (!sessionId) return all;
  return all.filter((req) => !req.sessionId || req.sessionId === sessionId);
}
