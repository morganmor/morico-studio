import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

// sandbox the persistent profile so the test never touches the real app data
const sandboxHome = fs.mkdtempSync(path.join(os.tmpdir(), 'moriko-stealth-'));
process.env.MORIKO_HOME = sandboxHome;

interface StealthProbe {
  webdriver: string;
  userAgent: string;
  brands: string[];
  languages: string[];
  pluginCount: number;
  chromeRuntime: string;
}

test('takeover browser hides automation fingerprints and keeps cf_clearance', { timeout: 180_000 }, async (t) => {
  const { browserManager, browserProfileDir } = await import(
    '../server/agents/browser/manager.js'
  );
  const { closeSharedBrowser } = await import('../server/agents/browser/engine.js');

  let page: Awaited<ReturnType<typeof browserManager.getActivePage>>;
  try {
    page = await browserManager.getActivePage('stealth-test');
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
    // Client Hints are only exposed in a secure context, so probe a routed
    // https document instead of about:blank.
    await page.context().route('https://stealth.test/**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: '<!doctype html><html><body>stealth probe</body></html>',
      }),
    );
    await page.goto('https://stealth.test/', { waitUntil: 'load' });

    const probe = (await page.evaluate(`(() => ({
      webdriver: String(navigator.webdriver),
      userAgent: navigator.userAgent,
      brands: (navigator.userAgentData && navigator.userAgentData.brands
        ? navigator.userAgentData.brands
        : []).map((b) => b.brand),
      languages: Array.isArray(navigator.languages) ? navigator.languages.slice() : [],
      pluginCount: navigator.plugins ? navigator.plugins.length : 0,
      chromeRuntime: typeof (window.chrome && window.chrome.runtime),
    }))()`)) as StealthProbe;

    assert.equal(probe.webdriver, 'undefined', 'navigator.webdriver must be undefined');
    assert.doesNotMatch(probe.userAgent, /HeadlessChrome/i, 'UA must not contain HeadlessChrome');
    assert.ok(probe.brands.length > 0, 'navigator.userAgentData.brands must be populated');
    for (const brand of probe.brands) {
      assert.doesNotMatch(brand, /HeadlessChrome/i, `client hint brand leaked: ${brand}`);
      assert.notEqual(brand, 'Chromium Headless', 'headless brand leaked into client hints');
    }
    assert.ok(
      probe.brands.some((brand) => brand === 'Google Chrome' || brand === 'Microsoft Edge'),
      `expected a real Chrome/Edge brand, got: ${probe.brands.join(', ')}`,
    );
    assert.ok(probe.languages.length > 0, 'navigator.languages must not be empty');
    assert.ok(probe.pluginCount > 0, 'navigator.plugins must not be empty');
    assert.equal(probe.chromeRuntime, 'object', 'window.chrome.runtime must exist');

    // Simulated Cloudflare clearance must survive a context close/reopen.
    await page.context().addCookies([
      {
        name: 'cf_clearance',
        value: 'simulated-clearance-token',
        domain: 'example.com',
        path: '/',
        expires: Math.floor(Date.now() / 1000) + 3600,
      },
    ]);
    await browserManager.flushStorageState('stealth-test');

    const storedFile = path.join(browserProfileDir(), 'stealth-test', 'storageState.json');
    assert.ok(fs.existsSync(storedFile), 'storageState.json must be written to the profile dir');

    await browserManager.closeSession('stealth-test');
    const reopened = await browserManager.getActivePage('stealth-test');
    const cookies = await reopened.context().cookies('https://example.com/');
    const clearance = cookies.find((cookie) => cookie.name === 'cf_clearance');
    assert.equal(
      clearance?.value,
      'simulated-clearance-token',
      'cf_clearance must be restored after reopening the context',
    );
  } finally {
    await browserManager.close('stealth-test').catch(() => undefined);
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

test('takeover forwards a human mouse trail and hold, not a teleport click', { timeout: 180_000 }, async (t) => {
  const { browserManager } = await import('../server/agents/browser/manager.js');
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
    assert.ok(
      trace.movesBeforeDown >= 4,
      `expected moves before mousedown, saw ${trace.movesBeforeDown}`,
    );
    assert.equal(Math.round(trace.downX), 220, 'press must land on the requested coordinate');
    assert.equal(Math.round(trace.downY), 120, 'press must land on the requested coordinate');
    assert.ok(
      trace.upAt - trace.downAt >= 40,
      `expected a human button hold, measured ${Math.round(trace.upAt - trace.downAt)}ms`,
    );
  } finally {
    browserManager.endTakeover('takeover-input');
    await browserManager.close('takeover-input').catch(() => undefined);
    await closeSharedBrowser();
    fs.rmSync(sandboxHome, { recursive: true, force: true });
  }
});
