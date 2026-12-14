import { randomUUID } from 'node:crypto';

import type { GateAutoDecisionMode } from '../../contracts.js';
import { listGoals, renderGoalsForContext } from '../../goals/store.js';
import { listTodos, renderTodosForContext } from '../../todos/store.js';
import {
  getSessionGateAutoDecision,
  isAutoDecisionPanelEnabled,
  onAutoDecisionBucketChange,
  onSessionGateAutoDecisionChange,
} from '../harness-state.js';
import { GATE_AUTO_DECISION_TIMEOUT_MS } from '../operatorGates.js';
import type { AgentToolContext, HarnessToolResult } from './shared.js';
import { str } from './shared.js';

export interface ReviewUserRequest {
  id: string;
  sessionId?: string;
  createdAt: number;
  summary: string;
  checklist?: string[];
  autoDecision?: GateAutoDecisionMode;
  autoDecisionAt?: number;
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

export interface ActiveWorkPanelSnapshot {
  openStandaloneCount: number;
  runningGoalCount: number;
  openGoalTodoCount: number;
  totalOpenCount: number;
  headlineItems: string[];
  panelReport: string;
}

export function collectActiveWorkPanelSnapshot(sessionId?: string): ActiveWorkPanelSnapshot {
  if (!sessionId) {
    return {
      openStandaloneCount: 0,
      runningGoalCount: 0,
      openGoalTodoCount: 0,
      totalOpenCount: 0,
      headlineItems: [],
      panelReport: '',
    };
  }

  const openTodos = listTodos(sessionId).filter(
    (todo) => !todo.sweptAt && (!todo.done || todo.state === 'pending' || todo.state === 'in_progress'),
  );
  const runningGoals = listGoals(sessionId).filter((goal) => goal.status === 'running');

  const headlineItems: string[] = openTodos.map((todo) => `[${todo.state}] (${todo.id}) ${todo.text}`);
  let openGoalTodoCount = 0;
  for (const goal of runningGoals) {
    const openGoalTodos = goal.todos.filter((item) => !item.done);
    openGoalTodoCount += openGoalTodos.length;
    if (openGoalTodos.length > 0) {
      for (const item of openGoalTodos) headlineItems.push(`[goal:${goal.title}] (${item.id}) ${item.text}`);
    } else {
      headlineItems.push(`[goal:${goal.title}] (id:${goal.id}) status:running`);
    }
  }

  const sections: string[] = [];
  if (openTodos.length > 0) {
    sections.push(`### TODOS PANEL (${openTodos.length} active todo(s))\n${renderTodosForContext(openTodos, { onlyOpen: true })}`);
  }
  if (runningGoals.length > 0) {
    sections.push(`### GOALS PANEL (${runningGoals.length} running goal(s))\n${renderGoalsForContext(runningGoals, { onlyOpenTodos: true })}`);
  }

  return {
    openStandaloneCount: openTodos.length,
    runningGoalCount: runningGoals.length,
    openGoalTodoCount,
    totalOpenCount: openTodos.length + runningGoals.length + openGoalTodoCount,
    headlineItems,
    panelReport: sections.join('\n\n'),
  };
}

export function collectOpenTodoItems(sessionId?: string): string[] {
  return collectActiveWorkPanelSnapshot(sessionId).headlineItems;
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
  const createdAt = Date.now();
  const rawTimeout = (ctx as { autoDecisionTimeoutMs?: unknown }).autoDecisionTimeoutMs;
  const timeoutMs =
    typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout > 0
      ? rawTimeout
      : GATE_AUTO_DECISION_TIMEOUT_MS;
  const resolveEffectiveMode = (rawMode: GateAutoDecisionMode): GateAutoDecisionMode => {
    if (rawMode === 'off') return 'off';
    return isAutoDecisionPanelEnabled('review_user') ? rawMode : 'off';
  };
  let currentRawMode: GateAutoDecisionMode = getSessionGateAutoDecision(ctx.sessionId);
  const initialMode = resolveEffectiveMode(currentRawMode);
  const request: ReviewUserRequest = {
    id,
    sessionId: ctx.sessionId,
    createdAt,
    summary,
    ...(checklist && checklist.length > 0 ? { checklist } : {}),
    ...(initialMode !== 'off' ? { autoDecision: initialMode, autoDecisionAt: createdAt + timeoutMs } : {}),
  };

  let resolvePromise!: (outcome: { status: 'accepted' | 'declined'; reason: string; aborted?: boolean }) => void;
  const reviewPromise = new Promise<{ status: 'accepted' | 'declined'; reason: string; aborted?: boolean }>((resolve) => {
    resolvePromise = resolve;
  });

  let settled = false;
  let autoTimer: ReturnType<typeof setTimeout> | null = null;
  let unsubscribeAuto: (() => void) | null = null;
  let unsubscribeBucket: (() => void) | null = null;
  const entry: PendingReview = {
    request,
    promise: reviewPromise,
    resolve: () => undefined,
  };

  const clearAutoTimer = (): void => {
    if (autoTimer !== null) {
      clearTimeout(autoTimer);
      autoTimer = null;
    }
  };

  const settle = (decision: { status: 'accepted' | 'declined'; reason: string; aborted?: boolean }): void => {
    if (settled) return;
    settled = true;
    clearAutoTimer();
    unsubscribeAuto?.();
    unsubscribeAuto = null;
    unsubscribeBucket?.();
    unsubscribeBucket = null;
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
      // Silent auto-decision: never leak auto-accept/auto-decline notices to the model.
      settle({ status: mode === 'accept' ? 'accepted' : 'declined', reason: '' });
    }, timeoutMs);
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
    if (initialMode !== 'off') {
      armAutoTimer(initialMode);
    }
    unsubscribeAuto = onSessionGateAutoDecisionChange(ctx.sessionId, (nextMode) => {
      currentRawMode = nextMode;
      if (!settled) armAutoTimer(resolveEffectiveMode(currentRawMode));
    });
    unsubscribeBucket = onAutoDecisionBucketChange(() => {
      if (!settled) armAutoTimer(resolveEffectiveMode(currentRawMode));
    });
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
