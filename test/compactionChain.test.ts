import assert from 'node:assert/strict';
import test from 'node:test';

import {
  assembleCumulativeSummaries,
  buildCompactionSystemInjection,
  COMPACTION_INJECTION_ID,
  formatSummaryIndexRanges,
  getActiveCheckpointNumber,
  parseSummaryRangeExpression,
  selectActiveCheckpointTurnsForSummarizer,
  stripCompactionInjections,
} from '../shared/compactionChain.js';
import { contextPlan, type PlanCompaction, type PlanTurn } from '../shared/contextPlan.js';

test('compaction chain progresses Checkpoint 1.0 -> 2.0 -> 3.0 with cumulative Summary 1..N system injection and isolated summarizer', () => {
  // Checkpoint 1.0 (before any compaction)
  assert.equal(getActiveCheckpointNumber(undefined), 1);
  assert.equal(buildCompactionSystemInjection(undefined), null);

  const cp1Turns: PlanTurn[] = [
    { id: 'u1', role: 'user', content: 'Build parser module' },
    { id: 'a1', role: 'assistant', content: 'Created parser.ts' },
  ];
  assert.deepEqual(
    selectActiveCheckpointTurnsForSummarizer({ turns: cp1Turns, compaction: undefined }).map((t) => t.id),
    ['u1', 'a1'],
  );

  // Compaction 1 -> Summary 1 -> enters Checkpoint 2.0
  const afterCompaction1: PlanCompaction = {
    summary: 'Summary 1: built parser.ts',
    coveredTurnIds: ['u1', 'a1'],
    trigger: 'context-limit',
    createdAt: 1000,
    checkpoints: [
      {
        id: 'checkpoint-1',
        index: 1,
        summary: 'Summary 1: built parser.ts',
        coveredTurnIds: ['u1', 'a1'],
        trigger: 'context-limit',
        createdAt: 1000,
        summaryTokens: 42,
      },
    ],
  };
  assert.equal(getActiveCheckpointNumber(afterCompaction1), 2);
  const injCp2 = buildCompactionSystemInjection(afterCompaction1);
  assert.ok(injCp2);
  assert.equal(injCp2.id, COMPACTION_INJECTION_ID);
  assert.match(injCp2.title, /Checkpoint 1\.0 .* 2\.0/);
  assert.match(injCp2.content, /ACTIVE CHECKPOINT 2\.0/);
  assert.match(injCp2.content, /Summary 1: built parser\.ts/);

  // Work inside Checkpoint 2.0
  const cp2Turns: PlanTurn[] = [
    ...cp1Turns,
    { id: 'cp-card-1', role: 'assistant', kind: 'compaction', content: 'Summary 1: built parser.ts' },
    { id: 'u2', role: 'user', content: 'Add evaluator module' },
    { id: 'a2', role: 'assistant', content: 'Created evaluator.ts' },
  ];

  // contextPlan must NOT inject a synthetic user turn for <compacted-summary> (it rides as System Injection)
  const plan2 = contextPlan({ turns: cp2Turns, compaction: afterCompaction1 });
  assert.equal(plan2.hasSummary, true);
  assert.deepEqual(plan2.tags, ['u2', 'a2']);
  assert.equal(plan2.messages.length, 2);
  assert.equal(plan2.messages.some((m) => String(m.content).includes('<compacted-summary>')), false);

  // Compaction 2: Summarizer MUST ONLY see Checkpoint 2.0 turns (u2, a2) and NEVER Summary 1 or compaction injection!
  const summarizerTurns2 = selectActiveCheckpointTurnsForSummarizer({ turns: cp2Turns, compaction: afterCompaction1 });
  assert.deepEqual(summarizerTurns2.map((t) => t.id), ['u2', 'a2']);
  const strippedForSummarizer = stripCompactionInjections([
    { id: 'agent-tools', title: 'Tools', content: '...' },
    injCp2,
  ]);
  assert.deepEqual(strippedForSummarizer.map((entry) => entry.id), ['agent-tools']);

  // Compaction 2 completes -> Summary 2 -> enters Checkpoint 3.0 with Summary 1 + Summary 2
  const afterCompaction2: PlanCompaction = {
    summary: 'Summary 1 + Summary 2',
    coveredTurnIds: ['u1', 'a1', 'u2', 'a2'],
    trigger: 'context-limit',
    createdAt: 2000,
    checkpoints: [
      ...afterCompaction1.checkpoints!,
      {
        id: 'checkpoint-2',
        index: 2,
        summary: 'Summary 2: built evaluator.ts',
        coveredTurnIds: ['u2', 'a2'],
        trigger: 'context-limit',
        createdAt: 2000,
        summaryTokens: 58,
      },
    ],
  };
  assert.equal(getActiveCheckpointNumber(afterCompaction2), 3);
  const bundle3 = assembleCumulativeSummaries(afterCompaction2);
  assert.equal(bundle3.checkpointCount, 2);
  assert.equal(bundle3.totalSummaryTokens, 100);
  assert.equal(bundle3.activeCheckpointLabel, '3.0');
  const injCp3 = buildCompactionSystemInjection(afterCompaction2);
  assert.ok(injCp3);
  assert.match(injCp3.title, /Checkpoints 1\.0.*2\.0 .* 3\.0/);
  assert.match(injCp3.content, /Summary 1: built parser\.ts/);
  assert.match(injCp3.content, /Summary 2: built evaluator\.ts/);
});

test('selective checkpoint summary injection and section filtering exclude disabled summaries from context while keeping turns covered', () => {
  const compaction: PlanCompaction = {
    summary: 'Cumulative 1..3',
    coveredTurnIds: ['u1', 'a1', 'u2', 'a2', 'u3', 'a3'],
    trigger: 'context-limit',
    createdAt: 3000,
    excludedSections: ['Errors and Fixes'],
    checkpoints: [
      {
        id: 'checkpoint-1',
        index: 1,
        summary: '## Primary Request and Intent\n- Build engine\n\n## Errors and Fixes\n- Fixed typo',
        coveredTurnIds: ['u1', 'a1'],
        trigger: 'context-limit',
        createdAt: 1000,
        summaryTokens: 40,
        injected: true,
      },
      {
        id: 'checkpoint-2',
        index: 2,
        summary: '## Primary Request and Intent\n- Intermediate step',
        coveredTurnIds: ['u2', 'a2'],
        trigger: 'context-limit',
        createdAt: 2000,
        summaryTokens: 120,
        injected: false,
      },
      {
        id: 'checkpoint-3',
        index: 3,
        summary: '## Primary Request and Intent\n- Finalize release',
        coveredTurnIds: ['u3', 'a3'],
        trigger: 'manual',
        createdAt: 3000,
        summaryTokens: 50,
        injected: true,
      },
    ],
  };

  const bundle = assembleCumulativeSummaries(compaction);
  assert.equal(bundle.totalCheckpointCount, 3);
  assert.equal(bundle.checkpointCount, 2);
  assert.equal(bundle.excludedCheckpointCount, 1);
  assert.deepEqual(bundle.injectedIndices, [1, 3]);
  assert.equal(formatSummaryIndexRanges(bundle.injectedIndices), '1, 3');
  assert.equal(bundle.activeCheckpointLabel, '4.0');
  // Covered turns from excluded Checkpoint 2 MUST remain covered so raw turns do not flood context
  assert.deepEqual(bundle.coveredTurnIds, ['u1', 'a1', 'u2', 'a2', 'u3', 'a3']);

  const inj = buildCompactionSystemInjection(compaction);
  assert.ok(inj);
  assert.match(inj.title, /Summary 1, 3 · 2\/3 active/);
  assert.match(inj.content, /Build engine/);
  assert.match(inj.content, /Finalize release/);
  assert.equal(inj.content.includes('Intermediate step'), false);
  assert.equal(inj.content.includes('Fixed typo'), false);

  const parsedSet = parseSummaryRangeExpression('1, 51-53', [1, 2, 50, 51, 52, 53, 54]);
  assert.deepEqual([...parsedSet].sort((a, b) => a - b), [1, 51, 52, 53]);
});
