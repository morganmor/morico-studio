import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createServer, type Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';

const SANDBOX_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'moriko-dual-engine-test-'));
process.env.MORIKO_HOME = SANDBOX_HOME;

test.after(async () => {
  const { browserManager } = await import('../server/agents/browser/manager.js');
  const { closeSharedBrowser } = await import('../server/agents/browser/engine.js');
  await browserManager.close().catch(() => undefined);
  await closeSharedBrowser().catch(() => undefined);
  fs.rmSync(SANDBOX_HOME, { recursive: true, force: true });
});

test('nodriver launch args stay minimal with no automation flags and engine preference persists cleanly', async () => {
  const { buildNodriverLaunchArgs } = await import('../server/agents/browser/nodriver.js');
  const {
    getDefaultBrowserEngine,
    normalizeBrowserEngineMode,
    resetBrowserEnginePreferenceCache,
    setDefaultBrowserEngine,
  } = await import('../server/agents/browser/engine.js');

  assert.equal(normalizeBrowserEngineMode('playwright'), 'playwright');
  assert.equal(normalizeBrowserEngineMode('NODRIVER'), 'nodriver');
  assert.equal(normalizeBrowserEngineMode('selenium'), null);

  const args = buildNodriverLaunchArgs({
    userDataDir: '/tmp/clean-profile',
    debugPort: 9444,
    display: {
      width: 1440,
      height: 900,
      physicalWidth: 1440,
      physicalHeight: 900,
      scaleFactor: 1,
      source: 'test',
    },
  });

  assert.ok(args.includes('--no-first-run'));
  assert.ok(args.includes('--no-default-browser-check'));
  assert.ok(args.includes('--user-data-dir=/tmp/clean-profile'));
  assert.ok(args.includes('--remote-debugging-port=9444'));
  assert.equal(
    args.some((flag) => /^--headless/i.test(flag)),
    false,
    `nodriver must ALWAYS run headed — headless flags are forbidden, got: ${args.join(' ')}`,
  );
  assert.equal(
    args.some((flag) => /--disable-background-timer-throttling|--disable-backgrounding-occluded-windows|--disable-renderer-backgrounding/.test(flag)),
    true,
    `nodriver must keep compositor guard flags for WebRTC capture, got: ${args.join(' ')}`,
  );
  const prevHeadlessEnv = process.env.MORIKO_NODRIVER_HEADLESS;
  for (const value of ['1', '0', 'true']) {
    process.env.MORIKO_NODRIVER_HEADLESS = value;
    const envArgs = buildNodriverLaunchArgs({
      userDataDir: '/tmp/clean-profile',
      debugPort: 9444,
      display: {
        width: 1440,
        height: 900,
        physicalWidth: 1440,
        physicalHeight: 900,
        scaleFactor: 1,
        source: 'test',
      },
    });
    assert.equal(
      envArgs.some((flag) => /^--headless/i.test(flag)),
      false,
      `MORIKO_NODRIVER_HEADLESS=${value} must never enable headless mode`,
    );
  }
  if (prevHeadlessEnv === undefined) delete process.env.MORIKO_NODRIVER_HEADLESS;
  else process.env.MORIKO_NODRIVER_HEADLESS = prevHeadlessEnv;
  assert.equal(
    args.some((flag) => /--enable-automation|AutomationControlled/i.test(flag)),
    false,
    `nodriver launch args must not include automation flags, got: ${args.join(' ')}`,
  );

  resetBrowserEnginePreferenceCache();
  assert.equal(getDefaultBrowserEngine(), 'playwright');

  setDefaultBrowserEngine('nodriver');
  resetBrowserEnginePreferenceCache();
  assert.equal(getDefaultBrowserEngine(), 'nodriver');

  setDefaultBrowserEngine('playwright');
  resetBrowserEnginePreferenceCache();
  assert.equal(getDefaultBrowserEngine(), 'playwright');
});

test('nodriver launches clean native Chrome, keeps Main World and iframes leak-free during WebRTC capture, and runs tools + takeover', { timeout: 180_000 }, async (t) => {
  const { getHostDisplayResolution } = await import('../server/agents/browser/display.js');
  const { browserManager, browserProfileDir, WS_OPEN } = await import('../server/agents/browser/manager.js');
  const { browserRTC } = await import('../server/agents/browser/webrtc.js');
  const { closeSharedBrowser, getBrowserIdentity } = await import('../server/agents/browser/engine.js');
  const { browserClickTool, browserInspectTool, browserReadTool, browserScreenshotTool, browserTypeTool } = await import(
    '../server/agents/tools/browser.js'
  );
  const { browserNetworkLogTool, browserSearchScriptsTool } = await import('../server/agents/tools/browser-cdp.js');

  const sid = 'nodriver-e2e-session';
  const host = getHostDisplayResolution();

  await browserManager.setEngineMode('nodriver', { sessionId: sid, persistDefault: false, relaunch: false });
  await browserManager.setWebAccess(true, sid);

  let page: Awaited<ReturnType<typeof browserManager.getActivePage>>;
  try {
    page = await browserManager.getActivePage(sid);
  } catch (error) {
    t.skip(`native Chrome/Chromium unavailable for nodriver test: ${error instanceof Error ? error.message : String(error)}`);
    return;
  }

  const identity = getBrowserIdentity('nodriver');
  assert.ok(identity, 'nodriver browser identity must be populated');
  assert.equal(identity.engine, 'nodriver');
  assert.ok(identity.profileDir && fs.existsSync(identity.profileDir), 'fresh temporary nodriver profile dir must exist');
  assert.ok(typeof identity.debugPort === 'number' && identity.debugPort > 0, 'dynamic CDP port must be allocated');
  const nodriverProfileDir = identity.profileDir;

  const received: Array<Record<string, unknown>> = [];
  const panel = {
    readyState: WS_OPEN,
    send(data: string) {
      try {
        received.push(JSON.parse(data) as Record<string, unknown>);
      } catch {
      }
    },
  };

  let httpServer: Server | null = null;
  try {
    // 1) Cross-origin iframe & WebRTC isolated world verification
    await page.context().route('https://nd-top.test/**', (route) => {
      const isChild = route.request().url().includes('same-child');
      return route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: isChild
          ? '<!doctype html><html><body><h2>Same Origin Child</h2></body></html>'
          : `<!doctype html><html><body>
          <h1>Nodriver Top</h1>
          <iframe id="same" src="https://nd-top.test/same-child"></iframe>
          <iframe id="cross" src="https://nd-other.test/cross-child"></iframe>
        </body></html>`,
      });
    });
    await page.context().route('https://nd-other.test/**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: '<!doctype html><html><body><h2>Cross Origin Child</h2></body></html>',
      }),
    );

    await page.goto('https://nd-top.test/start', { waitUntil: 'load' });
    // Wait briefly so OOPIF iframe target finishes loading
    await page.waitForTimeout(350);

    const mainProbe = (await page.evaluate(`(() => {
      const wdDesc = Object.getOwnPropertyDescriptor(Navigator.prototype, 'webdriver');
      return {
        webdriver: navigator.webdriver,
        webdriverGetter: wdDesc && wdDesc.get ? Function.prototype.toString.call(wdDesc.get) : '',
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
        leakedGlobals: Object.keys(window).filter((k) => /playwright|morikoRtc/i.test(k)),
      };
    })()`)) as {
      webdriver: boolean;
      webdriverGetter: string;
      innerWidth: number;
      innerHeight: number;
      leakedGlobals: string[];
    };

    assert.equal(mainProbe.webdriver, false, 'nodriver native Chrome must have navigator.webdriver === false');
    assert.match(mainProbe.webdriverGetter, /\[native code\]/);
    // Headed Chrome: the viewport follows the real OS window, so innerWidth /
    // innerHeight are the window content box (never an Emulation-forced 1:1
    // screen geometry). They must still track the host window size closely.
    assert.ok(
      Math.abs(mainProbe.innerWidth - host.width) <= 60,
      `headed innerWidth ${mainProbe.innerWidth} must track host width ${host.width}`,
    );
    assert.ok(
      mainProbe.innerHeight > 0 && mainProbe.innerHeight <= host.height,
      `headed innerHeight ${mainProbe.innerHeight} must fit within host height ${host.height}`,
    );
    assert.deepEqual(mainProbe.leakedGlobals, [], 'nodriver must not pollute window with playwright or morikoRtc globals');

    browserManager.subscribe(panel, sid);
    await browserRTC.startForPanel(sid, panel);

    const hasOffer = received.some((m) => m.type === 'rtc-offer' && typeof m.sdp === 'string' && m.sdp.length > 0);
    assert.equal(hasOffer, true, `expected rtc-offer on nodriver, got: ${received.map((m) => m.type).join(', ')}`);

    const rtcSettings = (await browserManager.evalInRtcWorld(
      sid,
      page,
      'window.__morikoRtc && window.__morikoRtc.getSettings()',
      { createIfMissing: false },
    )) as { active: boolean; width: number; height: number } | null;
    assert.equal(rtcSettings?.active, true, 'isolated-world tab capture must be active');
    // Capture resolution follows the real headed tab surface, so it matches the
    // live inner viewport rather than a synthetic device-metrics override.
    const liveViewport = (await page.evaluate(
      '({ w: window.innerWidth, h: window.innerHeight })',
    )) as { w: number; h: number };
    assert.ok(
      Math.abs((rtcSettings?.width ?? 0) - liveViewport.w) <= 64,
      `capture width ${rtcSettings?.width} must track live viewport width ${liveViewport.w}`,
    );
    assert.ok((rtcSettings?.height ?? 0) > 0, 'capture height must be positive');

    const assertZeroLeak = async (target: { evaluate: (expr: string) => Promise<unknown> }, label: string) => {
      const globals = (await target.evaluate(`({
        signal: typeof window.__morikoRtcSignal,
        rtc: typeof window.__morikoRtc,
        pw: typeof window.__playwright__binding__,
      })`)) as { signal: string; rtc: string; pw: string };
      assert.equal(globals.signal, 'undefined', `${label} must not expose __morikoRtcSignal`);
      assert.equal(globals.rtc, 'undefined', `${label} must not expose __morikoRtc`);
      assert.equal(globals.pw, 'undefined', `${label} must not expose __playwright__binding__`);
    };

    await assertZeroLeak(page, 'nodriver top main world');
    const sameFrame = page.frames().find((f) => f.url().includes('nd-top.test/same-child'));
    assert.ok(sameFrame, 'same-origin iframe must be tracked in nodriver');
    await assertZeroLeak(sameFrame, 'nodriver same-origin iframe');

    // nodriver deliberately never attaches a debugger session to a third-party
    // cross-origin OOPIF (no Target.setAutoAttach / oopifSessions). Verify the
    // element is present in the top DOM without demanding Runtime.evaluate
    // injection into the OOPIF.
    const crossIframe = (await page.evaluate(`(() => {
      const el = document.getElementById('cross');
      return el ? { present: true, tag: el.tagName, src: el.getAttribute('src') || '' } : { present: false, tag: '', src: '' };
    })()`)) as { present: boolean; tag: string; src: string };
    assert.equal(crossIframe.present, true, 'cross-origin iframe element must exist in the nodriver top DOM');
    assert.equal(crossIframe.tag, 'IFRAME');
    assert.match(crossIframe.src, /nd-other\.test\/cross-child/);

    await browserRTC.stopForPanel(sid, panel);
    browserManager.unsubscribe(panel, sid);

    // 2) Full tool suite + CDP inspection + Takeover input compatibility against a real local HTTP server
    httpServer = createServer((req, res) => {
      if (req.url === '/app.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
        res.end('window.__ND_SENTINEL__ = "nodriver_cdp_script_ok";');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><style>
        :root { --nd-color: #22c55e; }
        #box { width: 220px; height: 80px; background: var(--nd-color); }
      </style></head><body style="margin:0">
        <div id="box">Nodriver Ready</div>
        <input id="note" type="text" />
        <script src="/app.js"></script>
        <script>
          window.__trace = { moves: 0, downX: 0, downY: 0, holdMs: 0, downAt: 0 };
          window.addEventListener('mousemove', () => { window.__trace.moves += 1; }, true);
          window.addEventListener('mousedown', (e) => {
            window.__trace.downAt = performance.now();
            window.__trace.downX = e.clientX;
            window.__trace.downY = e.clientY;
          }, true);
          window.addEventListener('mouseup', () => {
            window.__trace.holdMs = performance.now() - window.__trace.downAt;
          }, true);
        </script>
      </body></html>`);
    });
    await new Promise<void>((resolve) => httpServer!.listen(0, '127.0.0.1', resolve));
    const addr = httpServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;

    await page.goto(baseUrl, { waitUntil: 'load' });
    const ctx = { sessionId: sid, webAccess: true };

    const readRes = await browserReadTool({ selector: '#box' }, ctx);
    assert.equal(readRes.ok, true, readRes.text);
    assert.match(readRes.text, /Nodriver Ready/);

    const typeRes = await browserTypeTool({ selector: '#note', text: 'hello-nodriver' }, ctx);
    assert.equal(typeRes.ok, true, typeRes.text);
    const typedVal = await page.evaluate('document.querySelector("#note").value');
    assert.equal(typedVal, 'hello-nodriver');

    const clickRes = await browserClickTool({ x: 110, y: 40 }, ctx);
    assert.equal(clickRes.ok, true, clickRes.text);

    const inspectRes = await browserInspectTool({ selector: '#box', includeStyles: true }, ctx);
    assert.equal(inspectRes.ok, true, inspectRes.text);
    const inspected = JSON.parse(inspectRes.text) as { styles: { customProperties: Record<string, string> } };
    assert.equal(inspected.styles.customProperties['--nd-color'], '#22c55e');

    const netRes = await browserNetworkLogTool({ type: 'script' }, ctx);
    assert.equal(netRes.ok, true, netRes.text);
    assert.match(netRes.text, /\/app\.js/);

    const searchRes = await browserSearchScriptsTool({ query: 'nodriver_cdp_script_ok' }, ctx);
    assert.equal(searchRes.ok, true, searchRes.text);
    assert.match(searchRes.text, /__ND_SENTINEL__/);

    const shotRes = await browserScreenshotTool({}, ctx);
    assert.equal(shotRes.ok, true, shotRes.text);
    assert.equal(shotRes.images?.length, 1);

    // Takeover smooth mouse input + cookie persistence on release
    await page.evaluate('window.__trace = { moves: 0, downX: 0, downY: 0, holdMs: 0, downAt: 0 };');
    browserManager.startTakeover('test-nodriver', '', sid);
    for (const x of [30, 80, 130, 180]) {
      browserManager.forwardMouseMove(x, 120, sid);
      await new Promise((r) => setTimeout(r, 55));
    }
    const down = browserManager.forwardMouseDown(230, 120, 'left', sid);
    await new Promise((r) => setTimeout(r, 110));
    const up = browserManager.forwardMouseUp(230, 120, 'left', sid);
    await Promise.all([down, up]);
    await new Promise((r) => setTimeout(r, 50));

    const trace = (await page.evaluate('window.__trace')) as {
      moves: number;
      downX: number;
      downY: number;
      holdMs: number;
    };
    assert.ok(trace.moves >= 6, `expected smooth takeover mousemove trail on nodriver, saw ${trace.moves}`);
    assert.equal(Math.round(trace.downX), 230);
    assert.equal(Math.round(trace.downY), 120);
    assert.ok(trace.holdMs >= 40, `expected human hold duration >= 40ms, measured ${Math.round(trace.holdMs)}ms`);

    await page.context().addCookies([
      {
        name: 'nd_cookie',
        value: 'saved_in_nodriver',
        domain: '127.0.0.1',
        path: '/',
        expires: Math.floor(Date.now() / 1000) + 3600,
      },
    ]);
    await browserManager.endTakeover(sid);
    const stored = path.join(browserProfileDir(), sid, 'storageState.json');
    assert.ok(fs.existsSync(stored), 'storageState.json must be persisted on nodriver endTakeover');
    assert.match(fs.readFileSync(stored, 'utf8'), /saved_in_nodriver/);
  } finally {
    await browserRTC.stopForPanel(sid, panel).catch(() => undefined);
    browserManager.unsubscribe(panel, sid);
    await browserManager.closeSession(sid).catch(() => undefined);
    await closeSharedBrowser('nodriver').catch(() => undefined);
    if (httpServer) {
      httpServer.closeAllConnections?.();
      await new Promise<void>((resolve) => httpServer!.close(() => resolve()));
    }
  }

  assert.equal(
    fs.existsSync(nodriverProfileDir),
    false,
    `temporary nodriver profile dir must be cleaned up on close: ${nodriverProfileDir}`,
  );
});

test('live engine switch relaunches session cleanly between playwright and nodriver without closing live panel + HTTP routes sync state', { timeout: 180_000 }, async (t) => {
  const { browserManager, WS_OPEN } = await import('../server/agents/browser/manager.js');
  const { closeSharedBrowser } = await import('../server/agents/browser/engine.js');
  const { agentRouter } = await import('../server/agents/routes.js');

  const sid = 'dual-switch-session';
  const app = express();
  app.use(express.json());
  app.use('/api/agent', agentRouter());
  const apiServer = createServer(app);
  await new Promise<void>((resolve) => apiServer.listen(0, '127.0.0.1', resolve));
  const apiAddr = apiServer.address();
  const apiPort = typeof apiAddr === 'object' && apiAddr ? apiAddr.port : 0;
  const apiBase = `http://127.0.0.1:${apiPort}/api/agent`;

  const pageServer = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><head><title>Switch Probe</title></head><body><h1>Engine Switch</h1></body></html>');
  });
  await new Promise<void>((resolve) => pageServer.listen(0, '127.0.0.1', resolve));
  const pageAddr = pageServer.address();
  const pagePort = typeof pageAddr === 'object' && pageAddr ? pageAddr.port : 0;
  const targetUrl = `http://127.0.0.1:${pagePort}/probe`;

  const panelMessages: Array<Record<string, unknown>> = [];
  const panel = {
    readyState: WS_OPEN,
    send(data: string) {
      try {
        panelMessages.push(JSON.parse(data) as Record<string, unknown>);
      } catch {
      }
    },
  };

  try {
    // Verify HTTP route validation
    const badRes = await fetch(`${apiBase}/browser/engine`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ engine: 'invalid-engine' }),
    });
    assert.equal(badRes.status, 400);

    // Start on playwright
    const initRes = await fetch(`${apiBase}/browser/engine`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ engine: 'playwright', sessionId: sid, persistDefault: true, relaunch: false }),
    });
    assert.equal(initRes.status, 200);

    let page: Awaited<ReturnType<typeof browserManager.getActivePage>>;
    try {
      page = await browserManager.getActivePage(sid);
    } catch (error) {
      t.skip(`no browser available to launch: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }

    await page.goto(targetUrl, { waitUntil: 'load' });
    assert.equal(browserManager.getActiveSessionEngine(sid), 'playwright');

    browserManager.subscribe(panel, sid);

    // Switch live session from playwright -> nodriver via REST API
    const toNodriverRes = await fetch(`${apiBase}/browser/engine`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ engine: 'nodriver', sessionId: sid, persistDefault: true, relaunch: true }),
    });
    assert.equal(toNodriverRes.status, 200);
    const toNodriverBody = (await toNodriverRes.json()) as {
      ok: boolean;
      engine: string;
      activeEngine: string;
    };
    assert.equal(toNodriverBody.ok, true);
    assert.equal(toNodriverBody.engine, 'nodriver');
    assert.equal(toNodriverBody.activeEngine, 'nodriver');

    // Panel must NOT receive a shutdown event during engine switching!
    assert.equal(
      panelMessages.some((m) => m.type === 'shutdown'),
      false,
      'engine switch must not broadcast shutdown to live panel windows',
    );
    assert.ok(
      panelMessages.some((m) => m.type === 'engineChange' && m.engine === 'nodriver' && m.switching === false),
      'panel must receive engineChange completion event',
    );

    const nodriverPage = await browserManager.getActivePage(sid);
    assert.equal(nodriverPage.url(), targetUrl, 'active tab URL must be preserved across engine relaunch');
    const ndProbe = (await nodriverPage.evaluate(
      '({ webdriver: navigator.webdriver, pw: typeof window.__playwright__binding__ })',
    )) as { webdriver: boolean; pw: string };
    assert.equal(ndProbe.webdriver, false);
    assert.equal(ndProbe.pw, 'undefined');

    // Verify GET /browser/engine reflects nodriver
    const getRes = await fetch(`${apiBase}/browser/engine?session=${encodeURIComponent(sid)}`);
    assert.equal(getRes.status, 200);
    const getBody = (await getRes.json()) as { engine: string; activeEngine: string };
    assert.equal(getBody.engine, 'nodriver');
    assert.equal(getBody.activeEngine, 'nodriver');

    // Switch back from nodriver -> playwright
    const backRes = await fetch(`${apiBase}/browser/engine`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ engine: 'playwright', sessionId: sid, persistDefault: true, relaunch: true }),
    });
    assert.equal(backRes.status, 200);
    const backBody = (await backRes.json()) as { ok: boolean; engine: string; activeEngine: string };
    assert.equal(backBody.engine, 'playwright');
    assert.equal(backBody.activeEngine, 'playwright');
    assert.equal(panelMessages.some((m) => m.type === 'shutdown'), false);
  } finally {
    browserManager.unsubscribe(panel, sid);
    await browserManager.closeSession(sid).catch(() => undefined);
    await closeSharedBrowser().catch(() => undefined);
    apiServer.closeAllConnections?.();
    pageServer.closeAllConnections?.();
    await new Promise<void>((resolve) => apiServer.close(() => resolve()));
    await new Promise<void>((resolve) => pageServer.close(() => resolve()));
  }
});
