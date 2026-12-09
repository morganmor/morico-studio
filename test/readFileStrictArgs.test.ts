import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

const TEMP_HOME = mkdtempSync(path.join(tmpdir(), 'moriko-readfix-home-'));
const WORKSPACE = mkdtempSync(path.join(tmpdir(), 'moriko-readfix-ws-'));
process.env.MORIKO_HOME = TEMP_HOME;

test.after(() => {
  rmSync(TEMP_HOME, { recursive: true, force: true });
  rmSync(WORKSPACE, { recursive: true, force: true });
});

test('read_file ignores strict-schema placeholder zeros/empty/None sentinels instead of collapsing to 1 line', async () => {
  const { addWorkspace, setActiveWorkspace } = await import('../server/agents/workspace.js');
  const { readFileTool } = await import('../server/agents/tools/read.js');
  const { batchReadTool } = await import('../server/agents/tools/batch-read.js');

  const ws = addWorkspace(WORKSPACE, 'read-fix');
  setActiveWorkspace(ws.id, 'session-read-fix');
  const ctx = { sessionId: 'session-read-fix' };

  const content = Array.from({ length: 500 }, (_, i) => `line_${i + 1}: payload text`).join('\n') + '\n';
  writeFileSync(path.join(WORKSPACE, 'doc.md'), content, 'utf8');

  // Reproduces exact Call #1 from strict-schema model: line=0, offsetLine=0, maxLines=0, ranges=[]
  const call1 = await readFileTool(
    {
      path: 'doc.md',
      mode: 'window',
      line: 0,
      offsetLine: 0,
      maxLines: 0,
      ranges: [],
      refresh: true,
      showWhitespace: false,
      lastHash: null,
      continueFrom: null,
    },
    ctx,
  );
  assert.equal(call1.ok, true, call1.text);
  assert.match(call1.text, /lines 1–400 of 500/);
  assert.match(call1.text, /\b400\| line_400: payload text/);

  // Reproduces exact Call #2: line=0, offsetLine=0, maxLines=0, ranges=[[1, 300]], lastHash="None", continueFrom="None"
  const call2 = await readFileTool(
    {
      path: 'doc.md',
      mode: 'window',
      line: 0,
      offsetLine: 0,
      maxLines: 0,
      ranges: [[1, 300]],
      refresh: true,
      showWhitespace: false,
      lastHash: 'None',
      continueFrom: 'None',
    },
    ctx,
  );
  assert.equal(call2.ok, true, call2.text);
  assert.match(call2.text, /ranges 1–300 of 500/);
  assert.match(call2.text, /\b300\| line_300: payload text/);
  assert.doesNotMatch(call2.text, /line_301:/);

  // Explicit single-line read still works cleanly
  const explicitSingle = await readFileTool({ path: 'doc.md', line: 42 }, ctx);
  assert.equal(explicitSingle.ok, true, explicitSingle.text);
  assert.match(explicitSingle.text, /\b42\| line_42: payload text/);
  assert.match(explicitSingle.text, /line 42 of 500/);

  // Explicit negative values fail loudly rather than falling back silently
  const negLine = await readFileTool({ path: 'doc.md', line: -3 }, ctx);
  assert.equal(negLine.ok, false);
  assert.match(negLine.text, /must be >= 1/);

  // Non-empty ranges on batch_read & empty ranges[] alongside maxLines both work cleanly
  const batchCall = await batchReadTool({ files: [{ path: 'doc.md', ranges: [], maxLines: 10 }] }, ctx);
  assert.equal(batchCall.ok, true, batchCall.text);
  assert.match(batchCall.text, /lines 1–10 of 500/);
});
