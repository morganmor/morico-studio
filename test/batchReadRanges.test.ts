import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

const TEMP_HOME = mkdtempSync(path.join(tmpdir(), 'moriko-batch-home-'));
const WORKSPACE = mkdtempSync(path.join(tmpdir(), 'moriko-batch-workspace-'));
process.env.MORIKO_HOME = TEMP_HOME;

test.after(() => {
  rmSync(TEMP_HOME, { recursive: true, force: true });
  rmSync(WORKSPACE, { recursive: true, force: true });
});

test('batch_read honours ranges and offset_line, and its receipt allows an edit in that range', async () => {
  const { addWorkspace, setActiveWorkspace } = await import('../server/agents/workspace.js');
  const { batchReadTool } = await import('../server/agents/tools/batch-read.js');
  const { editDefaultTool } = await import('../server/agents/tools/edit-default.js');
  const { getReadEntry, isRangeCoveredByReadEntry } = await import('../server/agents/read-policy.js');

  const ws = addWorkspace(WORKSPACE, 'batch-fixture');
  setActiveWorkspace(ws.id, 'session-batch');
  const ctx = { sessionId: 'session-batch' };

  const lines = Array.from({ length: 120 }, (_, index) => `line ${index + 1} payload`);
  const file = path.join(WORKSPACE, 'sample.txt');
  writeFileSync(file, lines.join('\n') + '\n');

  const ranged = await batchReadTool(
    { files: [{ path: 'sample.txt', ranges: [[81, 105]], max_lines: 30 }] },
    ctx,
  );
  assert.equal(ranged.ok, true, ranged.text);
  assert.match(ranged.text, /── lines 81–105/);
  assert.match(ranged.text, /\b81\| line 81 payload/);
  assert.match(ranged.text, /\b105\| line 105 payload/);
  assert.doesNotMatch(ranged.text, /line 1 payload/);
  assert.doesNotMatch(ranged.text, /lines 1–30/);
  assert.match(ranged.text, /read#\d+ receipt retained per range/);

  const entry = getReadEntry(ctx.sessionId, file);
  assert.ok(entry);
  assert.ok(isRangeCoveredByReadEntry(entry, 81, 105), 'receipt must cover 81–105');
  assert.ok(!isRangeCoveredByReadEntry(entry, 1, 1), 'receipt must not claim unread lines');

  const offset = await batchReadTool({ files: [{ path: 'sample.txt', offset_line: 50, max_lines: 5 }] }, ctx);
  assert.equal(offset.ok, true, offset.text);
  assert.match(offset.text, /lines 50–54 of 120/);
  assert.match(offset.text, /\b50\| line 50 payload/);
  assert.doesNotMatch(offset.text, /lines 1–5/);

  const edit = await editDefaultTool(
    { path: 'sample.txt', oldString: 'line 90 payload', newString: 'line 90 patched' },
    ctx,
  );
  assert.equal(edit.ok, true, `edit inside the batch_read receipt must be allowed: ${edit.text}`);

  const after = readFileSync(file, 'utf8').split('\n');
  assert.equal(after[89], 'line 90 patched');
});
