import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

const SANDBOX_HOME = mkdtempSync(path.join(tmpdir(), 'moriko-browser-record-'));
process.env.MORIKO_HOME = SANDBOX_HOME;

const SESSION = 'browser-record-tools-test';

const LONG_PARAGRAPH = 'Alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon phi chi psi omega. '.repeat(8).trim();
const MINIFIED_JS = '(function(){' + Array.from({ length: 40 }, (_, i) => `var marker_${i}=scrollAnchorToken(${i});`).join('') + '})();';

function buildRecordFixtureHtml(): string {
  const extraButtons = Array.from({ length: 65 }, (_, i) => `<button class="chip" data-chip="${i + 1}">Chip ${i + 1}</button>`).join('');
  return `<!doctype html>
<html style="scroll-behavior: smooth;">
<head>
  <meta charset="utf-8">
  <title>Record Fixture</title>
  <style>
    body { margin: 0; background: #05070e; color: #f8fafc; font-family: sans-serif; height: 3200px; }
    #fixed-nav { position: fixed; top: 0; left: 0; right: 0; height: 48px; background: #111827; z-index: 50; display: flex; align-items: center; gap: 12px; padding: 0 16px; }
    #hover-menu { display: none; position: fixed; top: 48px; left: 16px; background: #1e293b; padding: 12px; border-radius: 8px; }
    #hover-menu.open { display: block; }
    #modal { display: none; position: fixed; inset: 80px; background: #0f172a; padding: 24px; border: 1px solid #38bdf8; }
    #modal.open { display: block; }
    main { padding-top: 72px; max-width: 720px; margin: 0 auto; }
    #parallax-title { transform: translateY(var(--title-parallax-y, 100px)); opacity: 0.4; }
    canvas { display: block; margin: 16px 0; border: 1px solid #334155; }
  </style>
</head>
<body>
  <header id="fixed-nav">
    <button id="nav-menu-btn" aria-haspopup="menu" aria-expanded="false">Menu</button>
    <button id="open-modal-btn">Open Dialog</button>
    <a id="ext-link" href="/escaped-page">External Nav</a>
    <button id="popup-btn">Try Popup</button>
  </header>
  <div id="hover-menu" role="menu"><a href="/item-a">SubItem A</a></div>
  <div id="modal" role="dialog" aria-modal="true"><p>Modal Content Visible</p></div>

  <main>
    <article>
      <h1 id="parallax-title">Parallax Heading</h1>
      <p id="long-p">${LONG_PARAGRAPH}</p>
    </article>
    <canvas id="gl-canvas" width="200" height="120"></canvas>

    <section id="tabs-section">
      <div role="tablist">
        <button id="tab-a" role="tab" aria-selected="true" aria-controls="panel-a">Tab A</button>
        <button id="tab-b" role="tab" aria-selected="false" aria-controls="panel-b">Tab B</button>
      </div>
      <div id="panel-a" role="tabpanel"><svg viewBox="0 0 100 40"><text>Series-A</text></svg><p>Panel A Text</p></div>
      <div id="panel-b" role="tabpanel" hidden><svg viewBox="0 0 100 40"><text>Series-B</text><circle cx="50" cy="20" r="10"/></svg><p>Panel B Text</p></div>
    </section>

    <form id="login-form">
      <label for="email-in">Email</label>
      <input id="email-in" name="email" type="email" value="partner@rhine.lab" />
    </form>

    <div id="lazy-slot"></div>
    <div id="many-chips">${extraButtons}</div>
  </main>
  <script src="/minified.js"></script>
  <script>
    // Idle WebGL canvas (preserveDrawingBuffer defaults to false)
    const glc = document.getElementById('gl-canvas');
    const gl = glc.getContext('webgl2') || glc.getContext('webgl');
    if (gl) {
      const vs = gl.createShader(gl.VERTEX_SHADER);
      gl.shaderSource(vs, 'attribute vec2 p; void main(){ gl_Position = vec4(p, 0.0, 1.0); }');
      gl.compileShader(vs);
      const fs = gl.createShader(gl.FRAGMENT_SHADER);
      gl.shaderSource(fs, 'precision mediump float; void main(){ gl_FragColor = vec4(1.0, 0.9, 0.5, 1.0); }');
      gl.compileShader(fs);
      const prog = gl.createProgram();
      gl.attachShader(prog, vs); gl.attachShader(prog, fs); gl.linkProgram(prog); gl.useProgram(prog);
      const buf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-0.7,-0.7, 0.7,-0.7, 0.0,0.7]), gl.STATIC_DRAW);
      const loc = gl.getAttribLocation(prog, 'p');
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
      gl.clearColor(0, 0, 0, 1); gl.clear(gl.COLOR_BUFFER_BIT);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }

    let lazyInjected = false;
    window.addEventListener('scroll', () => {
      const ratio = Math.min(1, window.scrollY / 1600);
      document.documentElement.style.setProperty('--page-scroll-ratio', ratio.toFixed(3));
      const title = document.getElementById('parallax-title');
      title.style.setProperty('--title-parallax-y', Math.round((1 - ratio) * 100) + 'px');
      title.style.opacity = (0.4 + ratio * 0.6).toFixed(2);
      if (window.scrollY > 800 && !lazyInjected) {
        lazyInjected = true;
        const el = document.createElement('div');
        el.id = 'lazy-revealed';
        el.textContent = 'Lazy section loaded on scroll';
        document.getElementById('lazy-slot').appendChild(el);
      }
    });

    const menuBtn = document.getElementById('nav-menu-btn');
    const hoverMenu = document.getElementById('hover-menu');
    menuBtn.addEventListener('mouseenter', () => { hoverMenu.classList.add('open'); menuBtn.setAttribute('aria-expanded', 'true'); });
    menuBtn.addEventListener('click', () => {
      const open = hoverMenu.classList.toggle('open');
      menuBtn.setAttribute('aria-expanded', String(open));
    });

    const modalBtn = document.getElementById('open-modal-btn');
    const modal = document.getElementById('modal');
    modalBtn.addEventListener('click', () => { modal.classList.add('open'); });
    window.addEventListener('keydown', (e) => { if (e.key === 'Escape') { modal.classList.remove('open'); hoverMenu.classList.remove('open'); menuBtn.setAttribute('aria-expanded', 'false'); } });

    document.getElementById('popup-btn').addEventListener('click', () => { window.open('/popup-target', '_blank'); });

    const tabA = document.getElementById('tab-a');
    const tabB = document.getElementById('tab-b');
    const panelA = document.getElementById('panel-a');
    const panelB = document.getElementById('panel-b');
    const selectTab = (which) => {
      const isA = which === 'a';
      tabA.setAttribute('aria-selected', String(isA));
      tabB.setAttribute('aria-selected', String(!isA));
      panelA.hidden = !isA;
      panelB.hidden = isA;
    };
    tabA.addEventListener('click', () => selectTab('a'));
    tabB.addEventListener('click', () => selectTab('b'));
  </script>
</body>
</html>`;
}

let server: Server;
let baseUrl = '';

test.before(async () => {
  server = createServer((req, res) => {
    if (req.url === '/minified.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end(MINIFIED_JS);
      return;
    }
    if (req.url === '/tab-error') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><body><script>console.error("TAB_ONE_ONLY_ERROR");</script></body></html>');
      return;
    }
    if (req.url === '/tab-clean') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><body><h1>Clean Tab Two</h1></body></html>');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(buildRecordFixtureHtml());
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  baseUrl = `http://127.0.0.1:${port}`;
  const { browserManager } = await import('../server/agents/browser/manager.js');
  await browserManager.setWebAccess(true, SESSION);
});

test.after(async () => {
  const { browserManager } = await import('../server/agents/browser/manager.js');
  const { closeSharedBrowser } = await import('../server/agents/browser/engine.js');
  await browserManager.closeSession(SESSION).catch(() => undefined);
  await closeSharedBrowser().catch(() => undefined);
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(SANDBOX_HOME, { recursive: true, force: true });
});

test('Plan 2 bug fixes, Plan 1 Record One & Record Two, and Plan 3 agent-defined limits', { timeout: 120_000 }, async () => {
  const { addWorkspace, removeWorkspace, setActiveWorkspace } = await import('../server/agents/workspace.js');
  const { browserOpenTool, browserFormTool, browserReadArticleTool, browserDebugTool, browserSaveImagesTool, browserReloadTool } = await import('../server/agents/tools/browser.js');
  const { browserSnapshotTool } = await import('../server/agents/tools/browser-snapshot.js');
  const { browserSearchScriptsTool, browserNetworkLogTool } = await import('../server/agents/tools/browser-cdp.js');
  const { browserScrollSequenceTool } = await import('../server/agents/tools/browser-visual.js');
  const { browserRecordActivityTool, browserRecordInteractionsTool } = await import('../server/agents/tools/browser-record.js');

  const wsDir = mkdtempSync(path.join(tmpdir(), 'moriko-record-ws-'));
  const ws = addWorkspace(wsDir, 'record-test-ws');
  setActiveWorkspace(ws.id, SESSION);
  const ctx = { sessionId: SESSION, webAccess: true };

  try {
    // BUG-03: Tab-isolated diagnostics (tab-1 errors must not leak into tab-2 debug)
    await browserOpenTool({ url: `${baseUrl}/tab-error` }, ctx);
    await browserOpenTool({ url: `${baseUrl}/tab-clean`, newTab: true }, ctx);
    const dbgTab2 = await browserDebugTool({}, ctx);
    assert.equal(dbgTab2.ok, true, dbgTab2.text);
    assert.doesNotMatch(dbgTab2.text, /TAB_ONE_ONLY_ERROR/);

    // Open main fixture tab
    const openMain = await browserOpenTool({ url: `${baseUrl}/fixture`, newTab: true }, ctx);
    assert.equal(openMain.ok, true, openMain.text);

    // BUG-04: browser_form with explicit selector does not throw SyntaxError
    const formRes = await browserFormTool({ selector: '#login-form' }, ctx);
    assert.equal(formRes.ok, true, formRes.text);
    assert.match(formRes.text, /partner@rhine\.lab/);

    // BUG-05 + Plan 3: browser_snapshot finds position:fixed button AND honors maxElements > 60
    const snapRes = await browserSnapshotTool({ maxElements: 72 }, ctx);
    assert.equal(snapRes.ok, true, snapRes.text);
    assert.match(snapRes.text, /#nav-menu-btn|"Menu"/);
    assert.match(snapRes.text, /#65 /);

    // BUG-10 + Plan 3: browser_search_scripts finds >30 matches on single minified line
    const searchRes = await browserSearchScriptsTool({ query: 'scrollAnchorToken', urlFilter: 'minified.js', maxMatches: 35, contextChars: 24 }, ctx);
    assert.equal(searchRes.ok, true, searchRes.text);
    assert.match(searchRes.text, /Found 35 match\(es\)/);

    // BUG-11: browser_read_article does not truncate long paragraphs at 500 chars
    const articleRes = await browserReadArticleTool({}, ctx);
    assert.equal(articleRes.ok, true, articleRes.text);
    assert.ok(articleRes.text.includes(LONG_PARAGRAPH), 'Long paragraph must remain completely untruncated');

    // BUG-01: sampleLuminancePointCloud works on idle WebGL canvas with preserveDrawingBuffer:false
    const glSample = await browserSaveImagesTool(
      { dir: 'gl-probe', samplePoints: 120, minLuminance: 30, sampleTarget: '#gl-canvas', sampleOut: 'gl-cloud.json' },
      ctx,
    );
    assert.equal(glSample.ok, true, glSample.text);
    const cloudPath = path.join(wsDir, 'gl-probe', 'gl-cloud.json');
    assert.ok(existsSync(cloudPath));
    const cloud = JSON.parse(readFileSync(cloudPath, 'utf8')) as { count: number; totalBrightPixels: number };
    assert.ok(cloud.totalBrightPixels > 0 && cloud.count === 120, `Expected non-zero WebGL points, got ${JSON.stringify(cloud)}`);

    // Plan 3: browser_scroll_sequence honors steps > 9 (e.g. 12)
    const seq12 = await browserScrollSequenceTool({ startY: 0, endY: 1600, steps: 12, settleMs: 20 }, ctx);
    assert.equal(seq12.ok, true, seq12.text);
    assert.match(seq12.text, /Captured 12-frame scroll filmstrip/);
    assert.match(seq12.text, /#12 y=/);

    // Plan 3: browser_network_log limit=0 returns all entries
    const netAll = await browserNetworkLogTool({ limit: 0 }, ctx);
    assert.equal(netAll.ok, true, netAll.text);

    // PLAN 1 — RECORD ONE: browser_record_activity writes full JSON trace to workspace
    const rec1 = await browserRecordActivityTool(
      { outPath: 'recon/scroll-activity.json', startY: 0, endY: 1600, steps: 5, settleMs: 40, trackSelectors: ['#parallax-title'] },
      ctx,
    );
    assert.equal(rec1.ok, true, rec1.text);
    const rec1Abs = path.join(wsDir, 'recon', 'scroll-activity.json');
    assert.ok(existsSync(rec1Abs), 'Record One JSON file must exist in workspace');
    const rec1Data = JSON.parse(readFileSync(rec1Abs, 'utf8')) as {
      totalStops: number;
      summary: { totalDomMutationEvents: number; canvasCount: number };
      timeline: Array<{ rootVars: Record<string, string>; styleAndVisibilityChanges: unknown[]; canvasMetrics?: Array<{ thresholdsPct: Record<string, number> }> }>;
    };
    assert.equal(rec1Data.totalStops, 5);
    assert.ok(rec1Data.summary.totalDomMutationEvents > 0, 'Must capture lazy DOM mutation during scroll');
    assert.ok(rec1Data.summary.canvasCount >= 1, 'Must capture canvas metrics');
    assert.ok((rec1Data.timeline[0].canvasMetrics?.[0]?.thresholdsPct?.gt20 ?? 0) > 0, 'WebGL canvas metrics must be non-zero');
    assert.equal(rec1Data.timeline[4].rootVars['--page-scroll-ratio'], '1.000');

    // PLAN 1 — RECORD TWO: browser_record_interactions probes controls, blocks popups, records panel/SVG diffs
    const rec2 = await browserRecordInteractionsTool(
      { outPath: 'recon/interactions-map.json', scopeSelector: 'body', excludeSelectors: ['#many-chips button'], settleMs: 40 },
      ctx,
    );
    assert.equal(rec2.ok, true, rec2.text);
    const rec2Abs = path.join(wsDir, 'recon', 'interactions-map.json');
    assert.ok(existsSync(rec2Abs), 'Record Two JSON file must exist in workspace');
    const rec2Data = JSON.parse(readFileSync(rec2Abs, 'utf8')) as {
      stateChangedCount: number;
      interactions: Array<{ selector: string; stateChanged: boolean; controlledPanel?: { text?: string; svgSummary?: Array<{ texts?: string[] }> }; blockedPopups?: string[]; appearedOverlays?: Array<{ role: string }> }>;
    };
    assert.ok(rec2Data.stateChangedCount >= 3, `Expected >= 3 state-changing controls, got ${rec2Data.stateChangedCount}`);
    const tabBRecord = rec2Data.interactions.find((it) => it.selector === '#tab-b');
    assert.ok(tabBRecord?.stateChanged, 'Tab B click must register stateChanged');
    assert.match(String(tabBRecord?.controlledPanel?.text || ''), /Panel B Text/);
    assert.ok(tabBRecord?.controlledPanel?.svgSummary?.some((s) => s.texts?.includes('Series-B')), 'Must capture SVG labels inside Tab B panel');
    const popupRecord = rec2Data.interactions.find((it) => it.selector === '#popup-btn');
    assert.ok((popupRecord?.blockedPopups?.length ?? 0) > 0, 'Popup guard must intercept window.open');

    // BUG-06: browser_reload with ignoreCache + waitUntil
    const reloadRes = await browserReloadTool({ ignoreCache: true, waitUntil: 'domcontentloaded' }, ctx);
    assert.equal(reloadRes.ok, true, reloadRes.text);
    assert.match(reloadRes.text, /cache bypassed/);
  } finally {
    removeWorkspace(ws.id);
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('Nodriver engine parity: Record Two unroute/route/hover + selector click & hover', { timeout: 120_000 }, async (t) => {
  const { browserManager } = await import('../server/agents/browser/manager.js');
  const { addWorkspace, removeWorkspace, setActiveWorkspace } = await import('../server/agents/workspace.js');
  const { browserOpenTool, browserClickTool, browserHoverTool } = await import('../server/agents/tools/browser.js');
  const { browserRecordInteractionsTool } = await import('../server/agents/tools/browser-record.js');

  const status = browserManager.getEngineStatus();
  if (!status.nativeChrome?.found) {
    t.skip('Native Chrome not available for nodriver test');
    return;
  }

  const ndSession = 'browser-record-nodriver-test';
  const wsDir = mkdtempSync(path.join(tmpdir(), 'moriko-record-nd-ws-'));
  const ws = addWorkspace(wsDir, 'record-nd-ws');
  setActiveWorkspace(ws.id, ndSession);
  await browserManager.setWebAccess(true, ndSession);
  await browserManager.setEngineMode('nodriver', { sessionId: ndSession, persistDefault: false, relaunch: false });
  const ctx = { sessionId: ndSession, webAccess: true };

  try {
    const opened = await browserOpenTool({ url: `${baseUrl}/fixture` }, ctx);
    assert.equal(opened.ok, true, opened.text);

    const hovered = await browserHoverTool({ selector: '#nav-menu-btn' }, ctx);
    assert.equal(hovered.ok, true, hovered.text);

    const clicked = await browserClickTool({ selector: '#tab-b' }, ctx);
    assert.equal(clicked.ok, true, clicked.text);

    const rec2Nd = await browserRecordInteractionsTool(
      { outPath: 'recon/nd-interactions.json', scopeSelector: 'header', allowNavigation: false, includeHover: true, settleMs: 40 },
      ctx,
    );
    assert.equal(rec2Nd.ok, true, rec2Nd.text);
    const rec2Abs = path.join(wsDir, 'recon', 'nd-interactions.json');
    assert.ok(existsSync(rec2Abs), 'Nodriver Record Two JSON file must exist');
  } finally {
    await browserManager.closeSession(ndSession).catch(() => undefined);
    removeWorkspace(ws.id);
    rmSync(wsDir, { recursive: true, force: true });
  }
});
