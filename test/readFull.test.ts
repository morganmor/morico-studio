import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

const TEMP_HOME = mkdtempSync(path.join(tmpdir(), 'moriko-readfull-home-'));
const WORKSPACE = mkdtempSync(path.join(tmpdir(), 'moriko-readfull-workspace-'));
process.env.MORIKO_HOME = TEMP_HOME;

test.after(() => {
  rmSync(TEMP_HOME, { recursive: true, force: true });
  rmSync(WORKSPACE, { recursive: true, force: true });
});

test('read_full returns the whole file with no truncation and grants a full-file receipt', async () => {
  const { addWorkspace, setActiveWorkspace } = await import('../server/agents/workspace.js');
  const { readFullTool } = await import('../server/agents/tools/read.js');
  const { editDefaultTool } = await import('../server/agents/tools/edit-default.js');
  const { getReadEntry } = await import('../server/agents/read-policy.js');

  const ws = addWorkspace(WORKSPACE, 'readfull-fixture');
  setActiveWorkspace(ws.id, 'session-readfull');
  const ctx = { sessionId: 'session-readfull' };

  // 1200 lines of ~80 chars ≈ 96 KB — past the 48 KB read budget AND the 1000-line window cap.
  const lines = Array.from({ length: 1200 }, (_, index) => `line ${index + 1} ${'payload '.repeat(9)}`);
  const file = path.join(WORKSPACE, 'huge.txt');
  writeFileSync(file, lines.join('\n') + '\n');

  const result = await readFullTool({ path: 'huge.txt' }, ctx);
  assert.equal(result.ok, true, result.text);
  for (const line of [lines[0], lines[599], lines[1199]]) {
    assert.ok(result.text.includes(line), 'read_full must contain every line verbatim, with nothing elided');
  }
  assert.match(result.text, /ENTIRE FILE/);
  assert.match(result.text, /sha256:[a-f0-9]{64}/);

  const entry = getReadEntry(ctx.sessionId, file);
  assert.ok(entry, 'read_full must record a read receipt');
  assert.equal(entry.fromLine, 1);
  assert.equal(entry.toLine, 1200);

  const edited = await editDefaultTool(
    { path: 'huge.txt', oldString: lines[1199], newString: `${lines[1199]} EDITED` },
    ctx,
  );
  assert.equal(edited.ok, true, `an edit anywhere in the file must be allowed: ${edited.text}`);
});
