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

import { estimateTokens } from './contextAccounting.js';
import {
  allCoveredTurnIds,
  filterSummaryByExcludedSections,
  formatCumulativeSummary,
  getCompactionCheckpoints,
  isCompactionCheckpointInjected,
  mergeExcludedSectionLists,
  type PlanCompaction,
  type PlanCompactionCheckpoint,
  type PlanConversation,
  type PlanTurn,
} from './contextPlan.js';

export const COMPACTION_INJECTION_ID = 'compaction-checkpoints';

export interface CumulativeSummaryBundle {
  checkpointCount: number;
  totalCheckpointCount: number;
  excludedCheckpointCount: number;
  injectedIndices: number[];
  activeCheckpointNumber: number;
  activeCheckpointLabel: string;
  coveredTurnIds: string[];
  totalSummaryTokens: number;
  totalStoredSummaryTokens: number;
  savedSummaryTokens: number;
  combinedSummary: string;
  checkpoints: PlanCompactionCheckpoint[];
  allCheckpoints: PlanCompactionCheckpoint[];
}

export interface CompactionSystemInjection {
  id: typeof COMPACTION_INJECTION_ID;
  title: string;
  content: string;
  checkpointCount: number;
  totalCheckpointCount: number;
  activeCheckpointLabel: string;
}

export function getActiveCheckpointNumber(compaction: PlanCompaction | undefined): number {
  const checkpoints = getCompactionCheckpoints(compaction);
  if (checkpoints.length === 0) return 1;
  let maxIndex = checkpoints.length;
  for (let i = 0; i < checkpoints.length; i += 1) {
    const num = checkpoints[i].index;
    if (typeof num === 'number' && Number.isFinite(num) && num > maxIndex) {
      maxIndex = Math.trunc(num);
    }
  }
  return maxIndex + 1;
}

export function formatCheckpointLabel(index: number): string {
  return `${Math.max(1, Math.trunc(index))}.0`;
}

export function formatSummaryIndexRanges(indices: readonly number[]): string {
  const sorted = [...new Set(indices.map((n) => Math.max(1, Math.trunc(n))))].sort((a, b) => a - b);
  if (sorted.length === 0) return '';
  const parts: string[] = [];
  let start = sorted[0];
  let prev = sorted[0];
  for (let i = 1; i < sorted.length; i += 1) {
    const cur = sorted[i];
    if (cur === prev + 1) {
      prev = cur;
    } else {
      parts.push(start === prev ? `${start}` : `${start}–${prev}`);
      start = cur;
      prev = cur;
    }
  }
  parts.push(start === prev ? `${start}` : `${start}–${prev}`);
  return parts.join(', ');
}

export function formatCheckpointLabelRanges(indices: readonly number[]): string {
  const sorted = [...new Set(indices.map((n) => Math.max(1, Math.trunc(n))))].sort((a, b) => a - b);
  if (sorted.length === 0) return '';
  const parts: string[] = [];
  let start = sorted[0];
  let prev = sorted[0];
  for (let i = 1; i < sorted.length; i += 1) {
    const cur = sorted[i];
    if (cur === prev + 1) {
      prev = cur;
    } else {
      parts.push(
        start === prev
          ? formatCheckpointLabel(start)
          : `${formatCheckpointLabel(start)}–${formatCheckpointLabel(prev)}`,
      );
      start = cur;
      prev = cur;
    }
  }
  parts.push(
    start === prev
      ? formatCheckpointLabel(start)
      : `${formatCheckpointLabel(start)}–${formatCheckpointLabel(prev)}`,
  );
  return parts.join(', ');
}

export function parseSummaryRangeExpression(expr: string, availableIndices: readonly number[]): Set<number> {
  const available = new Set(availableIndices);
  const selected = new Set<number>();
  const tokens = expr
    .split(/[,;\s]+/)
    .map((t) => t.trim())
    .filter(Boolean);
  for (const token of tokens) {
    const rangeMatch = /^(\d+)\s*(?:[-–—]|\.\.)\s*(\d+)$/.exec(token);
    if (rangeMatch) {
      const a = Number(rangeMatch[1]);
      const b = Number(rangeMatch[2]);
      const lo = Math.min(a, b);
      const hi = Math.max(a, b);
      for (const idx of available) {
        if (idx >= lo && idx <= hi) selected.add(idx);
      }
      continue;
    }
    const singleMatch = /^#?(\d+)(?:\.0)?$/.exec(token);
    if (singleMatch) {
      const n = Number(singleMatch[1]);
      if (available.has(n)) selected.add(n);
    }
  }
  return selected;
}

export function checkpointStoredTokens(cp: Pick<PlanCompactionCheckpoint, 'summary' | 'summaryTokens'>): number {
  if (typeof cp.summaryTokens === 'number' && cp.summaryTokens > 0) {
    return cp.summaryTokens;
  }
  const text = (cp.summary ?? '').trim();
  return text ? estimateTokens(text) : 0;
}

export function checkpointEffectiveSummary(
  cp: Pick<PlanCompactionCheckpoint, 'summary' | 'excludedSections'>,
  globalExcludedSections?: readonly string[],
): string {
  const mergedExcluded = mergeExcludedSectionLists(globalExcludedSections, cp.excludedSections);
  return filterSummaryByExcludedSections(cp.summary, mergedExcluded);
}

export function checkpointEffectiveTokens(
  cp: Pick<PlanCompactionCheckpoint, 'summary' | 'summaryTokens' | 'injected' | 'excludedSections'>,
  globalExcludedSections?: readonly string[],
): number {
  if (!isCompactionCheckpointInjected(cp)) return 0;
  const mergedExcluded = mergeExcludedSectionLists(globalExcludedSections, cp.excludedSections);
  if (mergedExcluded.length === 0) {
    return checkpointStoredTokens(cp);
  }
  const filtered = filterSummaryByExcludedSections(cp.summary, mergedExcluded);
  if (!filtered) return 0;
  if (filtered === (cp.summary ?? '').trim()) {
    return checkpointStoredTokens(cp);
  }
  return estimateTokens(filtered);
}

export function assembleCumulativeSummaries(
  compaction: PlanCompaction | undefined,
): CumulativeSummaryBundle {
  const allCheckpoints = getCompactionCheckpoints(compaction);
  const coveredTurnIds = allCoveredTurnIds(compaction);
  const activeCheckpointNumber = getActiveCheckpointNumber(compaction);
  const globalExcluded = compaction?.excludedSections;

  let totalStoredSummaryTokens = 0;
  let totalSummaryTokens = 0;
  const injectedCheckpoints: PlanCompactionCheckpoint[] = [];
  const injectedIndices: number[] = [];
  const summaryBlocks: string[] = [];

  for (let idx = 0; idx < allCheckpoints.length; idx += 1) {
    const cp = allCheckpoints[idx];
    const num = typeof cp.index === 'number' && cp.index > 0 ? Math.trunc(cp.index) : idx + 1;
    const storedTok = checkpointStoredTokens(cp);
    totalStoredSummaryTokens += storedTok;

    if (!isCompactionCheckpointInjected(cp)) continue;
    const effectiveText = checkpointEffectiveSummary(cp, globalExcluded);
    if (!effectiveText) continue;

    injectedCheckpoints.push(cp);
    injectedIndices.push(num);
    totalSummaryTokens += checkpointEffectiveTokens(cp, globalExcluded);
    summaryBlocks.push(`[Checkpoint ${formatCheckpointLabel(num)} — Summary ${num}]\n${effectiveText}`);
  }

  const combinedSummary =
    summaryBlocks.length > 0
      ? summaryBlocks.join('\n\n---\n\n')
      : formatCumulativeSummary(injectedCheckpoints, globalExcluded);

  const excludedCheckpointCount = Math.max(0, allCheckpoints.length - injectedCheckpoints.length);
  const savedSummaryTokens = Math.max(0, totalStoredSummaryTokens - totalSummaryTokens);

  return {
    checkpointCount: injectedCheckpoints.length,
    totalCheckpointCount: allCheckpoints.length,
    excludedCheckpointCount,
    injectedIndices,
    activeCheckpointNumber,
    activeCheckpointLabel: formatCheckpointLabel(activeCheckpointNumber),
    coveredTurnIds,
    totalSummaryTokens,
    totalStoredSummaryTokens,
    savedSummaryTokens,
    combinedSummary,
    checkpoints: injectedCheckpoints,
    allCheckpoints,
  };
}

export function buildCompactionSystemInjection(
  compaction: PlanCompaction | undefined,
): CompactionSystemInjection | null {
  const bundle = assembleCumulativeSummaries(compaction);
  if (bundle.checkpointCount === 0 || !bundle.combinedSummary.trim()) return null;

  const isFullContiguousChain =
    bundle.excludedCheckpointCount === 0 &&
    bundle.injectedIndices.length === bundle.totalCheckpointCount &&
    bundle.injectedIndices.every((num, idx) => num === idx + 1);

  let title: string;
  let summaryHeaderLine: string;

  if (isFullContiguousChain) {
    const lastSummaryNum = bundle.checkpointCount;
    title =
      lastSummaryNum === 1
        ? `Context injection · Checkpoint 1.0 → ${bundle.activeCheckpointLabel} (Summary 1)`
        : `Context injection · Checkpoints 1.0–${formatCheckpointLabel(lastSummaryNum)} → ${bundle.activeCheckpointLabel} (Summary 1–${lastSummaryNum})`;
    summaryHeaderLine = `The blocks below carry the cumulative summaries from Checkpoint 1.0 through Checkpoint ${formatCheckpointLabel(lastSummaryNum)} (${lastSummaryNum} ${lastSummaryNum === 1 ? 'summary' : 'summaries'}).`;
  } else {
    const cpRange = formatCheckpointLabelRanges(bundle.injectedIndices);
    const sumRange = formatSummaryIndexRanges(bundle.injectedIndices);
    const activeRatio =
      bundle.totalCheckpointCount > bundle.checkpointCount
        ? ` · ${bundle.checkpointCount}/${bundle.totalCheckpointCount} active`
        : '';
    title =
      bundle.injectedIndices.length === 1
        ? `Context injection · Checkpoint ${cpRange} → ${bundle.activeCheckpointLabel} (Summary ${sumRange}${activeRatio})`
        : `Context injection · Checkpoints ${cpRange} → ${bundle.activeCheckpointLabel} (Summary ${sumRange}${activeRatio})`;
    summaryHeaderLine =
      bundle.injectedIndices.length === 1
        ? `The block below carries Checkpoint ${cpRange} (Summary ${sumRange}; ${bundle.checkpointCount} of ${bundle.totalCheckpointCount} ${bundle.totalCheckpointCount === 1 ? 'summary' : 'summaries'} injected into context).`
        : `The blocks below carry the selected checkpoint summaries from Checkpoints ${cpRange} (Summary ${sumRange}; ${bundle.checkpointCount} of ${bundle.totalCheckpointCount} summaries injected into context).`;
  }

  const content = [
    `COMPACTION MEMORY — ACTIVE CHECKPOINT ${bundle.activeCheckpointLabel}.`,
    summaryHeaderLine,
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
    totalCheckpointCount: bundle.totalCheckpointCount,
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
