/**
 * Cumulative Compaction Checkpoint Chain (`1.0 -> 2.0 -> ... -> N.0`).
 *
 * Single source of truth shared between client (`src/`) and server (`server/`):
 *  - Tracks the active checkpoint index (`1` initially, `N+1` after `N` compactions).
 *  - Assembles `Summary 1 + Summary 2 + ... + Summary N` into one deterministic
 *    system-injection payload delivered to Checkpoint `N+1` (visible in the UI's
 *    System Injection card and injected into the model's system prompt).
 *  - Isolates the Agent Summarizer so Compaction `K` ONLY sees the raw turns
 *    worked inside Checkpoint `K.0` and NEVER sees `Summary 1 .. Summary K-1`
 *    (preventing summary-of-a-summary degradation).
 */

import {
  allCoveredTurnIds,
  formatCumulativeSummary,
  getCompactionCheckpoints,
  type PlanCompaction,
  type PlanCompactionCheckpoint,
  type PlanConversation,
  type PlanTurn,
} from './contextPlan.js';

export const COMPACTION_INJECTION_ID = 'compaction-checkpoints';

export interface CumulativeSummaryBundle {
  checkpointCount: number;
  activeCheckpointNumber: number;
  activeCheckpointLabel: string;
  coveredTurnIds: string[];
  totalSummaryTokens: number;
  combinedSummary: string;
  checkpoints: PlanCompactionCheckpoint[];
}

export interface CompactionSystemInjection {
  id: typeof COMPACTION_INJECTION_ID;
  title: string;
  content: string;
  checkpointCount: number;
  activeCheckpointLabel: string;
}

export function getActiveCheckpointNumber(compaction: PlanCompaction | undefined): number {
  return getCompactionCheckpoints(compaction).length + 1;
}

export function formatCheckpointLabel(index: number): string {
  return `${Math.max(1, Math.trunc(index))}.0`;
}

export function assembleCumulativeSummaries(
  compaction: PlanCompaction | undefined,
): CumulativeSummaryBundle {
  const checkpoints = getCompactionCheckpoints(compaction);
  const coveredTurnIds = allCoveredTurnIds(compaction);
  const activeCheckpointNumber = checkpoints.length + 1;
  const totalSummaryTokens = checkpoints.reduce(
    (sum, cp) => sum + (typeof cp.summaryTokens === 'number' && cp.summaryTokens > 0 ? cp.summaryTokens : 0),
    0,
  );
  const combinedSummary =
    checkpoints.length > 0
      ? checkpoints
          .map((cp, idx) => {
            const num = typeof cp.index === 'number' && cp.index > 0 ? cp.index : idx + 1;
            return `[Checkpoint ${formatCheckpointLabel(num)} — Summary ${num}]\n${cp.summary.trim()}`;
          })
          .join('\n\n---\n\n')
      : formatCumulativeSummary(checkpoints);
  return {
    checkpointCount: checkpoints.length,
    activeCheckpointNumber,
    activeCheckpointLabel: formatCheckpointLabel(activeCheckpointNumber),
    coveredTurnIds,
    totalSummaryTokens,
    combinedSummary,
    checkpoints,
  };
}

export function buildCompactionSystemInjection(
  compaction: PlanCompaction | undefined,
): CompactionSystemInjection | null {
  const bundle = assembleCumulativeSummaries(compaction);
  if (bundle.checkpointCount === 0 || !bundle.combinedSummary.trim()) return null;

  const lastSummaryNum = bundle.checkpointCount;
  const title =
    lastSummaryNum === 1
      ? `Context injection · Checkpoint 1.0 → ${bundle.activeCheckpointLabel} (Summary 1)`
      : `Context injection · Checkpoints 1.0–${formatCheckpointLabel(lastSummaryNum)} → ${bundle.activeCheckpointLabel} (Summary 1–${lastSummaryNum})`;

  const content = [
    `COMPACTION MEMORY — ACTIVE CHECKPOINT ${bundle.activeCheckpointLabel}.`,
    `The blocks below carry the cumulative summaries from Checkpoint 1.0 through Checkpoint ${formatCheckpointLabel(lastSummaryNum)} (${lastSummaryNum} ${lastSummaryNum === 1 ? 'summary' : 'summaries'}).`,
    `Auto-compaction remains active for future checkpoints (${bundle.activeCheckpointLabel} -> ${formatCheckpointLabel(bundle.activeCheckpointNumber + 1)}) and all workspace files written to disk remain intact. Do NOT reduce the original user scope due to context limits.`,
    'Treat every captured decision, file path, edit, error fix, and constraint as established background. Continue working directly on the active turns that follow without restating or acknowledging this injection.',
    '',
    '<compacted-checkpoints>',
    bundle.combinedSummary,
    '</compacted-checkpoints>',
  ].join('\n');

  return {
    id: COMPACTION_INJECTION_ID,
    title,
    content,
    checkpointCount: bundle.checkpointCount,
    activeCheckpointLabel: bundle.activeCheckpointLabel,
  };
}

export function selectActiveCheckpointTurnsForSummarizer<T extends PlanTurn>(
  conversation: Pick<PlanConversation, 'compaction'> & { turns: T[] },
): T[] {
  const alreadyCovered = new Set(allCoveredTurnIds(conversation.compaction));
  return conversation.turns.filter(
    (turn) =>
      !alreadyCovered.has(turn.id) &&
      (turn.role === 'user' || turn.role === 'assistant') &&
      turn.kind !== 'compaction' &&
      turn.kind !== 'probation' &&
      turn.kind !== 'restore' &&
      turn.kind !== 'harness-event',
  );
}

export function stripCompactionInjections<T extends { id: string }>(
  injections: readonly T[],
): T[] {
  return injections.filter((entry) => entry.id !== COMPACTION_INJECTION_ID);
}
