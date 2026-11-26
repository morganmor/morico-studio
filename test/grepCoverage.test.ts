import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

const TEMP_HOME = mkdtempSync(path.join(tmpdir(), 'moriko-grep-home-'));
const WORKSPACE = mkdtempSync(path.join(tmpdir(), 'moriko-grep-workspace-'));
process.env.MORIKO_HOME = TEMP_HOME;

test.after(() => {
  rmSync(TEMP_HOME, { recursive: true, force: true });
  rmSync(WORKSPACE, { recursive: true, force: true });
});

test('grep keeps every matching file/match (no 20/40/100 or 10-file budget) and receipts every file', async () => {
  const { addWorkspace, setActiveWorkspace } = await import('../server/agents/workspace.js');
  const { grepTool } = await import('../server/agents/tools/grep.js');
  const { getReadEntry, isRangeCoveredByReadEntry } = await import('../server/agents/read-policy.js');
  const { WALK_FILE_LIMIT } = await import('../server/agents/tools/list.js');

  assert.ok(WALK_FILE_LIMIT >= 25_000, 'directory walk limit must be at least 25000 files');

  const ws = addWorkspace(WORKSPACE, 'grep-fixture');
  setActiveWorkspace(ws.id, 'session-grep');
  const ctx = { sessionId: 'session-grep' };

  // 18 files × 4 matches = 72 matches (well past the old 20/40 caps and 10 files).
  for (let fileIndex = 0; fileIndex < 18; fileIndex += 1) {
    const lines: string[] = [];
    for (let lineIndex = 0; lineIndex < 40; lineIndex += 1) {
      lines.push(lineIndex % 10 === 0 ? `needle_${fileIndex}_${lineIndex}` : `filler ${lineIndex}`);
    }
    writeFileSync(path.join(WORKSPACE, `file${String(fileIndex).padStart(2, '0')}.log`), lines.join('\n') + '\n');
  }

  const result = await grepTool({ pattern: 'needle_' }, ctx);
  assert.equal(result.ok, true, result.text);
  assert.doesNotMatch(result.text, /multi_folder budget|single_folder|\(\w+ budget\)/);
  assert.match(result.text, /72 match\(es\) in 18 file\(s\)/);

  for (let fileIndex = 0; fileIndex < 18; fileIndex += 1) {
    const name = `file${String(fileIndex).padStart(2, '0')}.log`;
    assert.ok(result.text.includes(name), `${name} must be in the result`);
    const entry = getReadEntry(ctx.sessionId, path.join(WORKSPACE, name));
    assert.ok(entry, `${name} must get a read receipt`);
    assert.ok(
      isRangeCoveredByReadEntry(entry, 1, 1) && isRangeCoveredByReadEntry(entry, 31, 31),
      `${name} receipt must cover its matched lines`,
    );
  }

  // Explicit maxMatches is honoured, and truncation reports what is left.
  const truncated = await grepTool({ pattern: 'needle_', maxMatches: 20 }, ctx);
  assert.equal(truncated.ok, true, truncated.text);
  assert.match(truncated.text, /stopped at maxMatches=20/);
  assert.doesNotMatch(truncated.text, /multi_folder budget/);
  assert.match(truncated.text, /more match\(es\)|file\(s\) not scanned/);
});

test('grep receipt mode (wholeLines) receipts every returned file, not only the first ten', async () => {
  const { addWorkspace, setActiveWorkspace } = await import('../server/agents/workspace.js');
  const { grepTool } = await import('../server/agents/tools/grep.js');
  const { getReadEntry } = await import('../server/agents/read-policy.js');

  const ws = addWorkspace(WORKSPACE, 'grep-fixture');
  setActiveWorkspace(ws.id, 'session-grep-windows');

  const result = await grepTool({ pattern: 'needle_', wholeLines: true }, { sessionId: 'session-grep-windows' });
  assert.equal(result.ok, true, result.text);
  const footers = result.text.split('\n').filter((line) => line.startsWith('[file'));
  assert.equal(footers.length, 18, 'one receipt footer per returned file');
  for (let fileIndex = 0; fileIndex < 18; fileIndex += 1) {
    const name = `file${String(fileIndex).padStart(2, '0')}.log`;
    assert.ok(getReadEntry('session-grep-windows', path.join(WORKSPACE, name)), `${name} must have a receipt`);
  }
});
