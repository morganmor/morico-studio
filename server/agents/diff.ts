

const CONTEXT_LINES = 3;

/**
 * Cell budget (n*m) for ONE exact-LCS sub-problem. Larger gaps are split on
 * unique common lines first (see `anchorOps`), and only a gap that still has
 * no usable anchor becomes a plain delete-then-insert block. There is no cap on
 * how many lines a diff may contain: every line of both sides is always
 * emitted, so the caller never receives a shortened ("truncated") diff.
 */
const DP_CELL_BUDGET = 4_000_000;
const MAX_ANCHOR_DEPTH = 48;

type Op = { type: 'same' | 'add' | 'del'; text: string };


function dpOps(before: string[], after: string[]): Op[] {
  const n = before.length;
  const m = after.length;
  const table: Uint32Array[] = [];
  for (let i = 0; i <= n; i += 1) table.push(new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    const row = table[i];
    const next = table[i + 1];
    for (let j = m - 1; j >= 0; j -= 1) {
      row[j] = before[i] === after[j] ? next[j + 1] + 1 : Math.max(next[j], row[j + 1]);
    }
  }
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (before[i] === after[j]) {
      ops.push({ type: 'same', text: before[i] });
      i += 1;
      j += 1;
    } else if (table[i + 1][j] >= table[i][j + 1]) {
      ops.push({ type: 'del', text: before[i] });
      i += 1;
    } else {
      ops.push({ type: 'add', text: after[j] });
      j += 1;
    }
  }
  while (i < n) ops.push({ type: 'del', text: before[i++] });
  while (j < m) ops.push({ type: 'add', text: after[j++] });
  return ops;
}


function replaceAllOps(before: string[], after: string[]): Op[] {
  const ops: Op[] = [];
  for (const line of before) ops.push({ type: 'del', text: line });
  for (const line of after) ops.push({ type: 'add', text: line });
  return ops;
}


function gapOps(before: string[], after: string[], depth: number): Op[] {
  if (before.length === 0) return after.map((line) => ({ type: 'add' as const, text: line }));
  if (after.length === 0) return before.map((line) => ({ type: 'del' as const, text: line }));
  if (before.length * after.length <= DP_CELL_BUDGET) return dpOps(before, after);
  if (depth > MAX_ANCHOR_DEPTH) return replaceAllOps(before, after);
  return anchorOps(before, after, depth);
}


function anchorOps(before: string[], after: string[], depth: number): Op[] {
  const beforeCounts = new Map<string, number>();
  for (const line of before) beforeCounts.set(line, (beforeCounts.get(line) ?? 0) + 1);
  const afterCounts = new Map<string, number>();
  const afterIndex = new Map<string, number>();
  for (let j = 0; j < after.length; j += 1) {
    const line = after[j];
    afterCounts.set(line, (afterCounts.get(line) ?? 0) + 1);
    afterIndex.set(line, j);
  }
  const chain: Array<{ i: number; j: number }> = [];
  let lastI = -1;
  let lastJ = -1;
  for (let i = 0; i < before.length; i += 1) {
    const line = before[i];
    if ((beforeCounts.get(line) ?? 0) !== 1) continue;
    if ((afterCounts.get(line) ?? 0) !== 1) continue;
    const j = afterIndex.get(line);
    if (j === undefined) continue;
    if (i <= lastI || j <= lastJ) continue;
    chain.push({ i, j });
    lastI = i;
    lastJ = j;
  }
  if (chain.length === 0) return replaceAllOps(before, after);

  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  for (const anchor of chain) {
    for (const op of gapOps(before.slice(i, anchor.i), after.slice(j, anchor.j), depth + 1)) ops.push(op);
    ops.push({ type: 'same', text: before[anchor.i] });
    i = anchor.i + 1;
    j = anchor.j + 1;
  }
  for (const op of gapOps(before.slice(i), after.slice(j), depth + 1)) ops.push(op);
  return ops;
}


function lineOps(before: string[], after: string[]): Op[] {
  let start = 0;
  const shortest = Math.min(before.length, after.length);
  while (start < shortest && before[start] === after[start]) start += 1;
  let endBefore = before.length;
  let endAfter = after.length;
  while (endBefore > start && endAfter > start && before[endBefore - 1] === after[endAfter - 1]) {
    endBefore -= 1;
    endAfter -= 1;
  }
  const ops: Op[] = [];
  for (let i = 0; i < start; i += 1) ops.push({ type: 'same', text: before[i] });
  for (const op of gapOps(before.slice(start, endBefore), after.slice(start, endAfter), 0)) ops.push(op);
  for (let i = endBefore; i < before.length; i += 1) ops.push({ type: 'same', text: before[i] });
  return ops;
}


function wordDiff(beforeLine: string, afterLine: string): string | null {
  if (beforeLine.length < 40 || afterLine.length < 40) return null;
  const beforeWords = beforeLine.trim().split(/\s+/);
  const afterWords = afterLine.trim().split(/\s+/);
  const shared = beforeWords.filter((w) => afterWords.includes(w)).length;
  const minLen = Math.min(beforeWords.length, afterWords.length);
  if (minLen < 5 || shared / minLen < 0.5) return null;
  const ops = lineOps(beforeWords, afterWords);
  const changes: string[] = [];
  for (let i = 0; i < ops.length; i += 1) {
    if (ops[i].type === 'del') {
      const dels: string[] = [];
      let j = i;
      while (j < ops.length && ops[j].type === 'del') { dels.push(ops[j].text); j += 1; }
      const adds: string[] = [];
      while (j < ops.length && ops[j].type === 'add') { adds.push(ops[j].text); j += 1; }
      if (adds.length > 0) {
        changes.push(`${dels.join(' ')} → ${adds.join(' ')}`);
      } else {
        changes.push(`-${dels.join(' ')}`);
      }
      i = j - 1;
    } else if (ops[i].type === 'add') {
      changes.push(`+${ops[i].text}`);
    }
  }
  if (changes.length === 0 || changes.length > 8) return null;
  return `      \u2502 changed: ${changes.join('; ')}`;
}

export interface DiffOptions {
  label?: string;
  
  wordLevel?: boolean;
}


export interface DiffStat {
  added: number;
  removed: number;
}


export function diffStatFromOps(before: string, after: string): DiffStat | undefined {
  if (before === after) return undefined;
  const beforeLines = before.split('\n');
  const afterLines = after.split('\n');
  const ops = lineOps(beforeLines, afterLines);
  let added = 0;
  let removed = 0;
  for (const op of ops) {
    if (op.type === 'add') added += 1;
    else if (op.type === 'del') removed += 1;
  }
  if (added === 0 && removed === 0) return undefined;
  return { added, removed };
}


export function buildUnifiedDiff(before: string, after: string, label?: string | DiffOptions): string {
  const options = typeof label === 'string' ? { label } : label ?? {};
  const name = options.label ?? 'file';
  if (before === after) return '(no textual change)';
  const beforeLines = before.split('\n');
  const afterLines = after.split('\n');

  const ops = lineOps(beforeLines, afterLines);
  const changeIndexes: number[] = [];
  for (let index = 0; index < ops.length; index += 1) {
    if (ops[index].type !== 'same') changeIndexes.push(index);
  }

  // Cumulative line numbers: exactly what counting the ops before an index
  // yields, but computed once so a diff of any size stays linear.
  const beforeAt = new Int32Array(ops.length + 1);
  const afterAt = new Int32Array(ops.length + 1);
  for (let index = 0; index < ops.length; index += 1) {
    beforeAt[index + 1] = beforeAt[index] + (ops[index].type === 'add' ? 0 : 1);
    afterAt[index + 1] = afterAt[index] + (ops[index].type === 'del' ? 0 : 1);
  }

  const lines: string[] = [`--- a/${name}`, `+++ b/${name}`];

  const moveAnnotations = new Map<number, string>();
  {
    const delRuns: Array<{ start: number; texts: string[] }> = [];
    const addRuns: Array<{ start: number; texts: string[] }> = [];
    for (let i = 0; i < ops.length; ) {
      if (ops[i].type === 'del') {
        const start = i;
        const texts: string[] = [];
        while (i < ops.length && ops[i].type === 'del') { texts.push(ops[i].text); i += 1; }
        delRuns.push({ start, texts });
      } else if (ops[i].type === 'add') {
        const start = i;
        const texts: string[] = [];
        while (i < ops.length && ops[i].type === 'add') { texts.push(ops[i].text); i += 1; }
        addRuns.push({ start, texts });
      } else i += 1;
    }
    const runKey = (texts: string[]): string => `${texts.length}\u0000${texts.join('\n')}`;
    const addRunIndex = new Map<string, number[]>();
    for (let a = 0; a < addRuns.length; a += 1) {
      const key = runKey(addRuns[a].texts);
      const bucket = addRunIndex.get(key);
      if (bucket) bucket.push(a);
      else addRunIndex.set(key, [a]);
    }
    const usedAdds = new Set<number>();
    for (const delRun of delRuns) {
      if (delRun.texts.length < 3) continue;
      const bucket = addRunIndex.get(runKey(delRun.texts));
      if (!bucket) continue;
      for (const a of bucket) {
        if (usedAdds.has(a)) continue;
        usedAdds.add(a);
        const fromLine = beforeAt[delRun.start] + 1;
        moveAnnotations.set(
          addRuns[a].start,
          `      \u21c4 moved from before:${fromLine} — identical ${delRun.texts.length}-line block (not a rewrite)`,
        );
        break;
      }
    }
  }

  let clusterStart = 0;
  while (clusterStart < changeIndexes.length) {
    let clusterEnd = clusterStart;
    while (
      clusterEnd + 1 < changeIndexes.length &&
      changeIndexes[clusterEnd + 1] - changeIndexes[clusterEnd] <= CONTEXT_LINES * 2
    ) {
      clusterEnd += 1;
    }
    const from = Math.max(0, changeIndexes[clusterStart] - CONTEXT_LINES);
    const to = Math.min(ops.length - 1, changeIndexes[clusterEnd] + CONTEXT_LINES);
    const hunk = ops.slice(from, to + 1);
    const delCount = hunk.filter((op) => op.type !== 'add').length;
    const addCount = hunk.filter((op) => op.type !== 'del').length;
    lines.push(
      `@@ -${beforeAt[from] + 1},${delCount} +${afterAt[from] + 1},${addCount} @@`,
    );
    const useWordDiff = options.wordLevel !== false;
    for (let idx = 0; idx < hunk.length; idx += 1) {
      const op = hunk[idx];
      lines.push(`${op.type === 'same' ? ' ' : op.type === 'add' ? '+' : '-'}${op.text}`);
      const moveNote = moveAnnotations.get(from + idx);
      if (moveNote) lines.push(moveNote);
      if (useWordDiff && op.type === 'add' && idx > 0 && hunk[idx - 1].type === 'del') {
        const annotation = wordDiff(hunk[idx - 1].text, op.text);
        if (annotation) lines.push(annotation);
      }
    }
    clusterStart = clusterEnd + 1;
  }
  return lines.join('\n');
}
