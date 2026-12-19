import { readFileSync, statSync } from 'node:fs';
import type { HarnessToolResult, AgentToolContext } from './shared.js';
import { num, resolveWithPermission } from './shared.js';
import { getActiveWorkspace } from '../workspace.js';
import { recordRead, recordReadRanges, withBatchedReadPersistenceAsync } from '../read-policy.js';
import { sha256 } from '../edit-diagnostics.js';

interface BatchRange {
  from: number;
  to: number;
}

interface BatchEntry {
  path: string;
  maxLines?: number;
  offsetLine?: number;
  ranges?: BatchRange[];
}

const MAX_BATCH_RANGES = 6;
const MAX_RANGE_SPAN = 2000;

function parseRanges(raw: unknown): { ranges?: BatchRange[]; problem?: string } {
  if (raw === undefined || raw === null) return {};
  if (!Array.isArray(raw)) {
    return { problem: 'ranges must be an array of [from, to] pairs, e.g. [[81, 105]].' };
  }
  if (raw.length === 0) return {};
  if (raw.length > MAX_BATCH_RANGES) {
    return { problem: `ranges accepts at most ${MAX_BATCH_RANGES} ranges per file — split the call.` };
  }
  const ranges: BatchRange[] = [];
  let span = 0;
  for (let index = 0; index < raw.length; index += 1) {
    const pair = raw[index] as unknown;
    if (!Array.isArray(pair) || pair.length !== 2) {
      return { problem: `ranges[${index}] must be a [from, to] pair (1-based, inclusive).` };
    }
    const from = typeof pair[0] === 'number' && Number.isFinite(pair[0]) ? Math.trunc(pair[0]) : NaN;
    const to = typeof pair[1] === 'number' && Number.isFinite(pair[1]) ? Math.trunc(pair[1]) : NaN;
    if (!Number.isFinite(from) || !Number.isFinite(to) || from < 1 || to < from) {
      return { problem: `ranges[${index}] = ${JSON.stringify(pair)} is invalid — needs 1 ≤ from ≤ to.` };
    }
    span += to - from + 1;
    ranges.push({ from, to });
  }
  if (span > MAX_RANGE_SPAN) {
    return { problem: `ranges total ${span} lines exceeds the ${MAX_RANGE_SPAN}-line cap — split across calls.` };
  }
  return { ranges };
}

function parseEntries(args: Record<string, unknown>): { entries: BatchEntry[]; problem?: string } {
  const raw = Array.isArray(args.files) ? args.files : Array.isArray(args.paths) ? args.paths : null;
  if (!raw) {
    return { entries: [], problem: 'batch_read needs a "files" array: [{ path, maxLines }, …].' };
  }
  if (raw.length === 0) return { entries: [], problem: 'batch_read "files" array is empty.' };

  const entries: BatchEntry[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (typeof item === 'string') {
      return {
        entries: [],
        problem: `Entry ${i + 1} ("${item}") has no maxLines — every file needs its own limit, e.g. { "path": "${item}", "maxLines": 400 }.`,
      };
    }
    if (!item || typeof item !== 'object') {
      return { entries: [], problem: `Entry ${i + 1} is not an object — use { path, maxLines }.` };
    }
    const record = item as Record<string, unknown>;
    const filePath = typeof record.path === 'string' ? record.path.trim() : '';
    if (!filePath) return { entries: [], problem: `Entry ${i + 1} is missing "path".` };

    const maxLines = num(record, 'maxLines') ?? num(record, 'max_lines');
    const offsetLine =
      num(record, 'offsetLine') ?? num(record, 'offset_line') ?? num(record, 'start_line') ?? num(record, 'startLine');
    const rangeResult = parseRanges(record.ranges);
    if (rangeResult.problem) {
      return { entries: [], problem: `Entry ${i + 1} ("${filePath}"): ${rangeResult.problem}` };
    }
    const ranges = rangeResult.ranges;
    if ((!ranges || ranges.length === 0) && (maxLines === undefined || maxLines <= 0)) {
      return {
        entries: [],
        problem: `Entry ${i + 1} ("${filePath}") needs either "ranges" or "maxLines" — the caller must state what to read.`,
      };
    }
    const entry: BatchEntry = { path: filePath };
    if (ranges && ranges.length > 0) entry.ranges = ranges;
    if (maxLines !== undefined && maxLines > 0) entry.maxLines = Math.floor(maxLines);
    if (offsetLine !== undefined && Number.isFinite(offsetLine)) entry.offsetLine = Math.max(Math.floor(offsetLine), 1);
    entries.push(entry);
  }
  return { entries };
}

export async function batchReadTool(args: Record<string, unknown>, ctx: AgentToolContext): Promise<HarnessToolResult> {
  const { entries, problem } = parseEntries(args);
  if (problem) return { ok: false, isError: true, text: problem };

  const ws = getActiveWorkspace(ctx.sessionId);
  if (!ws) {
    return { ok: false, isError: true, text: 'No active workspace — set one in the workspace picker first.' };
  }

  const sections: string[] = [];

  await withBatchedReadPersistenceAsync(ctx.sessionId, async () => {
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      const { path: inputPath } = entry;
      const { absolute, relative } = await resolveWithPermission('read_file', inputPath, ctx);

      let stats;
      try {
        stats = statSync(absolute);
      } catch {
        sections.push(`\n=== [${i + 1}/${entries.length}] ${inputPath} — NOT FOUND ===\n`);
        continue;
      }
      if (stats.isDirectory()) {
        sections.push(`\n=== [${i + 1}/${entries.length}] ${relative} — DIRECTORY (use list) ===\n`);
        continue;
      }

      let content: string;
      try {
        content = readFileSync(absolute, 'utf8');
      } catch {
        sections.push(`\n=== [${i + 1}/${entries.length}] ${relative} — read failed ===\n`);
        continue;
      }
      if (content.includes('\0')) {
        sections.push(`\n=== [${i + 1}/${entries.length}] ${relative} — binary ===\n`);
        continue;
      }

      const lines = content.split('\n');
      const view = lines.length > 1 && lines[lines.length - 1] === '' ? lines.slice(0, -1) : lines;
      const eol = content.includes('\r\n') ? 'CRLF' : 'LF';
      const contentHash = sha256(content);

      if (entry.ranges && entry.ranges.length > 0) {
        // Same multi-range extraction as agent__read_file, receipted per range.
        const slices: string[] = [
          `\n=== [${i + 1}/${entries.length}] ${relative} — multi-range read of ${view.length}-line file | ${eol} | utf-8 | sha256:${contentHash.slice(0, 12)} ===`,
        ];
        const recorded: BatchRange[] = [];
        for (const range of entry.ranges) {
          const to = Math.min(range.to, view.length);
          if (to < range.from) {
            slices.push(`── lines ${range.from}–${range.to}: past EOF (file has ${view.length} line(s))`);
            continue;
          }
          slices.push(`── lines ${range.from}–${to}`);
          for (let n = range.from; n <= to; n += 1) {
            slices.push(`${String(n).padStart(5)}| ${view[n - 1]}`);
          }
          recorded.push({ from: range.from, to });
        }
        let rev = 1;
        if (recorded.length > 0) {
          const receipt = recordReadRanges(ctx.sessionId, absolute, content, stats.mtimeMs, recorded);
          rev = receipt?.rev ?? 1;
        }
        const label = recorded.length > 0 ? recorded.map((range) => `${range.from}–${range.to}`).join(', ') : 'none rendered';
        slices.push(
          `[${relative} | ranges ${label} of ${view.length} | ${eol} | utf-8 | sha256:${contentHash.slice(0, 12)} | read#${rev} receipt retained per range]`,
        );
        sections.push(slices.join('\n'));
        continue;
      }

      const startLine = Math.min(Math.max(Math.trunc(entry.offsetLine ?? 1), 1), Math.max(view.length, 1));
      const maxLines = Math.max(entry.maxLines ?? 400, 1);
      const sliceEnd = Math.min(startLine - 1 + maxLines, view.length);
      const slice: string[] = [];
      for (let n = startLine; n <= sliceEnd; n += 1) {
        slice.push(`${String(n).padStart(5)}| ${view[n - 1]}`);
      }

      const readEntry = recordRead(ctx.sessionId, absolute, content, stats.mtimeMs, startLine, Math.max(sliceEnd, startLine));

      const header =
        `\n=== [${i + 1}/${entries.length}] ${relative} — lines ${startLine}–${sliceEnd} of ${view.length} | ${eol} | utf-8 | sha256:${contentHash.slice(0, 12)} | read#${readEntry?.rev ?? 1} ===`;
      const body = slice.join('\n');
      const footer =
        view.length > sliceEnd
          ? `[next: "r:${sliceEnd + 1}:${maxLines}" — ${view.length - sliceEnd} more line(s); pass offsetLine/continueFrom to read on]`
          : `[EOF]`;

      sections.push(`${header}\n${body}\n${footer}`);
    }
  });

  return {
    ok: true,
    isError: false,
    text: `# batch read — ${entries.length} file(s)\n${sections.join('\n')}`,
  };
}
