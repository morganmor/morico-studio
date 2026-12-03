import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

const SANDBOX_HOME = mkdtempSync(path.join(tmpdir(), 'moriko-browser-reverse-'));
process.env.MORIKO_HOME = SANDBOX_HOME;

const SESSION = 'browser-reverse-tools-test';

function pngDimensionsFromDataUrl(dataUrl: string): { width: number; height: number } {
  const b64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
  const buf = Buffer.from(b64, 'base64');
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  };
}

const STYLE_CSS = `
:root {
  --accent-glow: #7dd3fc;
  --surface-bg: #05070e;
}
@keyframes pulseGlow {
  0% { opacity: 0.45; transform: scale(0.96); }
  100% { opacity: 1; transform: scale(1.04); }
}
body { margin: 0; background: var(--surface-bg); color: #f8fafc; height: 2600px; font-family: monospace; }
#hero {
  position: relative;
  margin: 40px auto;
  width: 480px;
  height: 220px;
  background: linear-gradient(135deg, #1d4ed8, #7c3aed);
  border-radius: 16px;
  animation: pulseGlow 2.4s ease-in-out infinite alternate;
}
`;

const BUNDLE_JS = `
(function(){
  const uGalaxySpread = 0.85;
  function computeSpiralVertex(theta, r) {
    return [Math.cos(theta) * r * uGalaxySpread, Math.sin(theta) * r];
  }
  window.__SPIRAL_PROBE__ = computeSpiralVertex;
  window.addEventListener('scroll', () => {
    const p = Math.min(1, window.scrollY / 1200);
    document.documentElement.style.setProperty('--scroll-progress', p.toFixed(3));
  });
})();
`;

function pageHtml(variant: 'ref' | 'local'): string {
  const extra = variant === 'local'
    ? '<style>#hero { background: linear-gradient(135deg, #065f46, #0f766e) !important; }</style>'
    : '';
  return `<!doctype html><html><head><link rel="stylesheet" href="/styles.css">${extra}</head><body><section id="hero"><h1>${variant.toUpperCase()}</h1></section><script src="/bundle.js"></script></body></html>`;
}

let server: Server;
let baseUrl = '';

test.before(async () => {
  server = createServer((req, res) => {
    if (req.url === '/styles.css') {
      res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' });
      res.end(STYLE_CSS);
      return;
    }
    if (req.url === '/bundle.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end(BUNDLE_JS);
      return;
    }
    if (req.url === '/secret-poster.svg') {
      const cookie = req.headers.cookie || '';
      const referer = req.headers.referer || '';
      if (!cookie.includes('cf_clearance=ok') || !referer.includes('127.0.0.1')) {
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        res.end('Forbidden');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'image/svg+xml' });
      res.end('<svg xmlns="http://www.w3.org/2000/svg" width="120" height="120" viewBox="0 0 120 120"><rect width="120" height="120" fill="#000"/><circle cx="60" cy="60" r="36" fill="#ffffff"/></svg>');
      return;
    }
    if (req.url === '/webgl-demo') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Set-Cookie': 'cf_clearance=ok; Path=/',
      });
      res.end(`<!doctype html><html><body style="margin:0;background:#000"><canvas id="glc" width="240" height="240"></canvas><noscript><img src="/secret-poster.svg" alt="fallback galaxy"/></noscript><script>
        const c = document.getElementById('glc');
        const gl = c.getContext('webgl2') || c.getContext('webgl');
        if (gl) {
          const vs = gl.createShader(gl.VERTEX_SHADER);
          gl.shaderSource(vs, 'attribute vec2 aPos; uniform float uGalaxyMorph; void main() { gl_Position = vec4(aPos * uGalaxyMorph, 0.0, 1.0); gl_PointSize = 8.0; }');
          gl.compileShader(vs);
          const fs = gl.createShader(gl.FRAGMENT_SHADER);
          gl.shaderSource(fs, 'precision mediump float; void main() { gl_FragColor = vec4(0.9, 0.95, 1.0, 1.0); }');
          gl.compileShader(fs);
          const prog = gl.createProgram();
          gl.attachShader(prog, vs); gl.attachShader(prog, fs); gl.linkProgram(prog); gl.useProgram(prog);
          const buf = gl.createBuffer();
          gl.bindBuffer(gl.ARRAY_BUFFER, buf);
          gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-0.5, -0.5, 0.5, -0.5, 0.0, 0.5]), gl.STATIC_DRAW);
          const locPos = gl.getAttribLocation(prog, 'aPos');
          gl.enableVertexAttribArray(locPos);
          gl.vertexAttribPointer(locPos, 2, gl.FLOAT, false, 0, 0);
          const locMorph = gl.getUniformLocation(prog, 'uGalaxyMorph');
          gl.uniform1f(locMorph, 0.73);
          gl.clearColor(0, 0, 0, 1); gl.clear(gl.COLOR_BUFFER_BIT);
          gl.drawArrays(gl.TRIANGLES, 0, 3);
        }
      </script></body></html>`);
      return;
    }
    if (req.url === '/local') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(pageHtml('local'));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(pageHtml('ref'));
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

test('P1-P4 browser upgrades: network log, CDP script search, full-res default visual diff + downscale, scroll filmstrip, and CDP style inspect', { timeout: 120_000 }, async () => {
  const { browserNetworkLogTool, browserSearchScriptsTool } = await import('../server/agents/tools/browser-cdp.js');
  const { browserScrollSequenceTool } = await import('../server/agents/tools/browser-visual.js');
  const { browserInspectTool, browserOpenTool, browserTabsTool, browserVisualDiffTool } = await import('../server/agents/tools/browser.js');
  const ctx = { sessionId: SESSION, webAccess: true };

  // Open reference page in Tab 1
  const openRef = await browserOpenTool({ url: `${baseUrl}/ref` }, ctx);
  assert.equal(openRef.ok, true, openRef.text);
  const tabsAfterRef = await browserTabsTool({}, ctx);
  assert.equal(tabsAfterRef.ok, true);
  const refTabMatch = /\n\s*▶?\s*([^:\s]+):\s+http/.exec(tabsAfterRef.text);
  assert.ok(refTabMatch, `expected tab id in: ${tabsAfterRef.text}`);
  const refTabId = refTabMatch[1];

  // P1a: browser_network_log captures JS & CSS responses stealth-safely
  const netLog = await browserNetworkLogTool({ type: 'script,stylesheet' }, ctx);
  assert.equal(netLog.ok, true, netLog.text);
  assert.match(netLog.text, /\/bundle\.js/);
  assert.match(netLog.text, /\/styles\.css/);

  // P1b: browser_search_scripts finds uGalaxySpread inside /bundle.js via CDP
  const scriptSearch = await browserSearchScriptsTool({ query: 'uGalaxySpread', urlFilter: 'bundle.js' }, ctx);
  assert.equal(scriptSearch.ok, true, scriptSearch.text);
  assert.match(scriptSearch.text, /computeSpiralVertex/);

  // P4: upgraded browser_inspect with selector returns CORS-immune CDP rules, custom props, @keyframes & animations
  const inspectCdp = await browserInspectTool({ selector: '#hero', includeStyles: true }, ctx);
  assert.equal(inspectCdp.ok, true, inspectCdp.text);
  const inspected = JSON.parse(inspectCdp.text) as {
    id: string;
    styles: {
      customProperties: Record<string, string>;
      matchedRules: Array<{ selector: string }>;
      keyframes: Array<{ name: string }>;
      animations: Array<{ name: string }>;
    };
  };
  assert.equal(inspected.id, 'hero');
  assert.equal(inspected.styles.customProperties['--accent-glow'], '#7dd3fc');
  assert.ok(inspected.styles.matchedRules.some((r) => r.selector.includes('#hero')));
  assert.ok(inspected.styles.keyframes.some((kf) => kf.name === 'pulseGlow'));
  assert.ok(inspected.styles.animations.length >= 1);

  // P3: browser_scroll_sequence captures 4-frame filmstrip + --scroll-progress telemetry and restores scrollY
  const filmstrip = await browserScrollSequenceTool({ startY: 0, endY: 1200, steps: 4, settleMs: 30, selector: '#hero' }, ctx);
  assert.equal(filmstrip.ok, true, filmstrip.text);
  assert.equal(filmstrip.images?.length, 1);
  assert.match(filmstrip.text, /--scroll-progress=1\.000/);
  assert.match(filmstrip.text, /restored scrollY=0px/);

  // Open modified local page in Tab 2 (newTab: true) so Tab 1 stays live
  const openLocal = await browserOpenTool({ url: `${baseUrl}/local`, newTab: true }, ctx);
  assert.equal(openLocal.ok, true, openLocal.text);

  // P2a: browser_visual_diff defaults to FULL native resolution side-by-side
  const diffFull = await browserVisualDiffTool({ compareTabId: refTabId, scrollY: 0 }, ctx);
  assert.equal(diffFull.ok, true, diffFull.text);
  assert.match(diffFull.text, /scale=full/);
  assert.match(diffFull.text, /Structural luminance similarity:/);
  assert.equal(diffFull.images?.length, 1);
  const fullDims = pngDimensionsFromDataUrl(diffFull.images![0].dataUrl);
  assert.ok(fullDims.width >= 2000, `default full side-by-side width must be full native (~2566px), got ${fullDims.width}`);

  // P2b: explicit scale:"downscale" shrinks composite panels to <=640px each
  const diffDown = await browserVisualDiffTool({ compareTabId: refTabId, scale: 'downscale' }, ctx);
  assert.equal(diffDown.ok, true, diffDown.text);
  assert.match(diffDown.text, /scale=downscale/);
  assert.equal(diffDown.images?.length, 1);
  const downDims = pngDimensionsFromDataUrl(diffDown.images![0].dataUrl);
  assert.ok(downDims.width <= 1300 && downDims.width < fullDims.width, `downscale width must shrink (${downDims.width} vs ${fullDims.width})`);
});

test('P5-P6 browser upgrades: opt-in WebGL shader/uniform inspector, noscript + cookie-protected asset download, and luminance point-cloud sampler', { timeout: 120_000 }, async () => {
  const { addWorkspace, removeWorkspace, setActiveWorkspace } = await import('../server/agents/workspace.js');
  const { browserInspectWebglTool } = await import('../server/agents/tools/browser-webgl.js');
  const { browserOpenTool, browserSaveImagesTool } = await import('../server/agents/tools/browser.js');

  const wsDir = mkdtempSync(path.join(tmpdir(), 'moriko-p6-assets-'));
  const ws = addWorkspace(wsDir, 'p6-test-ws');
  setActiveWorkspace(ws.id, SESSION);
  const ctx = { sessionId: SESSION, webAccess: true };

  try {
    // P5: opt-in captureWebgl on browser_open captures GLSL shaders, live uniform, STATIC_DRAW buffer, and draw stats
    const openGl = await browserOpenTool({ url: `${baseUrl}/webgl-demo`, newTab: true, captureWebgl: true }, ctx);
    assert.equal(openGl.ok, true, openGl.text);

    const glRes = await browserInspectWebglTool({ reload: false }, ctx);
    assert.equal(glRes.ok, true, glRes.text);
    const glData = JSON.parse(glRes.text) as {
      contexts: Array<{ kind: string; canvasId: string }>;
      shaders: Array<{ type: string; source: string }>;
      uniforms: Array<{ name: string; value: number }>;
      buffers: Array<{ usage: string; byteLength: number; sampleFloats?: number[] }>;
      drawStats: { drawArrays: number; maxCount: number };
    };
    assert.ok(glData.contexts.length >= 1, 'must capture WebGL context');
    assert.equal(glData.contexts[0].canvasId, 'glc');
    assert.ok(glData.shaders.some((s) => s.type === 'VERTEX_SHADER' && s.source.includes('uGalaxyMorph')));
    assert.ok(glData.shaders.some((s) => s.type === 'FRAGMENT_SHADER' && s.source.includes('gl_FragColor')));
    const morphUniform = glData.uniforms.find((u) => u.name === 'uGalaxyMorph');
    assert.ok(morphUniform && Math.abs(morphUniform.value - 0.73) < 0.001, `expected uGalaxyMorph=0.73, got ${JSON.stringify(morphUniform)}`);
    assert.ok(glData.buffers.some((b) => b.usage === 'STATIC_DRAW' && b.byteLength === 24 && (b.sampleFloats?.length ?? 0) === 6));
    assert.ok(glData.drawStats.drawArrays >= 1 && glData.drawStats.maxCount >= 3);

    // P6: browser_save_images finds <noscript> asset, downloads with browser cf_clearance cookie + Referer, and extracts luminance point cloud
    const saveRes = await browserSaveImagesTool(
      { dir: 'extracted', includeHidden: true, samplePoints: 180, minLuminance: 40, sampleTarget: 'secret-poster.svg', sampleOut: 'galaxy-points.json' },
      ctx,
    );
    assert.equal(saveRes.ok, true, saveRes.text);
    assert.match(saveRes.text, /secret-poster\.svg \[noscript\]/);
    assert.match(saveRes.text, /galaxy-points\.json/);
    const savedSvg = path.join(wsDir, 'extracted', 'secret-poster.svg');
    const savedCloud = path.join(wsDir, 'extracted', 'galaxy-points.json');
    assert.ok(existsSync(savedSvg), 'cookie-protected <noscript> asset must be downloaded via page.request.get');
    assert.ok(existsSync(savedCloud), 'luminance point-cloud JSON must be written');
    const cloud = JSON.parse(readFileSync(savedCloud, 'utf8')) as { count: number; totalBrightPixels: number; points: number[][] };
    assert.equal(cloud.count, 180);
    assert.ok(cloud.totalBrightPixels > 100);
    assert.equal(cloud.points[0].length, 6);
  } finally {
    removeWorkspace(ws.id);
    rmSync(wsDir, { recursive: true, force: true });
  }
});
