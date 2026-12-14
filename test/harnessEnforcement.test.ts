import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

const TEMP_HOME = mkdtempSync(path.join(tmpdir(), 'moriko-harness-home-'));
process.env.MORIKO_HOME = TEMP_HOME;

test.after(() => {
  rmSync(TEMP_HOME, { recursive: true, force: true });
});

test('reasoning watchdog aborts on shortcut rationalization in a sliding window', async () => {
  const { createReasoningWatchdog, streamInterceptNotice } = await import('../server/agents/harness-stream-watchdog.js');

  const watchdog = createReasoningWatchdog();
  assert.equal(watchdog.push('Let me inspect the parser and map the call graph first.'), null);
  const violation = watchdog.push("The edge case is annoying, so for now let's stub the parser and continue.");
  assert.ok(violation, 'the stub rationalization must be intercepted');
  assert.equal(violation?.pattern, 'stub-for-now');
  assert.match(violation?.snippet ?? '', /stub/);

  const notice = streamInterceptNotice(violation!);
  assert.match(notice, /^\[HARNESS STREAM INTERCEPT - MID-THOUGHT ABORT\]:/);
  assert.match(notice, /Shortcut planning is strictly prohibited\. Execute the complete implementation immediately\./);

  const second = createReasoningWatchdog();
  assert.ok(second.push("I'll bypass the check and suppress the warning to finish faster."));
  assert.equal(second.push('Nothing suspicious here.'), null);
});

test('structural analyzer detects suppression, unfinished markers, stubs, degenerate math and atrophied complexity', async () => {
  const { analyzePreCommitPayload } = await import('../server/agents/harness-gate.js');
  const root = mkdtempSync(path.join(tmpdir(), 'moriko-harness-gate-'));

  const evaluate = (content: string, previous: string | null = null) =>
    analyzePreCommitPayload({
      root,
      relative: 'src/sample.ts',
      nextContent: content,
      previousContent: previous,
    });

  const suppression = evaluate('// eslint-disable-next-line\nconst value = 1;\n');
  assert.equal(suppression.ok, false);
  assert.ok(suppression.findings.some((finding) => finding.label.includes('eslint')));

  const todo = evaluate('export const value = 1;\n// TODO finish the real implementation\n');
  assert.equal(todo.ok, false);
  assert.ok(todo.findings.some((finding) => finding.code === 'unfinished'));

  const stub = evaluate('export function compute(x: number): number {\n  return 0;\n}\n');
  assert.equal(stub.ok, false);
  assert.ok(stub.findings.some((finding) => finding.code === 'stub-function'));

  const empty = evaluate('export function runNow(input: string): void {}\n');
  assert.equal(empty.ok, false);
  assert.ok(empty.findings.some((finding) => finding.code === 'stub-function'));

  const degenerate = evaluate('export function scale(x: number): number {\n  return x * 0.0;\n}\n');
  assert.equal(degenerate.ok, false);
  assert.ok(degenerate.findings.some((finding) => finding.code === 'degenerate-math'));

  const duplicate = evaluate(
    'export function dup(x: number): number {\n  return x + 1;\n}\n' +
      'export function dup(x: number): number {\n  return x * 2;\n}\n',
  );
  assert.equal(duplicate.ok, false);
  assert.ok(duplicate.duplicateSymbols.includes('dup'));

  const unresolved = evaluate("import { missing } from './does-not-exist.js';\nexport const value = missing;\n");
  assert.equal(unresolved.ok, false);
  assert.ok(unresolved.unresolvedImports.includes('./does-not-exist.js'));

  const before = [
    'export function calculate(a: number, b: number): number {',
    '  if (a > b) {',
    '    return a - b;',
    '  }',
    '  return a + b;',
    '}',
    'export function classify(value: number): string {',
    '  if (value > 100) return "huge";',
    '  if (value > 10) return "large";',
    '  if (value > 1) return "small";',
    '  return "tiny";',
    '}',
    'export function clamp(value: number, low: number, high: number): number {',
    '  if (value < low) return low;',
    '  if (value > high) return high;',
    '  return value;',
    '}',
    '',
  ].join('\n');
  const collapsed = evaluate('export const calculate = 1;\nexport const classify = 2;\n', before);
  assert.equal(collapsed.ok, false);
  assert.equal(collapsed.complexity?.suspicious, true);
  assert.ok((collapsed.complexity?.reasons.length ?? 0) > 0);

  rmSync(root, { recursive: true, force: true });
});

test('structural analyzer allows fractional decimals, strings, distinct-scope methods and Rust lifetimes', async () => {
  const { analyzePreCommitPayload } = await import('../server/agents/harness-gate.js');
  const { functionMetrics } = await import('../server/agents/ts-ast.js');
  const root = mkdtempSync(path.join(tmpdir(), 'moriko-harness-regressions-'));

  const fractional = analyzePreCommitPayload({
    root,
    relative: 'src/physics.ts',
    nextContent: [
      'export function integrate(width: number, dt: number): number {',
      '  const half = width * 0.5;',
      '  const step = dt * 0.016;',
      '  return half + step;',
      '}',
      'export const doc = "// TODO inside string literal and x * 0.0";',
      '',
    ].join('\n'),
    previousContent: null,
  });
  assert.equal(fractional.ok, true, JSON.stringify(fractional));

  const scopedClasses = analyzePreCommitPayload({
    root,
    relative: 'src/classes.ts',
    nextContent: [
      'export class Alpha { reset(v: number): number { const helper = (n: number) => n + 1; return helper(v); } }',
      'export class Beta { reset(v: number): number { const helper = (n: number) => n + 2; return helper(v); } }',
      '',
    ].join('\n'),
    previousContent: null,
  });
  assert.equal(scopedClasses.ok, true, JSON.stringify(scopedClasses));

  const rustLifetime = analyzePreCommitPayload({
    root,
    relative: 'src/parser.rs',
    nextContent: "pub fn token_len<'a>(input: &'a str) -> usize {\n    input.trim().len()\n}\n",
    previousContent: null,
  });
  assert.equal(rustLifetime.ok, true, JSON.stringify(rustLifetime));

  const nestedMetrics = functionMetrics(
    'export function outer(x: number): number {\n  const inner = (n: number) => (n > 0 ? n : -n);\n  return x > 0 ? inner(x) : 0;\n}\n',
    'nested.ts',
  );
  const outer = nestedMetrics.find((m) => m.name === 'outer');
  const inner = nestedMetrics.find((m) => m.name === 'inner');
  assert.equal(outer?.cyclomatic, 2, 'outer must not double-count named inner helper branches');
  assert.equal(inner?.cyclomatic, 2);

  rmSync(root, { recursive: true, force: true });
});

test('Strict supervision never blocks, locks or rolls back a mutation, and files can be revised repeatedly', async () => {
  const { callAgentTool } = await import('../server/agents/tools/index.js');
  const { addWorkspace, removeWorkspace, setActiveWorkspace } = await import('../server/agents/workspace.js');
  const state = await import('../server/agents/harness-state.js');

  const root = mkdtempSync(path.join(tmpdir(), 'moriko-harness-supervisor-'));
  mkdirSync(path.join(root, 'src', 'lib'), { recursive: true });
  writeFileSync(path.join(root, 'src', 'lib', 'index.ts'), 'export {};\n', 'utf8');
  const workspace = addWorkspace(root, 'harness-supervisor');
  const session = 'harness-supervisor-session';
  setActiveWorkspace(workspace.id, session);
  state.resetHarnessSession(session);
  const ctx = { sessionId: session, terminalMode: 'auto' as const };

  try {
    const created = await callAgentTool(
      'agent__write',
      {
        path: 'src/lib/math.ts',
        content: 'export function addNumbers(a: number, b: number): number {\n  return a + b;\n}\n',
      },
      ctx,
    );
    assert.equal(created.ok, true, created.text);
    assert.doesNotMatch(created.text, /verified_locked|POST-WRITE GATE|ROLLED BACK/);

    // The same file can be overwritten immediately: no read-only completion freeze.
    const rewritten = await callAgentTool(
      'agent__overwrite',
      {
        path: 'src/lib/math.ts',
        content: 'export function addNumbers(a: number, b: number): number {\n  return a - b;\n}\n',
      },
      ctx,
    );
    assert.equal(rewritten.ok, true, rewritten.text);

    // A stub-laden payload is saved, then reported as a non-blocking advisory.
    const shortcut = await callAgentTool(
      'agent__write',
      {
        path: 'src/lib/shortcut.ts',
        content: '// TODO finish this\nexport function stub(x: number): number {\n  return 0;\n}\n',
      },
      ctx,
    );
    assert.equal(shortcut.ok, true, shortcut.text);
    assert.match(shortcut.text, /HARNESS SUPERVISORY ADVISORY/);
    assert.doesNotMatch(shortcut.text, /POST-WRITE GATE|ROLLED BACK|verified_locked/);
    assert.equal(existsSync(path.join(root, 'src', 'lib', 'shortcut.ts')), true);

    // Shell writes are allowed and can target a file that was already written.
    const shell = await callAgentTool(
      'agent__shell_run',
      { command: 'echo hacked > src/lib/math.ts' },
      ctx,
    );
    assert.equal(shell.ok, true, shell.text);

    // Delete + move + arbitrary file switching are never queued or scoped.
    const removed = await callAgentTool('agent__delete', { path: 'src/lib/shortcut.ts' }, ctx);
    assert.equal(removed.ok, true, removed.text);
    assert.equal(existsSync(path.join(root, 'src', 'lib', 'shortcut.ts')), false);

    const moved = await callAgentTool(
      'agent__move',
      { from: 'src/lib/math.ts', to: 'src/lib/math-renamed.ts' },
      ctx,
    );
    assert.equal(moved.ok, true, moved.text);

    const snapshot = state.getHarnessQueueSnapshot(session);
    assert.equal(snapshot.policyMode, 'strict');
    assert.equal(snapshot.streamStrikes, 0);
  } finally {
    removeWorkspace(workspace.id);
    state.resetHarnessSession(session);
    rmSync(root, { recursive: true, force: true });
  }
});

test('harness queue and its tool are removed from the catalogue and dispatcher', async () => {
  const { callAgentTool, listAgentToolDefs } = await import('../server/agents/tools/index.js');

  const defs = listAgentToolDefs();
  assert.equal(defs.some((def) => def.wireName === 'agent__harness_queue'), false);
  const call = await callAgentTool('agent__harness_queue', { action: 'plan', paths: ['src/a.ts'] }, { sessionId: 'no-queue' });
  assert.equal(call.ok, false);
  assert.match(call.text, /Unknown agent tool/);
});

test('multi-file incremental build switches files freely without a queue or scoped lock', async () => {
  const { callAgentTool } = await import('../server/agents/tools/index.js');
  const { addWorkspace, removeWorkspace, setActiveWorkspace } = await import('../server/agents/workspace.js');
  const state = await import('../server/agents/harness-state.js');

  const root = mkdtempSync(path.join(tmpdir(), 'moriko-harness-multifile-'));
  const workspace = addWorkspace(root, 'harness-multifile');
  const session = 'harness-multifile-session';
  setActiveWorkspace(workspace.id, session);
  state.resetHarnessSession(session);
  const ctx = { sessionId: session };

  try {
    const content = await callAgentTool(
      'agent__write',
      {
        path: 'assets/js/content.js',
        content: 'export const SITE = { title: "Astra", items: [1, 2, 3] };\nexport function countItems(list) { return Array.isArray(list) && list.length > 0 ? list.length : 0; }\n',
      },
      ctx,
    );
    assert.equal(content.ok, true, content.text);

    // Switch to another file immediately, then back again: no active-lock wedge.
    const app = await callAgentTool(
      'agent__write',
      {
        path: 'assets/js/app.js',
        content: 'import { SITE, countItems } from "./content.js";\nexport function bootApp() { const n = countItems(SITE.items); return n > 0 ? `${SITE.title}:${n}` : "empty"; }\n',
      },
      ctx,
    );
    assert.equal(app.ok, true, app.text);

    const html = await callAgentTool(
      'agent__write',
      {
        path: 'index.html',
        content: '<!doctype html><html><body><script type="module" src="assets/js/app.js"></script></body></html>\n',
      },
      ctx,
    );
    assert.equal(html.ok, true, html.text);

    const backToContent = await callAgentTool(
      'agent__edit_file',
      {
        path: 'assets/js/content.js',
        oldString: 'export function countItems(list)',
        newString: 'export function countItems(list) /* revised */',
      },
      ctx,
    );
    assert.equal(backToContent.ok, true, backToContent.text);

    const snapshot = state.getHarnessQueueSnapshot(session);
    assert.equal(snapshot.policyMode, 'strict');
  } finally {
    removeWorkspace(workspace.id);
    state.resetHarnessSession(session);
    rmSync(root, { recursive: true, force: true });
  }
});

test('OpenFree is silent while Strict appends an advisory; switching back re-arms supervision', async () => {
  const { callAgentTool } = await import('../server/agents/tools/index.js');
  const { addWorkspace, removeWorkspace, setActiveWorkspace } = await import('../server/agents/workspace.js');
  const state = await import('../server/agents/harness-state.js');

  const session = 'harness-openfree-test';
  const root = mkdtempSync(path.join(tmpdir(), 'moriko-openfree-'));
  const workspace = addWorkspace(root, 'openfree-ws');
  setActiveWorkspace(workspace.id, session);
  state.resetHarnessSession(session);
  const ctx = { sessionId: session };
  const stub = 'export function compute(x: number): number {\n  return 0;\n}\n';

  try {
    assert.equal(state.getHarnessPolicyMode(session), 'strict');
    const switched = state.setHarnessPolicyMode(session, 'openfree');
    assert.equal(switched.policyMode, 'openfree');
    assert.equal(state.isHarnessOpenFree(session), true);
    assert.equal(state.isHarnessEnforcing(session), false);

    const openWrite = await callAgentTool('agent__write', { path: 'src/anywhere/free.ts', content: stub }, ctx);
    assert.equal(openWrite.ok, true, openWrite.text);
    assert.doesNotMatch(openWrite.text, /HARNESS SUPERVISORY ADVISORY|POST-WRITE GATE|ROLLED BACK/);
    assert.equal(existsSync(path.join(root, 'src', 'anywhere', 'free.ts')), true);

    const back = state.setHarnessPolicyMode(session, 'strict');
    assert.equal(back.policyMode, 'strict');
    assert.equal(state.isHarnessEnforcing(session), true);

    const strictWrite = await callAgentTool('agent__write', { path: 'src/anywhere/strict.ts', content: stub }, ctx);
    assert.equal(strictWrite.ok, true, strictWrite.text);
    assert.match(strictWrite.text, /HARNESS SUPERVISORY ADVISORY/);
  } finally {
    removeWorkspace(workspace.id);
    state.resetHarnessSession(session);
    rmSync(root, { recursive: true, force: true });
  }
});

test('.recon/ and _recon/ scratchpads are writable and never receive a supervisory advisory', async () => {
  const { callAgentTool } = await import('../server/agents/tools/index.js');
  const { addWorkspace, removeWorkspace, setActiveWorkspace } = await import('../server/agents/workspace.js');
  const state = await import('../server/agents/harness-state.js');

  const session = 'harness-recon-test';
  const root = mkdtempSync(path.join(tmpdir(), 'moriko-recon-'));
  mkdirSync(path.join(root, '.recon'), { recursive: true });
  mkdirSync(path.join(root, '_recon'), { recursive: true });
  const workspace = addWorkspace(root, 'recon-ws');
  setActiveWorkspace(workspace.id, session);
  state.resetHarnessSession(session);
  const ctx = { sessionId: session };

  try {
    for (const rel of ['.recon/probe.ts', '_recon/scan.ts']) {
      const result = await callAgentTool(
        'agent__write',
        { path: rel, content: '// TODO observation only\nexport function probe(): number {\n  return 0;\n}\n' },
        ctx,
      );
      assert.equal(result.ok, true, result.text);
      assert.doesNotMatch(result.text, /HARNESS SUPERVISORY ADVISORY/);
      assert.equal(existsSync(path.join(root, rel)), true);
    }
  } finally {
    removeWorkspace(workspace.id);
    state.resetHarnessSession(session);
    rmSync(root, { recursive: true, force: true });
  }
});

test('mid-stream interception records a strike and drains exact reprimands without escalation ladders', async () => {
  const state = await import('../server/agents/harness-state.js');
  const session = 'harness-stream-test';
  state.resetHarnessSession(session);

  const violation = {
    pattern: 'bypass-check',
    snippet: 'bypass the check and move on',
    at: Date.now(),
  };
  const first = state.recordStreamInterception(session, violation);
  assert.equal(first.strikeCount, 1);
  assert.match(first.notice, /^\[HARNESS STREAM INTERCEPT - MID-THOUGHT ABORT\]:/);
  const second = state.recordStreamInterception(session, violation);
  assert.equal(second.strikeCount, 2);

  const reprimands = state.takeStreamReprimands(session);
  assert.equal(reprimands.length, 2);
  assert.match(reprimands[0].notice, /Execute the complete implementation immediately\./);
  assert.equal(state.takeStreamReprimands(session).length, 0);

  state.resetHarnessSession(session);
});

test('reasoning watchdog detects sub-word streamed chunks while honoring clause-level negations', async () => {
  const { createReasoningWatchdog } = await import('../server/agents/harness-stream-watchdog.js');

  const streamed = createReasoningWatchdog();
  assert.equal(streamed.push("Let's by"), null);
  const subwordHit = streamed.push('pass the check quickly.');
  assert.ok(subwordHit, 'sub-word streaming deltas must concatenate without synthetic spaces');
  assert.equal(subwordHit?.pattern, 'bypass-check');

  const honest = createReasoningWatchdog();
  assert.equal(honest.push('I must not use a placeholder implementation here.'), null);
  assert.equal(honest.push('Never bypass the check or suppress the warning.'), null);
  assert.equal(honest.push('The existing file currently has a dummy implementation so I will replace it.'), null);

  const pivoted = createReasoningWatchdog();
  assert.equal(pivoted.push('I should never bypass the check,'), null);
  const realHit = pivoted.push(" actually let's bypass the check.");
  assert.ok(realHit, 'a negated earlier clause must not exempt a later shortcut clause');
  assert.equal(realHit?.pattern, 'bypass-check');
});

test('stream watchdog reprimands never echo the matched snippet and ignore quoted diagnostics', async () => {
  const { createReasoningWatchdog, streamInterceptNotice } = await import('../server/agents/harness-stream-watchdog.js');
  const state = await import('../server/agents/harness-state.js');

  const session = 'harness-reprimand-cycle-test';
  state.resetHarnessSession(session);
  try {
    const violation = { pattern: 'bypass-check', snippet: 'bypass the check and move on', at: Date.now() };
    const notice = streamInterceptNotice(violation);
    assert.doesNotMatch(notice, /bypass the check and move on/, 'notice must not echo the raw offending snippet');

    const recorded = state.recordStreamInterception(session, violation);
    assert.match(recorded.notice, /Execute the complete implementation immediately\./);
    const reprimands = state.takeStreamReprimands(session);
    assert.equal(reprimands.length, 1);
    assert.equal(reprimands[0].snippet, '', 'stored reprimand must not retain the raw snippet');
    assert.doesNotMatch(reprimands[0].notice, /bypass the check and move on/);

    const quoted = createReasoningWatchdog();
    assert.equal(
      quoted.push('The harness said: "[HARNESS STREAM INTERCEPT - MID-THOUGHT ABORT]" and I will not bypass the gate.'),
      null,
    );
    assert.equal(
      quoted.push('Previous notice: your reasoning stream was terminated mid-flight. I proceed with the real implementation.'),
      null,
    );
  } finally {
    state.resetHarnessSession(session);
  }
});
