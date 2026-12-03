import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

// Sandbox the persistent profile so the test never touches real app data.
const sandboxHome = fs.mkdtempSync(path.join(os.tmpdir(), 'moriko-browser-test-'));
process.env.MORIKO_HOME = sandboxHome;

test.after(() => {
  fs.rmSync(sandboxHome, { recursive: true, force: true });
});

test('host display resolution probe returns positive dimensions and rejects invalid overrides without silent fallback', async () => {
  const {
    HostDisplayResolutionError,
    detectHostDisplayResolution,
    getHostDisplayResolution,
    resetHostDisplayResolutionCache,
    resolveViewportOrHost,
  } = await import('../server/agents/browser/display.js');

  resetHostDisplayResolutionCache();
  const detected = detectHostDisplayResolution();
  assert.ok(Number.isInteger(detected.width) && detected.width >= 200, `invalid host width: ${detected.width}`);
  assert.ok(Number.isInteger(detected.height) && detected.height >= 200, `invalid host height: ${detected.height}`);
  assert.equal(detected.width % 2, 0, 'host width must be even-aligned for video capture');
  assert.equal(detected.height % 2, 0, 'host height must be even-aligned for video capture');
  assert.ok(detected.scaleFactor > 0, `invalid scale factor: ${detected.scaleFactor}`);

  const cached = getHostDisplayResolution();
  assert.equal(cached.width, detected.width);
  assert.equal(cached.height, detected.height);

  const defaultVp = resolveViewportOrHost();
  assert.deepEqual(defaultVp, { width: detected.width, height: detected.height });

  assert.throws(
    () => resolveViewportOrHost({ width: 0, height: 720 }),
    (err: unknown) => err instanceof HostDisplayResolutionError,
    'zero width must throw explicitly instead of falling back',
  );
  assert.throws(
    () => resolveViewportOrHost({ width: 1000, height: Number.NaN }),
    (err: unknown) => err instanceof HostDisplayResolutionError,
    'NaN height must throw explicitly instead of falling back',
  );
});

test('storageState loader throws explicitly on corrupt JSON instead of silent fallback', async () => {
  const { readStorageStateFile, storageStateFileFor } = await import('../server/agents/browser/stealth.js');
  const corruptFile = storageStateFileFor(path.join(sandboxHome, 'browser-profile'), 'corrupt-session');
  fs.mkdirSync(path.dirname(corruptFile), { recursive: true });
  fs.writeFileSync(corruptFile, '{not valid json', 'utf8');
  assert.throws(
    () => readStorageStateFile(corruptFile),
    /\[BROWSER STORAGE ERROR\]: Corrupt JSON/,
    'corrupt storageState.json must throw explicitly',
  );
});

test('browser uses host display resolution, keeps native prototypes intact, and persists session cookies', { timeout: 180_000 }, async (t) => {
  const { getHostDisplayResolution } = await import('../server/agents/browser/display.js');
  const { browserManager, browserProfileDir } = await import('../server/agents/browser/manager.js');
  const { closeSharedBrowser } = await import('../server/agents/browser/engine.js');

  const host = getHostDisplayResolution();
  let page: Awaited<ReturnType<typeof browserManager.getActivePage>>;
  try {
    page = await browserManager.getActivePage('session-host-res');
  } catch (error) {
    t.skip(
      `no Chrome/Edge/Chromium available to launch: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    await closeSharedBrowser();
    return;
  }

  try {
    await page.context().route('https://moriko-session.test/**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: '<!doctype html><html><body>session probe</body></html>',
      }),
    );
    await page.goto('https://moriko-session.test/', { waitUntil: 'load' });

    const vp = page.viewportSize();
    assert.deepEqual(vp, { width: host.width, height: host.height }, 'page viewport must match detected host display resolution');

    const probe = (await page.evaluate(`(() => {
      const wdDesc = Object.getOwnPropertyDescriptor(Navigator.prototype, 'webdriver');
      return {
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
        webdriverGetter: wdDesc && wdDesc.get ? Function.prototype.toString.call(wdDesc.get) : '',
        permQuery: Function.prototype.toString.call(Permissions.prototype.query),
        hasRtcGlobal: typeof window.__morikoRtc !== 'undefined',
        hasRtcSignal: typeof window.__morikoRtcSignal !== 'undefined',
      };
    })()`)) as {
      innerWidth: number;
      innerHeight: number;
      webdriverGetter: string;
      permQuery: string;
      hasRtcGlobal: boolean;
      hasRtcSignal: boolean;
    };

    assert.equal(probe.innerWidth, host.width);
    assert.equal(probe.innerHeight, host.height);
    assert.match(probe.webdriverGetter, /\[native code\]/, 'Navigator.prototype.webdriver getter must remain native');
    assert.match(probe.permQuery, /\[native code\]/, 'Permissions.prototype.query must remain native');
    assert.equal(probe.hasRtcGlobal, false, 'WebRTC capture script must not be injected when no live panel is subscribed');
    assert.equal(probe.hasRtcSignal, false, '__morikoRtcSignal must not be injected when no live panel is subscribed');

    await page.context().addCookies([
      {
        name: 'session_token',
        value: 'persisted-cookie-value',
        domain: 'example.com',
        path: '/',
        expires: Math.floor(Date.now() / 1000) + 3600,
      },
    ]);
    await browserManager.flushStorageState('session-host-res');

    const storedFile = path.join(browserProfileDir(), 'session-host-res', 'storageState.json');
    assert.ok(fs.existsSync(storedFile), 'storageState.json must be written to the profile dir');

    await browserManager.closeSession('session-host-res');
    const reopened = await browserManager.getActivePage('session-host-res');
    const cookies = await reopened.context().cookies('https://example.com/');
    const restored = cookies.find((cookie) => cookie.name === 'session_token');
    assert.equal(restored?.value, 'persisted-cookie-value', 'cookies must survive context reopen');
  } finally {
    await browserManager.close('session-host-res').catch(() => undefined);
    await closeSharedBrowser();
  }
});

interface MouseTrace {
  moves: number;
  movesBeforeDown: number;
  downAt: number;
  upAt: number;
  downX: number;
  downY: number;
}

test('takeover forwards smooth mouse input and awaits cookie persistence on release', { timeout: 180_000 }, async (t) => {
  const { browserManager, browserProfileDir } = await import('../server/agents/browser/manager.js');
  const { closeSharedBrowser } = await import('../server/agents/browser/engine.js');

  let page: Awaited<ReturnType<typeof browserManager.getActivePage>>;
  try {
    page = await browserManager.getActivePage('takeover-input');
  } catch (error) {
    t.skip(
      `no Chrome/Edge/Chromium available to launch: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    await closeSharedBrowser();
    return;
  }

  try {
    await page.context().route('https://takeover.test/**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: `<!doctype html><html><body style="margin:0"><div style="width:100vw;height:100vh"></div>
        <script>
          window.__trace = { moves: 0, movesBeforeDown: 0, downAt: 0, upAt: 0, downX: 0, downY: 0 };
          window.addEventListener('mousemove', () => { window.__trace.moves += 1; }, true);
          window.addEventListener('mousedown', (e) => {
            window.__trace.movesBeforeDown = window.__trace.moves;
            window.__trace.downAt = performance.now();
            window.__trace.downX = e.clientX;
            window.__trace.downY = e.clientY;
          }, true);
          window.addEventListener('mouseup', () => { window.__trace.upAt = performance.now(); }, true);
        </script></body></html>`,
      }),
    );
    await page.goto('https://takeover.test/', { waitUntil: 'load' });

    browserManager.startTakeover('test-harness', '', 'takeover-input');
    for (const x of [20, 70, 120, 170]) {
      browserManager.forwardMouseMove(x, 120, 'takeover-input');
      await new Promise((resolve) => setTimeout(resolve, 55));
    }
    const down = browserManager.forwardMouseDown(220, 120, 'left', 'takeover-input');
    await new Promise((resolve) => setTimeout(resolve, 120));
    const up = browserManager.forwardMouseUp(220, 120, 'left', 'takeover-input');
    await Promise.all([down, up]);
    await new Promise((resolve) => setTimeout(resolve, 60));

    const trace = (await page.evaluate('window.__trace')) as MouseTrace;
    assert.ok(trace.moves >= 6, `expected an interpolated mousemove trail, saw ${trace.moves} moves`);
    assert.ok(trace.movesBeforeDown >= 4, `expected moves before mousedown, saw ${trace.movesBeforeDown}`);
    assert.equal(Math.round(trace.downX), 220, 'press must land on the requested coordinate');
    assert.equal(Math.round(trace.downY), 120, 'press must land on the requested coordinate');
    assert.ok(trace.upAt - trace.downAt >= 40, `expected a button hold >=40ms, measured ${Math.round(trace.upAt - trace.downAt)}ms`);

    await page.context().addCookies([
      {
        name: 'manual_auth',
        value: 'takeover-saved',
        domain: 'takeover.test',
        path: '/',
        expires: Math.floor(Date.now() / 1000) + 3600,
      },
    ]);
    await browserManager.endTakeover('takeover-input');
    const stored = path.join(browserProfileDir(), 'takeover-input', 'storageState.json');
    assert.ok(fs.existsSync(stored), 'endTakeover must synchronously flush storageState.json before resolving');
    assert.match(fs.readFileSync(stored, 'utf8'), /takeover-saved/);

    const { browserClickTool } = await import('../server/agents/tools/browser.js');
    const invalidClick = await browserClickTool({}, { sessionId: 'takeover-input', webAccess: true });
    assert.equal(invalidClick.ok, false);
    assert.equal(invalidClick.errorCode, 'schema_error');

    await page.evaluate('window.__trace = { moves: 0, movesBeforeDown: 0, downAt: 0, upAt: 0, downX: 0, downY: 0 };');
    const agentClick = await browserClickTool({ x: 340, y: 180 }, { sessionId: 'takeover-input', webAccess: true });
    assert.equal(agentClick.ok, true, agentClick.text);
    const agentTrace = (await page.evaluate('window.__trace')) as MouseTrace;
    assert.ok(agentTrace.moves >= 6, `agent click must glide along trail, saw ${agentTrace.moves} moves`);
    assert.equal(Math.round(agentTrace.downX), 340);
    assert.equal(Math.round(agentTrace.downY), 180);
  } finally {
    await browserManager.endTakeover('takeover-input').catch(() => undefined);
    await browserManager.close('takeover-input').catch(() => undefined);
    await closeSharedBrowser();
  }
});

test('WebRTC signaling runs exclusively in top-frame isolated world without leaking into main world or iframes', { timeout: 180_000 }, async (t) => {
  const { getHostDisplayResolution } = await import('../server/agents/browser/display.js');
  const { browserManager, WS_OPEN } = await import('../server/agents/browser/manager.js');
  const { browserRTC } = await import('../server/agents/browser/webrtc.js');
  const { closeSharedBrowser } = await import('../server/agents/browser/engine.js');

  const sid = 'rtc-isolated-world';
  const host = getHostDisplayResolution();
  let page: Awaited<ReturnType<typeof browserManager.getActivePage>>;
  try {
    page = await browserManager.getActivePage(sid);
  } catch (error) {
    t.skip(
      `no Chrome/Edge/Chromium available to launch: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    await closeSharedBrowser();
    return;
  }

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

  try {
    await page.context().route('https://isolated-top.test/**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: `<!doctype html><html><body>
          <h1>Top Document</h1>
          <iframe id="same" src="https://isolated-top.test/same-child"></iframe>
          <iframe id="cross" src="https://isolated-other.test/cross-child"></iframe>
        </body></html>`,
      }),
    );
    await page.context().route('https://isolated-other.test/**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: '<!doctype html><html><body><h2>Cross-Origin Child</h2></body></html>',
      }),
    );

    await page.goto('https://isolated-top.test/start', { waitUntil: 'load' });
    browserManager.subscribe(panel, sid);
    await browserRTC.startForPanel(sid, panel);

    const hasOffer = received.some((m) => m.type === 'rtc-offer' && typeof m.sdp === 'string' && m.sdp.length > 0);
    assert.equal(hasOffer, true, `expected rtc-offer via isolated CDP binding, got types: ${received.map((m) => m.type).join(', ')}`);

    const settings = (await browserManager.evalInRtcWorld(sid, page, 'window.__morikoRtc && window.__morikoRtc.getSettings()', {
      createIfMissing: false,
    })) as { active: boolean; width: number; height: number } | null;
    assert.deepEqual(settings, { active: true, width: host.width, height: host.height });

    const checkNoLeak = async (target: { evaluate: PageEvaluate }, label: string) => {
      const globals = (await target.evaluate(`({
        signal: typeof window.__morikoRtcSignal,
        rtc: typeof window.__morikoRtc,
      })`)) as { signal: string; rtc: string };
      assert.equal(globals.signal, 'undefined', `${label} must not expose __morikoRtcSignal`);
      assert.equal(globals.rtc, 'undefined', `${label} must not expose __morikoRtc`);
    };

    await checkNoLeak(page, 'top main world');
    const sameFrame = page.frames().find((f) => f.url().includes('isolated-top.test/same-child'));
    const crossFrame = page.frames().find((f) => f.url().includes('isolated-other.test/cross-child'));
    assert.ok(sameFrame, 'same-origin iframe must be present');
    assert.ok(crossFrame, 'cross-origin iframe must be present');
    await checkNoLeak(sameFrame, 'same-origin iframe');
    await checkNoLeak(crossFrame, 'cross-origin iframe');

    // Navigate and verify recapture in the fresh isolated world + zero leak afterwards.
    const offersBeforeNav = received.filter((m) => m.type === 'rtc-offer').length;
    await page.goto('https://isolated-top.test/after-nav', { waitUntil: 'load' });
    await browserRTC.startForPanel(sid, panel);
    const offersAfterNav = received.filter((m) => m.type === 'rtc-offer').length;
    assert.ok(offersAfterNav > offersBeforeNav, 'post-navigation recapture must produce a new rtc-offer');

    const postNavSettings = (await browserManager.evalInRtcWorld(
      sid,
      page,
      'window.__morikoRtc && window.__morikoRtc.getSettings()',
      { createIfMissing: false },
    )) as { active: boolean; width: number; height: number } | null;
    assert.deepEqual(postNavSettings, { active: true, width: host.width, height: host.height });
    await checkNoLeak(page, 'post-nav top main world');
  } finally {
    await browserRTC.stopForPanel(sid, panel).catch(() => undefined);
    browserManager.unsubscribe(panel, sid);
    await browserManager.close(sid).catch(() => undefined);
    await closeSharedBrowser();
  }
});

type PageEvaluate = (expression: string) => Promise<unknown>;
