export type DiffRowKind = 'ctx' | 'del' | 'add' | 'note';

export interface DiffRow {
  kind: DiffRowKind;
  beforeNo?: number;
  afterNo?: number;
  text: string;
}

export interface DiffHunk {
  header: string;
  rows: DiffRow[];
}

export interface ParsedDiffFile {
  path: string;
  hunks: DiffHunk[];
  added: number;
  removed: number;
}

export interface DiffFileSummary {
  path: string;
  added: number;
  removed: number;
}

const FILE_RE = /^--- a\/(.+)$/;
const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const NOTE_RE = /^ {6}[⇄│]/;

/**
 * Lightweight single-pass file summary scanner for DiffPanel's file list.
 * Avoids allocating per-line DiffRow objects across large multi-thousand-line diffs.
 */
export function summarizeUnifiedDiffFiles(diff: string): DiffFileSummary[] {
  const files: DiffFileSummary[] = [];
  if (!diff || !diff.includes('--- a/')) return files;

  let current: DiffFileSummary | null = null;
  let inHunk = false;
  let start = 0;
  const len = diff.length;

  while (start <= len) {
    let end = diff.indexOf('\n', start);
    if (end === -1) end = len;
    const lineEnd = end > start && diff.charCodeAt(end - 1) === 13 ? end - 1 : end;
    const lineLen = lineEnd - start;

    if (lineLen >= 6 && diff.startsWith('--- a/', start)) {
      current = { path: diff.slice(start + 6, lineEnd), added: 0, removed: 0 };
      files.push(current);
      inHunk = false;
    } else if (current) {
      if (lineLen >= 4 && diff.startsWith('+++ ', start)) {
        // target path line
      } else if (lineLen >= 4 && diff.startsWith('@@ -', start)) {
        inHunk = true;
      } else if (inHunk && lineLen > 0) {
        const ch = diff.charCodeAt(start);
        if (ch === 43) current.added += 1; // '+'
        else if (ch === 45) current.removed += 1; // '-'
      }
    }

    if (end === len) break;
    start = end + 1;
  }

  return files;
}

export function parseUnifiedDiff(diff: string): ParsedDiffFile[] {
  const files: ParsedDiffFile[] = [];
  if (!diff || !diff.includes('--- a/')) return files;

  let current: ParsedDiffFile | null = null;
  let hunk: DiffHunk | null = null;
  let beforeNo = 0;
  let afterNo = 0;

  for (const raw of diff.replace(/\r\n/g, '\n').split('\n')) {
    const fileMatch = FILE_RE.exec(raw);
    if (fileMatch) {
      hunk = null;
      current = { path: fileMatch[1], hunks: [], added: 0, removed: 0 };
      files.push(current);
      continue;
    }
    if (!current) continue;
    if (raw.startsWith('+++ ')) continue;
    const hunkMatch = HUNK_RE.exec(raw);
    if (hunkMatch) {
      beforeNo = Number(hunkMatch[1]);
      afterNo = Number(hunkMatch[3]);
      hunk = { header: raw, rows: [] };
      current.hunks.push(hunk);
      continue;
    }
    if (!hunk) continue;
    if (NOTE_RE.test(raw)) {
      hunk.rows.push({ kind: 'note', text: raw.trim() });
      continue;
    }
    const marker = raw[0];
    const text = raw.slice(1);
    if (marker === '-') {
      hunk.rows.push({ kind: 'del', beforeNo, text });
      beforeNo += 1;
      current.removed += 1;
    } else if (marker === '+') {
      hunk.rows.push({ kind: 'add', afterNo, text });
      afterNo += 1;
      current.added += 1;
    } else if (marker === ' ') {
      hunk.rows.push({ kind: 'ctx', beforeNo, afterNo, text });
      beforeNo += 1;
      afterNo += 1;
    } else if (raw.trim()) {
      hunk.rows.push({ kind: 'note', text: raw.trim() });
    }
  }
  return files;
}

export interface SplitRow {
  kind: 'ctx' | 'chg' | 'del' | 'add' | 'note';
  before?: { no?: number; text: string };
  after?: { no?: number; text: string };
  text?: string;
}

export function toSplitRows(rows: DiffRow[]): SplitRow[] {
  const out: SplitRow[] = [];
  let dels: DiffRow[] = [];
  let adds: DiffRow[] = [];
  const flush = () => {
    const count = Math.max(dels.length, adds.length);
    for (let index = 0; index < count; index += 1) {
      const del = dels[index];
      const add = adds[index];
      out.push({
        kind: del && add ? 'chg' : del ? 'del' : 'add',
        before: del ? { no: del.beforeNo, text: del.text } : undefined,
        after: add ? { no: add.afterNo, text: add.text } : undefined,
      });
    }
    dels = [];
    adds = [];
  };
  for (const row of rows) {
    if (row.kind === 'del') {
      dels.push(row);
      continue;
    }
    if (row.kind === 'add') {
      adds.push(row);
      continue;
    }
    flush();
    if (row.kind === 'ctx') {
      out.push({
        kind: 'ctx',
        before: { no: row.beforeNo, text: row.text },
        after: { no: row.afterNo, text: row.text },
      });
    } else {
      out.push({ kind: 'note', text: row.text });
    }
  }
  flush();
  return out;
}
