import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import type { HostDisplayResolution } from './display.js';
import { isTargetClosedError, type BrowserChannel, type StoredBrowserState } from './stealth.js';

type Browser = import('playwright-core').Browser;
type BrowserContext = import('playwright-core').BrowserContext;
type BrowserContextOptions = import('playwright-core').BrowserContextOptions;
type CDPSession = import('playwright-core').CDPSession;
type Page = import('playwright-core').Page;

const NODRIVER_ISOLATED_WORLD_NAME = 'moriko_nodriver_isolated';
const CDP_READY_TIMEOUT_MS = 15_000;
const PROFILE_CLEANUP_RETRIES = 8;
const PROFILE_CLEANUP_DELAY_MS = 180;

export interface NativeChromeDetection {
  found: boolean;
  channel: BrowserChannel | null;
  executablePath: string | null;
  isFallback: boolean;
}

export interface NodriverLaunchResult {
  browser: Browser;
  channel: BrowserChannel;
  fullVersion: string;
  executablePath: string;
  profileDir: string;
  debugPort: number;
  close: () => Promise<void>;
}

interface ExecutableCandidate {
  channel: BrowserChannel;
  path: string;
  isFallback: boolean;
}

function candidateExecutablePaths(): ExecutableCandidate[] {
  const candidates: ExecutableCandidate[] = [];
  const envOverride = (process.env.MORIKO_CHROME_PATH || process.env.CHROME_PATH || '').trim();
  if (envOverride) {
    const lower = envOverride.toLowerCase();
    const channel: BrowserChannel = lower.includes('edge')
      ? 'msedge'
      : lower.includes('chromium')
        ? 'chromium'
        : 'chrome';
    candidates.push({ channel, path: envOverride, isFallback: false });
  }

  if (process.platform === 'win32') {
    const programFiles = process.env.PROGRAMFILES || 'C:\\Program Files';
    const programFilesX86 = process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)';
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');

    candidates.push(
      { channel: 'chrome', path: path.join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'), isFallback: false },
      { channel: 'chrome', path: path.join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'), isFallback: false },
      { channel: 'chrome', path: path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'), isFallback: false },
      { channel: 'msedge', path: path.join(programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), isFallback: true },
      { channel: 'msedge', path: path.join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), isFallback: true },
      { channel: 'msedge', path: path.join(localAppData, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), isFallback: true },
    );
  } else if (process.platform === 'darwin') {
    const home = os.homedir();
    candidates.push(
      { channel: 'chrome', path: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', isFallback: false },
      { channel: 'chrome', path: path.join(home, 'Applications', 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome'), isFallback: false },
      { channel: 'msedge', path: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', isFallback: true },
      { channel: 'chromium', path: '/Applications/Chromium.app/Contents/MacOS/Chromium', isFallback: true },
    );
  } else {
    candidates.push(
      { channel: 'chrome', path: '/usr/bin/google-chrome', isFallback: false },
      { channel: 'chrome', path: '/usr/bin/google-chrome-stable', isFallback: false },
      { channel: 'chrome', path: '/opt/google/chrome/chrome', isFallback: false },
      { channel: 'chrome', path: '/usr/bin/google-chrome-beta', isFallback: false },
      { channel: 'msedge', path: '/usr/bin/microsoft-edge', isFallback: true },
      { channel: 'chromium', path: '/usr/bin/chromium', isFallback: true },
      { channel: 'chromium', path: '/usr/bin/chromium-browser', isFallback: true },
    );
  }

  return candidates;
}

/**
 * Synchronously inspects native OS Chrome/Edge/Chromium installations for
 * diagnostics and launch candidate resolution.
 */
export function detectNativeChromeSync(): NativeChromeDetection {
  const seen = new Set<string>();
  for (const candidate of candidateExecutablePaths()) {
    const normalized = path.normalize(candidate.path);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    try {
      if (fs.existsSync(normalized) && fs.statSync(normalized).isFile()) {
        return {
          found: true,
          channel: candidate.channel,
          executablePath: normalized,
          isFallback: candidate.isFallback,
        };
      }
    } catch {
      // Ignore inaccessible candidate path and continue probing.
    }
  }
  return { found: false, channel: null, executablePath: null, isFallback: true };
}

async function resolveNodriverExecutable(): Promise<{
  executablePath: string;
  channel: BrowserChannel;
  isFallback: boolean;
}> {
  const native = detectNativeChromeSync();
  if (native.found && native.executablePath && native.channel) {
    return {
      executablePath: native.executablePath,
      channel: native.channel,
      isFallback: native.isFallback,
    };
  }

  // Final safe fallback: Playwright's bundled Chromium binary if installed.
  try {
    const imported = await import('playwright-core');
    const pw = (imported as { default?: typeof import('playwright-core') }).default ?? imported;
    const bundled = pw.chromium.executablePath();
    if (bundled && fs.existsSync(bundled)) {
      return { executablePath: bundled, channel: 'chromium', isFallback: true };
    }
  } catch {
    // Fall through to explicit error below.
  }

  throw new Error(
    'Nodriver could not locate Google Chrome (or fallback Edge/Chromium) on this machine. ' +
      'Install Google Chrome or set MORIKO_CHROME_PATH to a Chrome executable.',
  );
}

/**
 * Clean launch flags for Nodriver mode.
 *
 * Nodriver is ALWAYS headed (native Chrome window, never `--headless*`):
 * the engine's whole purpose is a native, automation-flag-free Chrome over a
 * real OS compositor. Deliberately omits Playwright's automation flags (such
 * as --enable-automation) so native Chrome boots with clean defaults and a
 * fresh empty user-data-dir. Renderer/compositor guard flags keep WebRTC
 * tab capture at full frame rate even when the Chrome window sits behind
 * the Moriko Studio window.
 */
export function buildNodriverLaunchArgs(options: {
  userDataDir: string;
  debugPort: number;
  display: HostDisplayResolution;
}): string[] {
  return [
    '--no-first-run',
    '--no-default-browser-check',
    `--user-data-dir=${options.userDataDir}`,
    `--remote-debugging-port=${options.debugPort}`,
    '--auto-accept-this-tab-capture',
    '--disable-infobars',
    `--window-size=${options.display.width},${options.display.height}`,
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    'about:blank',
  ];
}

function allocateFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('Failed to allocate a free local debugging port.')));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function removeDirWithRetry(dir: string): Promise<void> {
  for (let attempt = 0; attempt < PROFILE_CLEANUP_RETRIES; attempt += 1) {
    try {
      if (!fs.existsSync(dir)) return;
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch {
      if (attempt < PROFILE_CLEANUP_RETRIES - 1) {
        await delay(PROFILE_CLEANUP_DELAY_MS * (attempt + 1));
      }
    }
  }
}

interface CdpVersionInfo {
  Browser?: string;
  webSocketDebuggerUrl?: string;
}

async function waitForCdpEndpoint(
  port: number,
  proc: ChildProcess,
  stderrChunks: string[],
): Promise<{ wsUrl: string; fullVersion: string }> {
  const deadline = Date.now() + CDP_READY_TIMEOUT_MS;
  let exited = false;
  let exitCode: number | null = null;
  let exitSignal: NodeJS.Signals | null = null;

  const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
    exited = true;
    exitCode = code;
    exitSignal = signal;
  };
  proc.once('exit', onExit);

  try {
    while (Date.now() < deadline) {
      if (exited) {
        const stderrTail = stderrChunks.join('').trim().slice(-500);
        throw new Error(
          `Native Chrome exited before opening CDP port ${port} (code=${String(exitCode)}, signal=${String(exitSignal)}).` +
            (stderrTail ? ` stderr: ${stderrTail}` : ''),
        );
      }
      try {
        const res = await fetch(`http://127.0.0.1:${port}/json/version`, {
          signal: AbortSignal.timeout(1000),
        });
        if (res.ok) {
          const info = (await res.json()) as CdpVersionInfo;
          if (info.webSocketDebuggerUrl) {
            const rawBrowser = String(info.Browser ?? '');
            const versionMatch = rawBrowser.match(/\/([0-9.]+)/);
            return {
              wsUrl: info.webSocketDebuggerUrl,
              fullVersion: versionMatch ? versionMatch[1] : rawBrowser || 'unknown',
            };
          }
        }
      } catch {
        // Chrome is still starting up.
      }
      await delay(100);
    }
    const stderrTail = stderrChunks.join('').trim().slice(-500);
    throw new Error(
      `Timed out waiting ${CDP_READY_TIMEOUT_MS}ms for native Chrome CDP endpoint on 127.0.0.1:${port}.` +
        (stderrTail ? ` stderr: ${stderrTail}` : ''),
    );
  } finally {
    proc.off('exit', onExit);
  }
}

// ---------------------------------------------------------------------------
// Direct CDP Multiplexed Socket & Flattened Session
// ---------------------------------------------------------------------------

interface PendingCdpCall {
  resolve: (value: Record<string, unknown>) => void;
  reject: (err: Error) => void;
}

class CdpConnection extends EventEmitter {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<number, PendingCdpCall>();
  private sessionEmitters = new Map<string, EventEmitter>();
  private closed = false;

  private constructor(ws: WebSocket) {
    super();
    this.ws = ws;

    ws.on('message', (raw) => {
      let msg: {
        id?: number;
        method?: string;
        params?: Record<string, unknown>;
        result?: Record<string, unknown>;
        error?: { code?: number; message?: string; data?: string };
        sessionId?: string;
      };
      try {
        msg = JSON.parse(raw.toString()) as typeof msg;
      } catch {
        return;
      }

      if (typeof msg.id === 'number') {
        const call = this.pending.get(msg.id);
        if (!call) return;
        this.pending.delete(msg.id);
        if (msg.error) {
          const detail = msg.error.data ? `${msg.error.message} (${msg.error.data})` : msg.error.message;
          call.reject(new Error(detail || `CDP error ${String(msg.error.code ?? '')}`));
        } else {
          call.resolve(msg.result ?? {});
        }
        return;
      }

      if (msg.method) {
        const params = msg.params ?? {};
        if (msg.sessionId) {
          const emitter = this.sessionEmitters.get(msg.sessionId);
          emitter?.emit(msg.method, params);
        }
        this.emit(msg.method, params, msg.sessionId);
      }
    });

    const handleDisconnect = () => {
      if (this.closed) return;
      this.closed = true;
      const err = new Error('Target closed: Browser has been disconnected');
      for (const call of this.pending.values()) {
        call.reject(err);
      }
      this.pending.clear();
      this.sessionEmitters.clear();
      this.emit('disconnected');
    };

    ws.once('close', handleDisconnect);
    ws.once('error', handleDisconnect);
  }

  static async connect(wsUrl: string): Promise<CdpConnection> {
    const ws = new WebSocket(wsUrl, { maxPayload: 256 * 1024 * 1024 });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', (err) => reject(err));
    });
    return new CdpConnection(ws);
  }

  get isOpen(): boolean {
    return !this.closed && this.ws.readyState === WebSocket.OPEN;
  }

  registerSession(sessionId: string): EventEmitter {
    let emitter = this.sessionEmitters.get(sessionId);
    if (!emitter) {
      emitter = new EventEmitter();
      emitter.setMaxListeners(64);
      this.sessionEmitters.set(sessionId, emitter);
    }
    return emitter;
  }

  unregisterSession(sessionId: string): void {
    const emitter = this.sessionEmitters.get(sessionId);
    if (emitter) {
      emitter.removeAllListeners();
      this.sessionEmitters.delete(sessionId);
    }
  }

  send(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
  ): Promise<Record<string, unknown>> {
    if (!this.isOpen) {
      return Promise.reject(new Error(`Target closed: cannot send CDP "${method}" on closed socket.`));
    }
    const id = this.nextId++;
    const payload: Record<string, unknown> = { id, method };
    if (params !== undefined) payload.params = params;
    if (sessionId) payload.sessionId = sessionId;

    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        this.ws.send(JSON.stringify(payload), (err) => {
          if (err) {
            this.pending.delete(id);
            reject(err);
          }
        });
      } catch (err) {
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.ws.close();
    } catch {
      // Ignore close errors on already-closing sockets.
    }
  }
}

class NodriverCdpSession extends EventEmitter {
  private detached = false;
  private bus: EventEmitter;

  constructor(
    private connection: CdpConnection,
    readonly sessionId: string,
  ) {
    super();
    this.setMaxListeners(64);
    this.bus = connection.registerSession(sessionId);
  }

  override on(eventName: string | symbol, listener: (...args: unknown[]) => void): this {
    if (typeof eventName === 'string') {
      this.bus.on(eventName, listener);
    } else {
      super.on(eventName, listener);
    }
    return this;
  }

  override once(eventName: string | symbol, listener: (...args: unknown[]) => void): this {
    if (typeof eventName === 'string') {
      this.bus.once(eventName, listener);
    } else {
      super.once(eventName, listener);
    }
    return this;
  }

  override off(eventName: string | symbol, listener: (...args: unknown[]) => void): this {
    if (typeof eventName === 'string') {
      this.bus.off(eventName, listener);
    } else {
      super.off(eventName, listener);
    }
    return this;
  }

  override removeListener(eventName: string | symbol, listener: (...args: unknown[]) => void): this {
    return this.off(eventName, listener);
  }

  async send(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (this.detached) {
      throw new Error(`Target closed: CDP session ${this.sessionId} is detached.`);
    }
    return this.connection.send(method, params, this.sessionId);
  }

  async detach(): Promise<void> {
    if (this.detached) return;
    this.detached = true;
    this.connection.unregisterSession(this.sessionId);
    if (this.connection.isOpen) {
      await this.connection.send('Target.detachFromTarget', { sessionId: this.sessionId }).catch(() => undefined);
    }
  }
}

// ---------------------------------------------------------------------------
// Glob, Key & Header Helpers
// ---------------------------------------------------------------------------

function globToRegExp(pattern: string | RegExp): RegExp {
  if (pattern instanceof RegExp) return pattern;
  let regex = '^';
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        regex += '.*';
        i += 1;
      } else {
        regex += '[^/]*';
      }
    } else if (ch === '?') {
      regex += '.';
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      regex += `\\${ch}`;
    } else {
      regex += ch;
    }
  }
  regex += '$';
  return new RegExp(regex);
}

interface KeyDescriptor {
  key: string;
  code: string;
  keyCode: number;
  text?: string;
}

const NAMED_KEYS: Record<string, KeyDescriptor> = {
  Enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  Escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  Delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  Space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  ' ': { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  Home: { key: 'Home', code: 'Home', keyCode: 36 },
  End: { key: 'End', code: 'End', keyCode: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
  Insert: { key: 'Insert', code: 'Insert', keyCode: 45 },
  Control: { key: 'Control', code: 'ControlLeft', keyCode: 17 },
  Alt: { key: 'Alt', code: 'AltLeft', keyCode: 18 },
  Shift: { key: 'Shift', code: 'ShiftLeft', keyCode: 16 },
  Meta: { key: 'Meta', code: 'MetaLeft', keyCode: 91 },
};

for (let fn = 1; fn <= 12; fn += 1) {
  NAMED_KEYS[`F${fn}`] = { key: `F${fn}`, code: `F${fn}`, keyCode: 111 + fn };
}

function describeKey(rawKey: string): KeyDescriptor {
  if (NAMED_KEYS[rawKey]) return NAMED_KEYS[rawKey];
  if (rawKey.length === 1) {
    const ch = rawKey;
    const upper = ch.toUpperCase();
    const charCode = ch.charCodeAt(0);
    if (upper >= 'A' && upper <= 'Z') {
      return { key: ch, code: `Key${upper}`, keyCode: upper.charCodeAt(0), text: ch };
    }
    if (ch >= '0' && ch <= '9') {
      return { key: ch, code: `Digit${ch}`, keyCode: charCode, text: ch };
    }
    return { key: ch, code: '', keyCode: charCode, text: ch };
  }
  return { key: rawKey, code: rawKey, keyCode: 0 };
}

function modifierBit(key: string): number {
  if (key === 'Alt') return 1;
  if (key === 'Control') return 2;
  if (key === 'Meta') return 4;
  if (key === 'Shift') return 8;
  return 0;
}

function buttonBit(button: 'left' | 'right' | 'middle'): number {
  if (button === 'right') return 2;
  if (button === 'middle') return 4;
  return 1;
}

const PDF_PAPER_SIZES: Record<string, { width: number; height: number }> = {
  A4: { width: 8.27, height: 11.69 },
  LETTER: { width: 8.5, height: 11 },
  LEGAL: { width: 8.5, height: 14 },
  A3: { width: 11.69, height: 16.54 },
  A5: { width: 5.83, height: 8.27 },
};

function lowerCaseHeaders(raw: Record<string, unknown> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw) return out;
  for (const [k, v] of Object.entries(raw)) {
    if (v !== undefined && v !== null) {
      out[k.toLowerCase()] = String(v);
    }
  }
  return out;
}

function buildEvaluateExpression(fnOrExpr: unknown, arg?: unknown): string {
  if (typeof fnOrExpr === 'string') return fnOrExpr;
  if (typeof fnOrExpr === 'function') {
    const serializedArg = arg === undefined ? '' : JSON.stringify(arg);
    return `(${fnOrExpr.toString()})(${serializedArg})`;
  }
  throw new Error('evaluate() requires a function or JavaScript expression string.');
}

function extractCdpException(res: Record<string, unknown>, fallback: string): Error {
  const details = res.exceptionDetails as
    | { text?: string; exception?: { description?: string; value?: unknown } }
    | undefined;
  const msg =
    details?.exception?.description ||
    (details?.exception?.value !== undefined ? String(details.exception.value) : '') ||
    details?.text ||
    fallback;
  return new Error(msg);
}

// ---------------------------------------------------------------------------
// Route & Frame Types
// ---------------------------------------------------------------------------

interface RouteHandler {
  pattern: string | RegExp;
  matcher: RegExp;
  handler: (route: NodriverRoute) => unknown;
}

interface NodriverRoute {
  request: () => {
    url: () => string;
    method: () => string;
    headers: () => Record<string, string>;
    resourceType: () => string;
    isNavigationRequest: () => boolean;
    frame: () => NodriverFrame;
  };
  abort: (errorCode?: string) => Promise<void>;
  continue: (overrides?: { url?: string; method?: string; headers?: Record<string, string> }) => Promise<void>;
  fulfill: (opts: {
    status?: number;
    contentType?: string;
    headers?: Record<string, string>;
    body?: string | Buffer;
  }) => Promise<void>;
}

interface FrameRecord {
  id: string;
  parentId?: string;
  name: string;
  url: string;
}

interface DownloadTrack {
  guid: string;
  suggestedFilename: string;
  url: string;
  tempFilePath: string;
  done: Promise<void>;
  resolveDone: () => void;
  rejectDone: (err: Error) => void;
}

class NodriverFrame {
  constructor(
    private readonly page: NodriverPage,
    readonly frameId: string,
  ) {}

  url(): string {
    return this.page.getFrameUrl(this.frameId);
  }

  name(): string {
    return this.page.getFrameName(this.frameId);
  }

  async evaluate<T = unknown>(fnOrExpr: unknown, arg?: unknown): Promise<T> {
    return this.page.evaluateInFrameMainWorld<T>(this.frameId, fnOrExpr, arg);
  }
}

class NodriverLocator {
  constructor(
    private readonly page: NodriverPage,
    private readonly selector: string,
    private readonly index: number | null = null,
    private readonly frameSelector: string | null = null,
    private readonly visibleOnly: boolean = false,
  ) {}

  first(): NodriverLocator {
    return new NodriverLocator(this.page, this.selector, 0, this.frameSelector, this.visibleOnly);
  }

  nth(index: number): NodriverLocator {
    return new NodriverLocator(this.page, this.selector, Math.max(0, index), this.frameSelector, this.visibleOnly);
  }

  locator(subSelector: string): NodriverLocator {
    const trimmed = subSelector.trim();
    if (trimmed === 'visible=true' || trimmed === ':visible') {
      return new NodriverLocator(this.page, this.selector, this.index, this.frameSelector, true);
    }
    return new NodriverLocator(this.page, `${this.selector} ${trimmed}`, null, this.frameSelector, this.visibleOnly);
  }

  private async resolveFrameContext(): Promise<{ frameId: string; offsetX: number; offsetY: number }> {
    if (!this.frameSelector) {
      return { frameId: this.page.getMainFrameId(), offsetX: 0, offsetY: 0 };
    }
    return this.page.resolveFrameBySelector(this.frameSelector);
  }

  private querySnippet(body: string): string {
    const idxExpr = this.index === null ? '0' : String(this.index);
    return `((sel, idx, visOnly) => {
      let all = Array.from(document.querySelectorAll(sel));
      if (visOnly) {
        all = all.filter((node) => {
          const st = getComputedStyle(node);
          const r = node.getBoundingClientRect();
          return st.display !== 'none' && st.visibility !== 'hidden' && Number(st.opacity || '1') > 0 && (r.width > 0 || r.height > 0);
        });
      }
      const el = all[idx] || null;
      ${body}
    })(${JSON.stringify(this.selector)}, ${idxExpr}, ${JSON.stringify(this.visibleOnly)})`;
  }

  async count(): Promise<number> {
    const { frameId } = await this.resolveFrameContext();
    const res = await this.page.evalIsolated<number>(
      `((sel, visOnly) => {
        let all = Array.from(document.querySelectorAll(sel));
        if (visOnly) {
          all = all.filter((node) => {
            const st = getComputedStyle(node);
            const r = node.getBoundingClientRect();
            return st.display !== 'none' && st.visibility !== 'hidden' && Number(st.opacity || '1') > 0 && (r.width > 0 || r.height > 0);
          });
        }
        return all.length;
      })(${JSON.stringify(this.selector)}, ${JSON.stringify(this.visibleOnly)})`,
      frameId,
    );
    return typeof res === 'number' ? res : 0;
  }

  async waitFor(options?: { state?: 'attached' | 'detached' | 'hidden' | 'visible'; timeout?: number }): Promise<void> {
    const state = options?.state ?? 'visible';
    const timeoutMs = options?.timeout ?? 30_000;
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      if (this.page.isClosed()) {
        throw new Error('Target page has been closed while waiting for locator.');
      }
      try {
        const { frameId } = await this.resolveFrameContext();
        const status = await this.page.evalIsolated<{ exists: boolean; visible: boolean }>(
          this.querySnippet(`
            if (!el) return { exists: false, visible: false };
            const style = getComputedStyle(el);
            const r = el.getBoundingClientRect();
            const visible = style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity || '1') > 0 && (r.width > 0 || r.height > 0);
            return { exists: true, visible };
          `),
          frameId,
        );
        if (state === 'attached' && status.exists) return;
        if (state === 'detached' && !status.exists) return;
        if (state === 'visible' && status.exists && status.visible) return;
        if (state === 'hidden' && (!status.exists || !status.visible)) return;
      } catch {
        // Frame may still be navigating; keep polling until timeout.
      }
      await delay(75);
    }
    throw new Error(`Timed out after ${timeoutMs}ms waiting for selector "${this.selector}" to be ${state}.`);
  }

  async scrollIntoViewIfNeeded(options?: { timeout?: number }): Promise<void> {
    await this.waitFor({ state: 'attached', timeout: options?.timeout ?? 10_000 });
    const { frameId } = await this.resolveFrameContext();
    await this.page.evalIsolated(
      this.querySnippet(`
        if (!el) throw new Error('Element not found for scrollIntoViewIfNeeded');
        el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        return true;
      `),
      frameId,
    );
  }

  async boundingBox(options?: { timeout?: number }): Promise<{ x: number; y: number; width: number; height: number } | null> {
    await this.waitFor({ state: 'attached', timeout: options?.timeout ?? 5_000 }).catch(() => undefined);
    const { frameId, offsetX, offsetY } = await this.resolveFrameContext();
    const rect = await this.page.evalIsolated<{ x: number; y: number; width: number; height: number } | null>(
      this.querySnippet(`
        if (!el) return null;
        const r = el.getBoundingClientRect();
        if (r.width === 0 && r.height === 0) return null;
        return { x: r.x, y: r.y, width: r.width, height: r.height };
      `),
      frameId,
    );
    if (!rect) return null;
    return {
      x: rect.x + offsetX,
      y: rect.y + offsetY,
      width: rect.width,
      height: rect.height,
    };
  }

  async click(options?: {
    button?: 'left' | 'right' | 'middle';
    clickCount?: number;
    delay?: number;
    timeout?: number;
  }): Promise<void> {
    const timeout = options?.timeout ?? 15_000;
    await this.waitFor({ state: 'visible', timeout });
    await this.scrollIntoViewIfNeeded({ timeout });
    const box = await this.boundingBox({ timeout });
    if (!box) {
      throw new Error(`Element "${this.selector}" has no visible bounding box to click.`);
    }
    const cx = box.x + box.width / 2;
    const cy = box.y + box.height / 2;
    await this.page.mouse.click(cx, cy, {
      button: options?.button ?? 'left',
      clickCount: options?.clickCount ?? 1,
      delay: options?.delay ?? 0,
    });
  }

  async hover(options?: { timeout?: number }): Promise<void> {
    const timeout = options?.timeout ?? 10_000;
    await this.waitFor({ state: 'visible', timeout });
    await this.scrollIntoViewIfNeeded({ timeout });
    const box = await this.boundingBox({ timeout });
    if (!box) {
      throw new Error(`Element "${this.selector}" has no visible bounding box to hover.`);
    }
    await this.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 1 });
  }

  async screenshot(options?: { type?: 'png' | 'jpeg'; quality?: number; timeout?: number }): Promise<Buffer> {
    const timeout = options?.timeout ?? 10_000;
    await this.waitFor({ state: 'visible', timeout });
    await this.scrollIntoViewIfNeeded({ timeout });
    const box = await this.boundingBox({ timeout });
    if (!box || box.width <= 0 || box.height <= 0) {
      throw new Error(`Element "${this.selector}" is not visible for screenshot.`);
    }
    return this.page.screenshot({
      type: options?.type ?? 'png',
      quality: options?.quality,
      timeout,
      clip: { x: Math.max(0, box.x), y: Math.max(0, box.y), width: box.width, height: box.height },
    });
  }

  async innerText(options?: { timeout?: number }): Promise<string> {
    await this.waitFor({ state: 'attached', timeout: options?.timeout ?? 15_000 });
    const { frameId } = await this.resolveFrameContext();
    const res = await this.page.evalIsolated<string>(
      this.querySnippet(`return el ? String(el.innerText ?? el.textContent ?? '') : '';`),
      frameId,
    );
    return typeof res === 'string' ? res : '';
  }

  async evaluate<T = unknown>(fn: (...args: unknown[]) => unknown, arg?: unknown): Promise<T> {
    const { frameId } = await this.resolveFrameContext();
    const idxExpr = this.index === null ? '0' : String(this.index);
    const serializedArg = arg === undefined ? 'undefined' : JSON.stringify(arg);
    return this.page.evaluateInFrameMainWorld<T>(
      frameId,
      `((sel, idx, arg) => {
        const el = document.querySelectorAll(sel)[idx] || null;
        if (!el) throw new Error('Locator element not found: ' + sel);
        return (${fn.toString()})(el, arg);
      })(${JSON.stringify(this.selector)}, ${idxExpr}, ${serializedArg})`,
    );
  }
}

class NodriverFrameLocator {
  constructor(
    private readonly page: NodriverPage,
    private readonly frameSelector: string,
  ) {}

  locator(selector: string): NodriverLocator {
    return new NodriverLocator(this.page, selector, null, this.frameSelector);
  }
}

// ---------------------------------------------------------------------------
// Direct-CDP NodriverPage (Isolated-World Helpers, Zero Main-World Pollution)
// ---------------------------------------------------------------------------

class NodriverPage extends EventEmitter {
  private closed = false;
  private viewport: { width: number; height: number } | null;
  private mainFrameId = '';
  private framesMap = new Map<string, FrameRecord>();
  private frameWrappers = new Map<string, NodriverFrame>();
  private isolatedContexts = new Map<string, number>();
  private routes: RouteHandler[] = [];
  private fetchEnabled = false;
  private domEnabled = false;
  private requestMap = new Map<
    string,
    { url: string; method: string; resourceType: string; isNavigation: boolean; frameId: string }
  >();
  private inFlightRequests = new Set<string>();
  private lifecycleState = new Set<string>(['commit', 'domcontentloaded', 'load']);

  private mouseX = 0;
  private mouseY = 0;
  private pressedButtons = 0;
  private activeModifiers = 0;

  readonly mouse: {
    move: (x: number, y: number, opts?: { steps?: number }) => Promise<void>;
    down: (opts?: { button?: 'left' | 'right' | 'middle'; clickCount?: number }) => Promise<void>;
    up: (opts?: { button?: 'left' | 'right' | 'middle'; clickCount?: number }) => Promise<void>;
    click: (
      x: number,
      y: number,
      opts?: { button?: 'left' | 'right' | 'middle'; clickCount?: number; delay?: number },
    ) => Promise<void>;
    wheel: (deltaX: number, deltaY: number) => Promise<void>;
  };

  readonly keyboard: {
    insertText: (text: string) => Promise<void>;
    type: (text: string, opts?: { delay?: number }) => Promise<void>;
    press: (chord: string, opts?: { delay?: number }) => Promise<void>;
    down: (key: string) => Promise<void>;
    up: (key: string) => Promise<void>;
  };

  readonly touchscreen: {
    tap: (x: number, y: number) => Promise<void>;
  };

  readonly request: {
    get: (
      url: string,
      opts?: { headers?: Record<string, string>; timeout?: number },
    ) => Promise<{
      ok: () => boolean;
      status: () => number;
      headers: () => Record<string, string>;
      body: () => Promise<Buffer>;
    }>;
  };

  constructor(
    private readonly ctx: NodriverContext,
    readonly targetId: string,
    readonly cdp: NodriverCdpSession,
    initialViewport: { width: number; height: number } | null,
  ) {
    super();
    this.setMaxListeners(64);
    this.viewport = initialViewport ? { ...initialViewport } : null;

    this.mouse = {
      move: async (x: number, y: number, opts?: { steps?: number }) => {
        const steps = Math.max(1, Math.round(opts?.steps ?? 1));
        const startX = this.mouseX;
        const startY = this.mouseY;
        for (let i = 1; i <= steps; i += 1) {
          const ix = startX + ((x - startX) * i) / steps;
          const iy = startY + ((y - startY) * i) / steps;
          this.mouseX = ix;
          this.mouseY = iy;
          await this.cdp.send('Input.dispatchMouseEvent', {
            type: 'mouseMoved',
            x: ix,
            y: iy,
            buttons: this.pressedButtons,
            modifiers: this.activeModifiers,
            pointerType: 'mouse',
          });
        }
      },
      down: async (opts?: { button?: 'left' | 'right' | 'middle'; clickCount?: number }) => {
        const button = opts?.button ?? 'left';
        this.pressedButtons |= buttonBit(button);
        await this.cdp.send('Input.dispatchMouseEvent', {
          type: 'mousePressed',
          x: this.mouseX,
          y: this.mouseY,
          button,
          buttons: this.pressedButtons,
          clickCount: opts?.clickCount ?? 1,
          modifiers: this.activeModifiers,
          pointerType: 'mouse',
        });
      },
      up: async (opts?: { button?: 'left' | 'right' | 'middle'; clickCount?: number }) => {
        const button = opts?.button ?? 'left';
        this.pressedButtons &= ~buttonBit(button);
        await this.cdp.send('Input.dispatchMouseEvent', {
          type: 'mouseReleased',
          x: this.mouseX,
          y: this.mouseY,
          button,
          buttons: this.pressedButtons,
          clickCount: opts?.clickCount ?? 1,
          modifiers: this.activeModifiers,
          pointerType: 'mouse',
        });
      },
      click: async (
        x: number,
        y: number,
        opts?: { button?: 'left' | 'right' | 'middle'; clickCount?: number; delay?: number },
      ) => {
        const button = opts?.button ?? 'left';
        const clickCount = Math.max(1, opts?.clickCount ?? 1);
        const holdDelayMs = Math.max(0, opts?.delay ?? 0);
        await this.mouse.move(x, y, { steps: 1 });
        for (let c = 1; c <= clickCount; c += 1) {
          await this.mouse.down({ button, clickCount: c });
          if (holdDelayMs > 0) await delay(holdDelayMs);
          await this.mouse.up({ button, clickCount: c });
        }
      },
      wheel: async (deltaX: number, deltaY: number) => {
        await this.cdp.send('Input.dispatchMouseEvent', {
          type: 'mouseWheel',
          x: this.mouseX,
          y: this.mouseY,
          deltaX,
          deltaY,
          modifiers: this.activeModifiers,
          pointerType: 'mouse',
        });
      },
    };

    this.keyboard = {
      insertText: async (text: string) => {
        if (!text) return;
        await this.cdp.send('Input.insertText', { text });
      },
      type: async (text: string, opts?: { delay?: number }) => {
        const delayMs = Math.max(0, opts?.delay ?? 0);
        if (delayMs === 0) {
          await this.cdp.send('Input.insertText', { text });
          return;
        }
        for (const ch of text) {
          await this.keyboard.press(ch);
          await delay(delayMs);
        }
      },
      down: async (rawKey: string) => {
        const desc = describeKey(rawKey);
        this.activeModifiers |= modifierBit(desc.key);
        await this.cdp.send('Input.dispatchKeyEvent', {
          type: desc.text ? 'keyDown' : 'rawKeyDown',
          key: desc.key,
          code: desc.code,
          windowsVirtualKeyCode: desc.keyCode,
          nativeVirtualKeyCode: desc.keyCode,
          modifiers: this.activeModifiers,
          ...(desc.text ? { text: desc.text, unmodifiedText: desc.text } : {}),
        });
      },
      up: async (rawKey: string) => {
        const desc = describeKey(rawKey);
        this.activeModifiers &= ~modifierBit(desc.key);
        await this.cdp.send('Input.dispatchKeyEvent', {
          type: 'keyUp',
          key: desc.key,
          code: desc.code,
          windowsVirtualKeyCode: desc.keyCode,
          nativeVirtualKeyCode: desc.keyCode,
          modifiers: this.activeModifiers,
        });
      },
      press: async (chord: string, opts?: { delay?: number }) => {
        const parts = chord.split('+').filter(Boolean);
        const mainKey = parts.pop() ?? chord;
        const mods = parts;
        for (const mod of mods) {
          await this.keyboard.down(mod);
        }
        try {
          await this.keyboard.down(mainKey);
          if (opts?.delay && opts.delay > 0) await delay(opts.delay);
          await this.keyboard.up(mainKey);
        } finally {
          for (let i = mods.length - 1; i >= 0; i -= 1) {
            await this.keyboard.up(mods[i]);
          }
        }
      },
    };

    this.touchscreen = {
      tap: async (x: number, y: number) => {
        const touchPoints = [{ x: Math.round(x), y: Math.round(y), id: 1 }];
        await this.cdp.send('Input.dispatchTouchEvent', {
          type: 'touchStart',
          touchPoints,
          modifiers: this.activeModifiers,
        });
        await this.cdp.send('Input.dispatchTouchEvent', {
          type: 'touchEnd',
          touchPoints: [],
          modifiers: this.activeModifiers,
        });
      },
    };

    this.request = {
      get: async (url: string, opts?: { headers?: Record<string, string>; timeout?: number }) => {
        const cookies = await this.ctx.cookies([url]);
        const headers: Record<string, string> = { ...(opts?.headers ?? {}) };
        if (cookies.length > 0 && !Object.keys(headers).some((k) => k.toLowerCase() === 'cookie')) {
          headers.Cookie = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
        }
        const res = await fetch(url, {
          method: 'GET',
          headers,
          signal: opts?.timeout ? AbortSignal.timeout(opts.timeout) : undefined,
        });
        const buf = Buffer.from(await res.arrayBuffer());
        const headerRecord: Record<string, string> = {};
        res.headers.forEach((value, key) => {
          headerRecord[key.toLowerCase()] = value;
        });
        return {
          ok: () => res.ok,
          status: () => res.status,
          headers: () => headerRecord,
          body: async () => buf,
        };
      },
    };
  }

  async init(): Promise<void> {
    this.wireCdpEvents();

    await this.cdp.send('Page.enable');
    await this.cdp.send('Page.setLifecycleEventsEnabled', { enabled: true }).catch(() => undefined);
    await this.cdp.send('Network.enable');
    await this.cdp.send('Log.enable').catch(() => undefined);
    await this.cdp.send('Page.setInterceptFileChooserDialog', { enabled: true }).catch(() => undefined);

    // NOTE: Target.setAutoAttach is deliberately NOT used. Auto-attaching with
    // waitForDebuggerOnStart freezes every out-of-process (cross-origin)
    // iframe at birth and attaches CDP debugger sessions to third-party
    // frames. Cross-origin iframes must run completely free: clicks and
    // coordinates dispatched through Input.dispatchMouseEvent on the
    // top-level page target reach iframe elements natively via the
    // compositor, with no debugger session inside the OOPIF.

    const { frameTree } = (await this.cdp.send('Page.getFrameTree')) as {
      frameTree?: {
        frame?: { id: string; url?: string; name?: string };
        childFrames?: Array<{ frame?: { id: string; parentId?: string; url?: string; name?: string } }>;
      };
    };
    if (frameTree?.frame?.id) {
      this.mainFrameId = frameTree.frame.id;
      this.upsertFrame({
        id: frameTree.frame.id,
        name: frameTree.frame.name ?? '',
        url: frameTree.frame.url ?? 'about:blank',
      });
    }

    if (this.viewport) {
      await this.applyWindowViewportSize(this.viewport);
    }

    for (const script of this.ctx.getInitScripts()) {
      await this.addInitScript(script).catch(() => undefined);
    }

    await this.syncFetchInterception();
  }

  private wireCdpEvents(): void {
    this.cdp.on('Page.frameAttached', (raw) => {
      const evt = raw as { frameId?: string; parentFrameId?: string };
      if (!evt.frameId) return;
      const existing = this.framesMap.get(evt.frameId);
      this.upsertFrame({
        id: evt.frameId,
        parentId: evt.parentFrameId,
        name: existing?.name ?? '',
        url: existing?.url ?? 'about:blank',
      });
    });

    this.cdp.on('Page.frameNavigated', (raw) => {
      const evt = raw as { frame?: { id: string; parentId?: string; url?: string; name?: string } };
      const f = evt.frame;
      if (!f?.id) return;
      this.isolatedContexts.delete(f.id);
      this.upsertFrame({
        id: f.id,
        parentId: f.parentId,
        name: f.name ?? '',
        url: f.url ?? 'about:blank',
      });
      if (f.id === this.mainFrameId) {
        this.lifecycleState.add('commit');
      }
      this.emit('framenavigated', this.getOrCreateFrameWrapper(f.id));
    });

    this.cdp.on('Page.navigatedWithinDocument', (raw) => {
      const evt = raw as { frameId?: string; url?: string };
      if (!evt.frameId || !evt.url) return;
      const existing = this.framesMap.get(evt.frameId);
      if (existing) {
        existing.url = evt.url;
        this.emit('framenavigated', this.getOrCreateFrameWrapper(evt.frameId));
      }
    });

    this.cdp.on('Page.frameDetached', (raw) => {
      const evt = raw as { frameId?: string; reason?: string };
      if (!evt.frameId) return;
      // Chromium fires Page.frameDetached with reason="swap" when promoting a
      // cross-origin iframe into an out-of-process iframe (OOPIF) target.
      if (evt.reason === 'swap') {
        this.isolatedContexts.delete(evt.frameId);
        return;
      }
      this.isolatedContexts.delete(evt.frameId);
      this.framesMap.delete(evt.frameId);
      this.frameWrappers.delete(evt.frameId);
    });

    this.cdp.on('Page.domContentEventFired', () => {
      this.lifecycleState.add('commit');
      this.lifecycleState.add('domcontentloaded');
      this.emit('domcontentloaded');
    });

    this.cdp.on('Page.loadEventFired', () => {
      this.lifecycleState.add('commit');
      this.lifecycleState.add('domcontentloaded');
      this.lifecycleState.add('load');
      this.emit('load');
    });

    this.cdp.on('Page.lifecycleEvent', (raw) => {
      const evt = raw as { frameId?: string; name?: string };
      if (evt.frameId !== this.mainFrameId || !evt.name) return;
      if (evt.name === 'commit') this.lifecycleState.add('commit');
      else if (evt.name === 'DOMContentLoaded') this.lifecycleState.add('domcontentloaded');
      else if (evt.name === 'load') this.lifecycleState.add('load');
      else if (evt.name === 'networkIdle' || evt.name === 'networkAlmostIdle') {
        this.lifecycleState.add('networkidle');
      }
    });

    this.cdp.on('Network.requestWillBeSent', (raw) => {
      const evt = raw as {
        requestId?: string;
        frameId?: string;
        type?: string;
        request?: { url?: string; method?: string };
        documentURL?: string;
      };
      if (!evt.requestId || !evt.request?.url) return;
      const frameId = evt.frameId ?? this.mainFrameId;
      const resourceType = (evt.type ?? 'other').toLowerCase();
      const isNavigation = resourceType === 'document' && evt.request.url === evt.documentURL;
      const rec = {
        url: evt.request.url,
        method: evt.request.method ?? 'GET',
        resourceType,
        isNavigation,
        frameId,
      };
      this.requestMap.set(evt.requestId, rec);
      this.inFlightRequests.add(evt.requestId);
      this.emit('request', {
        url: () => rec.url,
        method: () => rec.method,
        resourceType: () => rec.resourceType,
        isNavigationRequest: () => rec.isNavigation,
        frame: () => this.getOrCreateFrameWrapper(rec.frameId),
      });
    });

    this.cdp.on('Network.responseReceived', (raw) => {
      const evt = raw as {
        requestId?: string;
        type?: string;
        response?: { url?: string; status?: number; headers?: Record<string, unknown> };
      };
      if (!evt.requestId || !evt.response) return;
      const req = this.requestMap.get(evt.requestId) ?? {
        url: evt.response.url ?? '',
        method: 'GET',
        resourceType: (evt.type ?? 'other').toLowerCase(),
        isNavigation: false,
        frameId: this.mainFrameId,
      };
      const headers = lowerCaseHeaders(evt.response.headers);
      const status = typeof evt.response.status === 'number' ? evt.response.status : 0;
      const url = evt.response.url ?? req.url;
      this.emit('response', {
        status: () => status,
        url: () => url,
        headers: () => headers,
        request: () => ({
          url: () => req.url,
          method: () => req.method,
          resourceType: () => req.resourceType,
        }),
      });
    });

    const clearInFlight = (raw: unknown) => {
      const evt = raw as { requestId?: string };
      if (!evt.requestId) return;
      this.inFlightRequests.delete(evt.requestId);
      if (this.requestMap.size > 600) {
        const firstKey = this.requestMap.keys().next().value as string | undefined;
        if (firstKey) this.requestMap.delete(firstKey);
      }
    };
    this.cdp.on('Network.loadingFinished', clearInFlight);
    this.cdp.on('Network.loadingFailed', clearInFlight);

    this.cdp.on('Log.entryAdded', (raw) => {
      const entry = (raw as { entry?: { level?: string; text?: string } }).entry;
      if (!entry?.text) return;
      const type = entry.level === 'warning' ? 'warning' : entry.level === 'error' ? 'error' : 'log';
      this.emit('console', {
        type: () => type,
        text: () => String(entry.text ?? ''),
      });
    });

    this.cdp.on('Page.javascriptDialogOpening', (raw) => {
      const evt = raw as { type?: string; message?: string; defaultPrompt?: string };
      const dialog = {
        type: () => String(evt.type ?? 'alert'),
        message: () => String(evt.message ?? ''),
        defaultValue: () => String(evt.defaultPrompt ?? ''),
        accept: async (promptText?: string) => {
          await this.cdp.send('Page.handleJavaScriptDialog', {
            accept: true,
            ...(promptText !== undefined ? { promptText } : {}),
          });
        },
        dismiss: async () => {
          await this.cdp.send('Page.handleJavaScriptDialog', { accept: false });
        },
      };
      if (this.listenerCount('dialog') > 0) {
        this.emit('dialog', dialog);
      } else {
        void dialog.dismiss().catch(() => undefined);
      }
    });

    this.cdp.on('Page.fileChooserOpened', (raw) => {
      const evt = raw as { mode?: string; backendNodeId?: number };
      const multiple = evt.mode === 'selectMultiple';
      const backendNodeId = evt.backendNodeId;
      const chooser = {
        isMultiple: () => multiple,
        setFiles: async (
          files:
            | string
            | string[]
            | Array<{ name: string; mimeType?: string; buffer: Buffer }>,
        ) => {
          if (typeof backendNodeId !== 'number') return;
          const resolved = this.materializeUploadPaths(files);
          await this.ensureDomEnabled();
          await this.cdp.send('DOM.setFileInputFiles', { backendNodeId, files: resolved });
        },
      };
      this.emit('filechooser', chooser);
    });

    // NOTE: No Target.attachedToTarget / Target.detachedFromTarget /
    // Target.targetInfoChanged handlers here on purpose — Nodriver never
    // attaches CDP sessions to child targets (cross-origin OOPIF iframes run
    // free; no debugger freezing, no Page.enable / Fetch.enable inside them).

    this.cdp.on('Fetch.requestPaused', (raw) => {
      void this.handleFetchPaused(this.cdp, raw as Record<string, unknown>);
    });
  }

  private materializeUploadPaths(
    files: string | string[] | Array<{ name: string; mimeType?: string; buffer: Buffer }>,
  ): string[] {
    if (typeof files === 'string') return [files];
    if (!Array.isArray(files) || files.length === 0) return [];
    const out: string[] = [];
    for (const item of files) {
      if (typeof item === 'string') {
        out.push(item);
      } else if (item && typeof item === 'object' && Buffer.isBuffer(item.buffer)) {
        const safeName = (item.name || 'upload.bin').replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 120) || 'upload.bin';
        const uploadDir = path.join(this.ctx.tempWorkDir, 'uploads');
        fs.mkdirSync(uploadDir, { recursive: true });
        const target = path.join(uploadDir, `${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${safeName}`);
        fs.writeFileSync(target, item.buffer);
        out.push(target);
      }
    }
    return out;
  }

  private upsertFrame(rec: FrameRecord): void {
    this.framesMap.set(rec.id, rec);
  }

  private getOrCreateFrameWrapper(frameId: string): NodriverFrame {
    let frame = this.frameWrappers.get(frameId);
    if (!frame) {
      frame = new NodriverFrame(this, frameId);
      this.frameWrappers.set(frameId, frame);
    }
    return frame;
  }

  private async ensureDomEnabled(): Promise<void> {
    if (this.domEnabled) return;
    await this.cdp.send('DOM.enable');
    this.domEnabled = true;
  }

  private hasActiveRoutes(): boolean {
    return this.routes.length > 0 || this.ctx.getRoutes().length > 0;
  }

  async syncFetchInterception(): Promise<void> {
    if (this.closed) return;
    const want = this.hasActiveRoutes();
    if (want && !this.fetchEnabled) {
      await this.cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] }).catch(() => undefined);
      this.fetchEnabled = true;
    } else if (!want && this.fetchEnabled) {
      await this.cdp.send('Fetch.disable').catch(() => undefined);
      this.fetchEnabled = false;
    }
  }

  private async handleFetchPaused(session: NodriverCdpSession, evt: Record<string, unknown>): Promise<void> {
    const requestId = typeof evt.requestId === 'string' ? evt.requestId : '';
    if (!requestId) return;
    const req = (evt.request ?? {}) as { url?: string; method?: string; headers?: Record<string, unknown> };
    const url = req.url ?? '';
    const method = req.method ?? 'GET';
    const headers = lowerCaseHeaders(req.headers);
    const resourceType = String(evt.resourceType ?? 'other').toLowerCase();
    const frameId = typeof evt.frameId === 'string' && evt.frameId ? evt.frameId : this.mainFrameId;
    const networkId = typeof evt.networkId === 'string' ? evt.networkId : '';
    const isNavigation = resourceType === 'document' || Boolean(networkId && this.requestMap.get(networkId)?.isNavigation);

    const allRoutes = [...this.routes, ...this.ctx.getRoutes()];
    let matched: RouteHandler | undefined;
    for (let i = allRoutes.length - 1; i >= 0; i -= 1) {
      if (allRoutes[i].matcher.test(url)) {
        matched = allRoutes[i];
        break;
      }
    }

    if (!matched) {
      await session.send('Fetch.continueRequest', { requestId }).catch(() => undefined);
      return;
    }

    let settled = false;
    const route: NodriverRoute = {
      request: () => ({
        url: () => url,
        method: () => method,
        headers: () => headers,
        resourceType: () => resourceType,
        isNavigationRequest: () => isNavigation,
        frame: () => this.getOrCreateFrameWrapper(frameId),
      }),
      abort: async () => {
        if (settled) return;
        settled = true;
        await session.send('Fetch.failRequest', { requestId, errorReason: 'Failed' }).catch(() => undefined);
      },
      continue: async (overrides) => {
        if (settled) return;
        settled = true;
        const params: Record<string, unknown> = { requestId };
        if (overrides?.url) params.url = overrides.url;
        if (overrides?.method) params.method = overrides.method;
        if (overrides?.headers) {
          params.headers = Object.entries(overrides.headers).map(([name, value]) => ({ name, value }));
        }
        await session.send('Fetch.continueRequest', params).catch(() => undefined);
      },
      fulfill: async (opts) => {
        if (settled) return;
        settled = true;
        const responseHeaders: Array<{ name: string; value: string }> = [];
        let hasContentType = false;
        for (const [name, value] of Object.entries(opts.headers ?? {})) {
          if (name.toLowerCase() === 'content-type') hasContentType = true;
          responseHeaders.push({ name, value });
        }
        if (opts.contentType && !hasContentType) {
          responseHeaders.push({ name: 'Content-Type', value: opts.contentType });
        }
        const rawBody = opts.body ?? '';
        const bodyBase64 = Buffer.isBuffer(rawBody)
          ? rawBody.toString('base64')
          : Buffer.from(String(rawBody), 'utf8').toString('base64');
        await session
          .send('Fetch.fulfillRequest', {
            requestId,
            responseCode: opts.status ?? 200,
            responseHeaders,
            body: bodyBase64,
          })
          .catch(() => undefined);
      },
    };

    try {
      await matched.handler(route);
    } catch {
      // Fall through to continueRequest if route handler threw before settling.
    }
    if (!settled) {
      await session.send('Fetch.continueRequest', { requestId }).catch(() => undefined);
    }
  }

  getMainFrameId(): string {
    return this.mainFrameId;
  }

  getFrameUrl(frameId: string): string {
    return this.framesMap.get(frameId)?.url ?? 'about:blank';
  }

  getFrameName(frameId: string): string {
    return this.framesMap.get(frameId)?.name ?? '';
  }

  /**
   * Executes internal Nodriver helper scripts strictly inside a dedicated
   * CDP Isolated World so the target page's Main World stays untouched.
   */
  async evalIsolated<T = unknown>(expression: string, frameId = this.mainFrameId): Promise<T> {
    if (this.closed) throw new Error('Target page has been closed.');
    const targetFrameId = frameId || this.mainFrameId;

    const run = async (): Promise<T> => {
      let contextId = this.isolatedContexts.get(targetFrameId);
      if (contextId === undefined) {
        const created = (await this.cdp.send('Page.createIsolatedWorld', {
          frameId: targetFrameId,
          worldName: NODRIVER_ISOLATED_WORLD_NAME,
        })) as { executionContextId?: number };
        if (typeof created.executionContextId !== 'number') {
          throw new Error(`Failed to create isolated world for frame "${targetFrameId}".`);
        }
        contextId = created.executionContextId;
        this.isolatedContexts.set(targetFrameId, contextId);
      }

      const res = await this.cdp.send('Runtime.evaluate', {
        contextId,
        expression,
        awaitPromise: true,
        returnByValue: true,
      });
      if (res.exceptionDetails) {
        throw extractCdpException(res, 'Isolated world evaluation failed');
      }
      const resultObj = res.result as { value?: T } | undefined;
      return (resultObj?.value ?? undefined) as T;
    };

    try {
      return await run();
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (/Cannot find context with specified id|Execution context was destroyed/i.test(msg) && !this.closed) {
        this.isolatedContexts.delete(targetFrameId);
        return run();
      }
      throw error;
    }
  }

  async evaluateInFrameMainWorld<T = unknown>(frameId: string, fnOrExpr: unknown, arg?: unknown): Promise<T> {
    if (this.closed) throw new Error('Target page has been closed.');
    const expression = buildEvaluateExpression(fnOrExpr, arg);

    // Main frame: evaluate directly on the page's own CDP session.
    if (!frameId || frameId === this.mainFrameId) {
      const res = await this.cdp.send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
      });
      if (res.exceptionDetails) {
        throw extractCdpException(res, 'Frame evaluation failed');
      }
      return ((res.result as { value?: T } | undefined)?.value ?? undefined) as T;
    }

    // Same-origin child frame: resolve iframe owner element and evaluate in its contentWindow main world.
    await this.ensureDomEnabled();
    const owner = (await this.cdp.send('DOM.getFrameOwner', { frameId })) as { backendNodeId?: number };
    if (typeof owner.backendNodeId !== 'number') {
      throw new Error(`Could not resolve frame owner for frame "${frameId}".`);
    }
    const resolved = (await this.cdp.send('DOM.resolveNode', { backendNodeId: owner.backendNodeId })) as {
      object?: { objectId?: string };
    };
    const objectId = resolved.object?.objectId;
    if (!objectId) {
      throw new Error(`Frame owner element for "${frameId}" has no remote object.`);
    }
    try {
      const res = await this.cdp.send('Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: `function(expr) {
          if (!this || !this.contentWindow) throw new Error('Iframe has no accessible contentWindow');
          return this.contentWindow.eval(expr);
        }`,
        arguments: [{ value: expression }],
        awaitPromise: true,
        returnByValue: true,
      });
      if (res.exceptionDetails) {
        throw extractCdpException(res, 'Same-origin iframe evaluation failed');
      }
      return ((res.result as { value?: T } | undefined)?.value ?? undefined) as T;
    } finally {
      await this.cdp.send('Runtime.releaseObject', { objectId }).catch(() => undefined);
    }
  }

  async resolveFrameBySelector(frameSelector: string): Promise<{ frameId: string; offsetX: number; offsetY: number }> {
    await this.ensureDomEnabled();
    const doc = (await this.cdp.send('DOM.getDocument', { depth: 0 })) as { root?: { nodeId?: number } };
    if (!doc.root?.nodeId) throw new Error('Document root is unavailable.');
    const q = (await this.cdp.send('DOM.querySelector', {
      nodeId: doc.root.nodeId,
      selector: frameSelector,
    })) as { nodeId?: number };
    if (!q.nodeId) throw new Error(`No iframe matches "${frameSelector}" on this page.`);
    const desc = (await this.cdp.send('DOM.describeNode', { nodeId: q.nodeId })) as {
      node?: { frameId?: string };
    };
    const frameId = desc.node?.frameId;
    if (!frameId) throw new Error(`Element "${frameSelector}" has no content frame.`);
    const offset = await this.evalIsolated<{ x: number; y: number }>(
      `((sel) => {
        const el = document.querySelector(sel);
        if (!el) return { x: 0, y: 0 };
        const r = el.getBoundingClientRect();
        return { x: r.x, y: r.y };
      })(${JSON.stringify(frameSelector)})`,
      this.mainFrameId,
    );
    return { frameId, offsetX: offset?.x ?? 0, offsetY: offset?.y ?? 0 };
  }

  private async applyWindowViewportSize(vp: { width: number; height: number }): Promise<void> {
    if (this.closed) return;
    // Pure window-level sizing: measure the real inner viewport, then resize
    // the native window by the exact delta (window chrome and OS frame
    // included). The CDP Emulation domain is never activated — the headed
    // Chrome window keeps the OS's real screen metrics and DPI.
    const readWindow = async (): Promise<{
      windowId?: number;
      bounds?: { width?: number; height?: number; windowState?: string };
    } | null> => {
      return (await this.cdp
        .send('Browser.getWindowForTarget', { targetId: this.targetId })
        .catch(() => null)) as {
        windowId?: number;
        bounds?: { width?: number; height?: number; windowState?: string };
      } | null;
    };
    const win = await readWindow();
    if (!win || typeof win.windowId !== 'number') return;
    const windowId = win.windowId;
    if (win.bounds?.windowState && win.bounds.windowState !== 'normal') {
      await this.cdp
        .send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } })
        .catch(() => undefined);
    }
    const current = (await readWindow()) ?? win;
    const curW = typeof current.bounds?.width === 'number' ? current.bounds.width : 0;
    const curH = typeof current.bounds?.height === 'number' ? current.bounds.height : 0;
    const probe = await this.evaluateInFrameMainWorld<{ w?: number; h?: number }>(
      this.mainFrameId,
      '({ w: window.innerWidth, h: window.innerHeight })',
    ).catch(() => null);
    const innerW = Number(probe?.w) > 0 ? Number(probe!.w) : curW;
    const innerH = Number(probe?.h) > 0 ? Number(probe!.h) : curH;
    const nextW = Math.max(200, Math.round(curW + (vp.width - innerW)));
    const nextH = Math.max(200, Math.round(curH + (vp.height - innerH)));
    if (nextW !== curW || nextH !== curH) {
      await this.cdp
        .send('Browser.setWindowBounds', { windowId, bounds: { width: nextW, height: nextH } })
        .catch(() => undefined);
    }
  }

  context(): BrowserContext {
    return this.ctx as unknown as BrowserContext;
  }

  isClosed(): boolean {
    return this.closed;
  }

  url(): string {
    return this.framesMap.get(this.mainFrameId)?.url ?? 'about:blank';
  }

  async title(): Promise<string> {
    const res = await this.evalIsolated<string>('document.title || ""', this.mainFrameId);
    return typeof res === 'string' ? res : '';
  }

  viewportSize(): { width: number; height: number } | null {
    return this.viewport ? { ...this.viewport } : null;
  }

  async setViewportSize(vp: { width: number; height: number }): Promise<void> {
    this.viewport = { width: vp.width, height: vp.height };
    if (!this.closed) {
      await this.applyWindowViewportSize(this.viewport);
    }
  }

  async bringToFront(): Promise<void> {
    if (this.closed) return;
    await this.cdp.send('Page.bringToFront');
  }

  mainFrame(): NodriverFrame {
    return this.getOrCreateFrameWrapper(this.mainFrameId);
  }

  frames(): NodriverFrame[] {
    const out: NodriverFrame[] = [];
    for (const id of this.framesMap.keys()) {
      out.push(this.getOrCreateFrameWrapper(id));
    }
    if (out.length === 0 && this.mainFrameId) {
      out.push(this.getOrCreateFrameWrapper(this.mainFrameId));
    }
    return out;
  }

  async $(selector: string): Promise<{ contentFrame: () => Promise<NodriverFrame | null> } | null> {
    await this.ensureDomEnabled();
    const doc = (await this.cdp.send('DOM.getDocument', { depth: 0 })) as { root?: { nodeId?: number } };
    if (!doc.root?.nodeId) return null;
    const q = (await this.cdp.send('DOM.querySelector', {
      nodeId: doc.root.nodeId,
      selector,
    })) as { nodeId?: number };
    if (!q.nodeId) return null;
    const nodeId = q.nodeId;
    return {
      contentFrame: async () => {
        const desc = (await this.cdp.send('DOM.describeNode', { nodeId }).catch(() => null)) as {
          node?: { frameId?: string };
        } | null;
        const fid = desc?.node?.frameId;
        return fid ? this.getOrCreateFrameWrapper(fid) : null;
      },
    };
  }

  locator(selector: string): NodriverLocator {
    return new NodriverLocator(this, selector);
  }

  frameLocator(selector: string): NodriverFrameLocator {
    return new NodriverFrameLocator(this, selector);
  }

  async evaluate<T = unknown>(fnOrExpr: unknown, arg?: unknown): Promise<T> {
    return this.evaluateInFrameMainWorld<T>(this.mainFrameId, fnOrExpr, arg);
  }

  async addInitScript(script: string | ((...args: unknown[]) => unknown)): Promise<void> {
    const source = typeof script === 'function' ? `(${script.toString()})();` : String(script);
    await this.cdp.send('Page.addScriptToEvaluateOnNewDocument', { source });
  }

  async goto(
    url: string,
    opts?: { waitUntil?: 'commit' | 'domcontentloaded' | 'load' | 'networkidle'; timeout?: number },
  ): Promise<null> {
    const waitUntil = opts?.waitUntil ?? 'load';
    const timeout = opts?.timeout ?? 30_000;
    this.lifecycleState.clear();
    this.isolatedContexts.clear();

    const navRes = (await this.cdp.send('Page.navigate', { url })) as {
      frameId?: string;
      loaderId?: string;
      errorText?: string;
    };
    if (navRes.errorText) {
      throw new Error(`Navigation to "${url}" failed: ${navRes.errorText}`);
    }
    if (!navRes.loaderId) {
      // Same-document hash/history navigation completes immediately.
      this.lifecycleState.add('commit');
      this.lifecycleState.add('domcontentloaded');
      this.lifecycleState.add('load');
      return null;
    }

    await this.waitForLoadState(waitUntil, { timeout });
    return null;
  }

  async goBack(opts?: { waitUntil?: 'commit' | 'domcontentloaded' | 'load' | 'networkidle'; timeout?: number }): Promise<null> {
    const history = (await this.cdp.send('Page.getNavigationHistory')) as {
      currentIndex?: number;
      entries?: Array<{ id: number }>;
    };
    const idx = history.currentIndex ?? 0;
    const entries = history.entries ?? [];
    if (idx <= 0 || !entries[idx - 1]) return null;
    this.lifecycleState.clear();
    this.isolatedContexts.clear();
    await this.cdp.send('Page.navigateToHistoryEntry', { entryId: entries[idx - 1].id });
    await this.waitForLoadState(opts?.waitUntil ?? 'load', { timeout: opts?.timeout ?? 30_000 });
    return null;
  }

  async goForward(opts?: { waitUntil?: 'commit' | 'domcontentloaded' | 'load' | 'networkidle'; timeout?: number }): Promise<null> {
    const history = (await this.cdp.send('Page.getNavigationHistory')) as {
      currentIndex?: number;
      entries?: Array<{ id: number }>;
    };
    const idx = history.currentIndex ?? 0;
    const entries = history.entries ?? [];
    if (idx >= entries.length - 1 || !entries[idx + 1]) return null;
    this.lifecycleState.clear();
    this.isolatedContexts.clear();
    await this.cdp.send('Page.navigateToHistoryEntry', { entryId: entries[idx + 1].id });
    await this.waitForLoadState(opts?.waitUntil ?? 'load', { timeout: opts?.timeout ?? 30_000 });
    return null;
  }

  async reload(opts?: { waitUntil?: 'commit' | 'domcontentloaded' | 'load' | 'networkidle'; timeout?: number }): Promise<null> {
    this.lifecycleState.clear();
    this.isolatedContexts.clear();
    await this.cdp.send('Page.reload', { ignoreCache: false });
    await this.waitForLoadState(opts?.waitUntil ?? 'load', { timeout: opts?.timeout ?? 30_000 });
    return null;
  }

  async waitForLoadState(
    state: 'commit' | 'domcontentloaded' | 'load' | 'networkidle' = 'load',
    opts?: { timeout?: number },
  ): Promise<void> {
    const timeout = opts?.timeout ?? 30_000;
    const deadline = Date.now() + timeout;
    let idleSince = 0;

    while (Date.now() < deadline) {
      if (this.closed) throw new Error('Target page has been closed.');
      if (state === 'networkidle') {
        if (this.lifecycleState.has('networkidle')) return;
        if (this.lifecycleState.has('load') && this.inFlightRequests.size === 0) {
          if (!idleSince) idleSince = Date.now();
          if (Date.now() - idleSince >= 300) return;
        } else {
          idleSince = 0;
        }
      } else if (this.lifecycleState.has(state)) {
        return;
      }
      await delay(35);
    }
    throw new Error(`Timed out after ${timeout}ms waiting for load state "${state}".`);
  }

  async waitForURL(pattern: string | RegExp, opts?: { timeout?: number }): Promise<void> {
    const matcher = globToRegExp(pattern);
    const timeout = opts?.timeout ?? 15_000;
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (this.closed) throw new Error('Target page has been closed.');
      if (matcher.test(this.url())) return;
      await delay(50);
    }
    throw new Error(`Timed out after ${timeout}ms waiting for URL to match ${String(pattern)} (current: ${this.url()}).`);
  }

  async waitForTimeout(ms: number): Promise<void> {
    await delay(Math.max(0, ms));
  }

  async waitForSelector(
    selector: string,
    opts?: { state?: 'attached' | 'detached' | 'hidden' | 'visible'; timeout?: number },
  ): Promise<void> {
    await this.locator(selector).first().waitFor(opts);
  }

  async waitForFunction(
    fnOrExpr: unknown,
    arg?: unknown,
    opts?: { polling?: 'raf' | number; timeout?: number },
  ): Promise<unknown> {
    const timeout = opts?.timeout ?? 15_000;
    const interval = typeof opts?.polling === 'number' && opts.polling > 0 ? opts.polling : 50;
    const deadline = Date.now() + timeout;

    while (Date.now() < deadline) {
      if (this.closed) throw new Error('Target page has been closed.');
      try {
        const val = await this.evaluate(fnOrExpr, arg);
        if (val) return val;
      } catch {
        // Retry across transient navigation states.
      }
      await delay(interval);
    }
    throw new Error(`Timed out after ${timeout}ms waiting for function predicate.`);
  }

  async waitForEvent(eventName: string, opts?: { timeout?: number }): Promise<unknown> {
    const timeout = opts?.timeout ?? 30_000;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.off(eventName, onEvent);
        reject(new Error(`Timed out after ${timeout}ms waiting for page event "${eventName}".`));
      }, timeout);
      const onEvent = (payload: unknown) => {
        clearTimeout(timer);
        resolve(payload);
      };
      this.once(eventName, onEvent);
    });
  }

  async click(
    selector: string,
    opts?: { button?: 'left' | 'right' | 'middle'; clickCount?: number; delay?: number; timeout?: number },
  ): Promise<void> {
    await this.locator(selector).first().click(opts);
  }

  async hover(selector: string, opts?: { timeout?: number }): Promise<void> {
    const timeout = opts?.timeout ?? 10_000;
    const loc = this.locator(selector).first();
    await loc.waitFor({ state: 'visible', timeout });
    await loc.scrollIntoViewIfNeeded({ timeout });
    const box = await loc.boundingBox({ timeout });
    if (!box) throw new Error(`Element "${selector}" has no bounding box to hover.`);
    await this.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 1 });
  }

  async fill(selector: string, value: string, opts?: { timeout?: number }): Promise<void> {
    const timeout = opts?.timeout ?? 15_000;
    const loc = this.locator(selector).first();
    await loc.waitFor({ state: 'visible', timeout });
    await loc.scrollIntoViewIfNeeded({ timeout });
    const box = await loc.boundingBox({ timeout });
    if (box) {
      await this.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    }
    await this.evalIsolated(
      `((sel, val) => {
        const el = document.querySelector(sel);
        if (!el) throw new Error('Element not found for fill: ' + sel);
        el.focus();
        if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
          const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
          if (setter) setter.call(el, val);
          else el.value = val;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        } else if (el.isContentEditable) {
          el.textContent = val;
          el.dispatchEvent(new Event('input', { bubbles: true }));
        }
        return true;
      })(${JSON.stringify(selector)}, ${JSON.stringify(value)})`,
      this.mainFrameId,
    );
  }

  async setInputFiles(
    selector: string,
    files: string | string[],
    opts?: { timeout?: number },
  ): Promise<void> {
    await this.waitForSelector(selector, { state: 'attached', timeout: opts?.timeout ?? 15_000 });
    await this.ensureDomEnabled();
    const doc = (await this.cdp.send('DOM.getDocument', { depth: 0 })) as { root?: { nodeId?: number } };
    if (!doc.root?.nodeId) throw new Error('Document root is unavailable.');
    const q = (await this.cdp.send('DOM.querySelector', {
      nodeId: doc.root.nodeId,
      selector,
    })) as { nodeId?: number };
    if (!q.nodeId) throw new Error(`No file input matched "${selector}".`);
    const filePaths = Array.isArray(files) ? files : [files];
    await this.cdp.send('DOM.setFileInputFiles', { nodeId: q.nodeId, files: filePaths });
  }

  async screenshot(opts?: {
    type?: 'png' | 'jpeg';
    quality?: number;
    fullPage?: boolean;
    timeout?: number;
    clip?: { x: number; y: number; width: number; height: number };
  }): Promise<Buffer> {
    const format = opts?.type === 'jpeg' ? 'jpeg' : 'png';
    const params: Record<string, unknown> = { format };
    if (format === 'jpeg' && typeof opts?.quality === 'number') {
      params.quality = opts.quality;
    }

    if (opts?.clip) {
      params.clip = {
        x: opts.clip.x,
        y: opts.clip.y,
        width: opts.clip.width,
        height: opts.clip.height,
        scale: 1,
      };
    } else if (opts?.fullPage) {
      const metrics = (await this.cdp.send('Page.getLayoutMetrics')) as {
        cssContentSize?: { width: number; height: number };
        contentSize?: { width: number; height: number };
      };
      const size = metrics.cssContentSize ?? metrics.contentSize;
      if (size && size.width > 0 && size.height > 0) {
        params.captureBeyondViewport = true;
        params.clip = { x: 0, y: 0, width: size.width, height: size.height, scale: 1 };
      }
    }

    const timeoutMs = typeof opts?.timeout === 'number' && opts.timeout > 0 ? opts.timeout : 20_000;
    const res = (await Promise.race([
      this.cdp.send('Page.captureScreenshot', params),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(`CDP Page.captureScreenshot timed out after ${timeoutMs}ms`)), timeoutMs),
      ),
    ])) as { data?: string };
    if (!res.data) throw new Error('CDP Page.captureScreenshot returned empty image data.');
    return Buffer.from(res.data, 'base64');
  }

  async pdf(opts?: { path?: string; format?: string; printBackground?: boolean }): Promise<Buffer> {
    const size = PDF_PAPER_SIZES[(opts?.format ?? 'A4').toUpperCase()] ?? PDF_PAPER_SIZES.A4;
    const res = (await this.cdp.send('Page.printToPDF', {
      paperWidth: size.width,
      paperHeight: size.height,
      printBackground: opts?.printBackground !== false,
    })) as { data?: string };
    if (!res.data) throw new Error('CDP Page.printToPDF returned empty PDF data.');
    const buf = Buffer.from(res.data, 'base64');
    if (opts?.path) {
      fs.mkdirSync(path.dirname(opts.path), { recursive: true });
      fs.writeFileSync(opts.path, buf);
    }
    return buf;
  }

  async route(pattern: string | RegExp, handler: (route: NodriverRoute) => unknown): Promise<void> {
    this.routes.push({ pattern, matcher: globToRegExp(pattern), handler });
    await this.syncFetchInterception();
  }

  async unroute(pattern: string | RegExp, handler?: (route: NodriverRoute) => unknown): Promise<void> {
    const key = String(pattern);
    this.routes = this.routes.filter((r) => {
      if (String(r.pattern) !== key) return true;
      if (handler && r.handler !== handler) return true;
      return false;
    });
    await this.syncFetchInterception();
  }

  async unrouteAll(_opts?: { behavior?: string }): Promise<void> {
    this.routes = [];
    await this.syncFetchInterception();
  }

  markClosed(): void {
    if (this.closed) return;
    this.closed = true;
    this.isolatedContexts.clear();
    this.ctx.onPageClosed(this);
    this.emit('close');
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.markClosed();
    await this.cdp.detach().catch(() => undefined);
    if (this.ctx.connection.isOpen) {
      await this.ctx.connection.send('Target.closeTarget', { targetId: this.targetId }).catch(() => undefined);
    }
  }
}

// ---------------------------------------------------------------------------
// Direct-CDP NodriverContext & NodriverBrowser
// ---------------------------------------------------------------------------

class NodriverContext extends EventEmitter {
  private closed = false;
  private pageList: NodriverPage[] = [];
  private pageByTarget = new Map<string, NodriverPage>();
  private creatingTargets = new Set<string>();
  private initScripts: string[] = [];
  private routes: RouteHandler[] = [];
  private downloads = new Map<string, DownloadTrack>();
  readonly tempWorkDir: string;

  constructor(
    private readonly owner: NodriverBrowser,
    readonly connection: CdpConnection,
    readonly browserContextId: string,
    private readonly defaultViewport: { width: number; height: number } | null,
  ) {
    super();
    this.setMaxListeners(64);
    this.tempWorkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'moriko-nodriver-ctx-'));
  }

  async init(storageState?: StoredBrowserState): Promise<void> {
    const dlDir = path.join(this.tempWorkDir, 'downloads');
    fs.mkdirSync(dlDir, { recursive: true });
    // Default-context download behavior: no browserContextId — the physical
    // --user-data-dir profile IS the browser context.
    await this.connection
      .send('Browser.setDownloadBehavior', {
        behavior: 'allowAndName',
        downloadPath: dlDir,
        eventsEnabled: true,
      })
      .catch(() => undefined);

    if (storageState?.cookies?.length) {
      await this.addCookies(storageState.cookies).catch(() => undefined);
    }
    if (storageState?.origins?.some((o) => o.localStorage.length > 0)) {
      const originEntries = storageState.origins.filter((o) => o.localStorage.length > 0);
      await this.addInitScript(
        `(() => {
          try {
            const entries = ${JSON.stringify(originEntries)};
            const match = entries.find((e) => e.origin === location.origin);
            if (!match) return;
            for (const item of match.localStorage) {
              if (localStorage.getItem(item.name) === null) localStorage.setItem(item.name, item.value);
            }
          } catch {}
        })();`,
      );
    }
  }

  getInitScripts(): string[] {
    return this.initScripts;
  }

  getRoutes(): RouteHandler[] {
    return this.routes;
  }

  pages(): Page[] {
    return this.pageList.filter((p) => !p.isClosed()) as unknown as Page[];
  }

  async newPage(): Promise<Page> {
    if (this.closed) throw new Error('Browser context has been closed.');
    const created = (await this.connection.send('Target.createTarget', {
      url: 'about:blank',
    })) as { targetId?: string };
    if (!created.targetId) {
      throw new Error('CDP Target.createTarget did not return a targetId.');
    }
    const targetId = created.targetId;
    this.creatingTargets.add(targetId);
    try {
      const page = await this.attachPageTarget(targetId);
      return page as unknown as Page;
    } finally {
      this.creatingTargets.delete(targetId);
    }
  }

  async attachPageTarget(targetId: string): Promise<NodriverPage> {
    const existing = this.pageByTarget.get(targetId);
    if (existing) return existing;

    const attached = (await this.connection.send('Target.attachToTarget', {
      targetId,
      flatten: true,
    })) as { sessionId?: string };
    if (!attached.sessionId) {
      throw new Error(`CDP Target.attachToTarget failed for target "${targetId}".`);
    }
    const cdp = new NodriverCdpSession(this.connection, attached.sessionId);
    const page = new NodriverPage(this, targetId, cdp, this.defaultViewport);
    this.pageByTarget.set(targetId, page);
    this.pageList.push(page);
    await page.init();
    return page;
  }

  async handlePopupTargetCreated(targetId: string): Promise<void> {
    if (this.closed || this.creatingTargets.has(targetId) || this.pageByTarget.has(targetId)) return;
    try {
      const page = await this.attachPageTarget(targetId);
      this.emit('page', page as unknown as Page);
    } catch {
      // Popup may have closed immediately before attach completed.
    }
  }

  handleTargetDestroyed(targetId: string): void {
    const page = this.pageByTarget.get(targetId);
    if (page) {
      page.markClosed();
    }
  }

  handleDownloadWillBegin(evt: { frameId?: string; guid?: string; url?: string; suggestedFilename?: string }): void {
    if (!evt.guid) return;
    const matchedPage = evt.frameId
      ? this.pageList.find((p) => !p.isClosed() && p.getMainFrameId() === evt.frameId)
      : undefined;
    const targetPage =
      matchedPage ??
      (this.owner.contexts().length <= 1 ? this.pageList.find((p) => !p.isClosed()) : undefined);
    if (!targetPage) return;

    const dlDir = path.join(this.tempWorkDir, 'downloads');
    let resolveDone!: () => void;
    let rejectDone!: (err: Error) => void;
    const done = new Promise<void>((res, rej) => {
      resolveDone = res;
      rejectDone = rej;
    });
    const track: DownloadTrack = {
      guid: evt.guid,
      suggestedFilename: evt.suggestedFilename || 'download.bin',
      url: evt.url || '',
      tempFilePath: path.join(dlDir, evt.guid),
      done,
      resolveDone,
      rejectDone,
    };
    this.downloads.set(evt.guid, track);

    const downloadObj = {
      suggestedFilename: () => track.suggestedFilename,
      url: () => track.url,
      saveAs: async (destPath: string) => {
        await track.done;
        fs.mkdirSync(path.dirname(destPath), { recursive: true });
        fs.copyFileSync(track.tempFilePath, destPath);
      },
    };
    targetPage.emit('download', downloadObj);
  }

  handleDownloadProgress(evt: { guid?: string; state?: string }): void {
    if (!evt.guid) return;
    const track = this.downloads.get(evt.guid);
    if (!track) return;
    if (evt.state === 'completed') {
      track.resolveDone();
    } else if (evt.state === 'canceled') {
      track.rejectDone(new Error('Download was canceled.'));
    }
  }

  onPageClosed(page: NodriverPage): void {
    this.pageByTarget.delete(page.targetId);
    this.pageList = this.pageList.filter((p) => p !== page);
  }

  async newCDPSession(page: Page): Promise<CDPSession> {
    if (this.closed) throw new Error('Browser context has been closed.');
    const target = page as unknown as NodriverPage;
    if (!target || typeof target.targetId !== 'string') {
      throw new Error('Invalid page passed to NodriverContext.newCDPSession().');
    }
    const attached = (await this.connection.send('Target.attachToTarget', {
      targetId: target.targetId,
      flatten: true,
    })) as { sessionId?: string };
    if (!attached.sessionId) {
      throw new Error(`Failed to attach independent CDP session to target "${target.targetId}".`);
    }
    return new NodriverCdpSession(this.connection, attached.sessionId) as unknown as CDPSession;
  }

  async addInitScript(script: string | ((...args: unknown[]) => unknown)): Promise<void> {
    const source = typeof script === 'function' ? `(${script.toString()})();` : String(script);
    this.initScripts.push(source);
    for (const page of this.pageList) {
      if (!page.isClosed()) {
        await page.addInitScript(source).catch(() => undefined);
      }
    }
  }

  async route(pattern: string | RegExp, handler: (route: NodriverRoute) => unknown): Promise<void> {
    this.routes.push({ pattern, matcher: globToRegExp(pattern), handler });
    for (const page of this.pageList) {
      if (!page.isClosed()) {
        await page.syncFetchInterception();
      }
    }
  }

  async unroute(pattern: string | RegExp, handler?: (route: NodriverRoute) => unknown): Promise<void> {
    const key = String(pattern);
    this.routes = this.routes.filter((r) => {
      if (String(r.pattern) !== key) return true;
      if (handler && r.handler !== handler) return true;
      return false;
    });
    for (const page of this.pageList) {
      if (!page.isClosed()) {
        await page.syncFetchInterception();
      }
    }
  }

  async unrouteAll(): Promise<void> {
    this.routes = [];
    for (const page of this.pageList) {
      if (!page.isClosed()) {
        await page.syncFetchInterception();
      }
    }
  }

  async cookies(urls?: string | string[]): Promise<StoredBrowserState['cookies']> {
    if (this.closed) return [];
    const res = (await this.connection.send('Storage.getCookies', {})) as {
      cookies?: Array<{
        name: string;
        value: string;
        domain: string;
        path: string;
        expires: number;
        httpOnly: boolean;
        secure: boolean;
        sameSite?: 'Strict' | 'Lax' | 'None';
      }>;
    };
    const all: StoredBrowserState['cookies'] = (res.cookies ?? []).map((c) => ({
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path,
      expires: typeof c.expires === 'number' ? c.expires : -1,
      httpOnly: Boolean(c.httpOnly),
      secure: Boolean(c.secure),
      sameSite: c.sameSite === 'Strict' || c.sameSite === 'None' ? c.sameSite : 'Lax',
    }));

    if (!urls) return all;
    const list = (Array.isArray(urls) ? urls : [urls]).map((raw) => new URL(raw));
    if (list.length === 0) return all;

    return all.filter((cookie) =>
      list.some((parsed) => {
        if (cookie.secure && parsed.protocol !== 'https:') return false;
        const cookieDomain = cookie.domain.replace(/^\./, '').toLowerCase();
        const host = parsed.hostname.toLowerCase();
        const hostMatch = host === cookieDomain || host.endsWith(`.${cookieDomain}`);
        if (!hostMatch) return false;
        return parsed.pathname.startsWith(cookie.path || '/');
      }),
    );
  }

  async addCookies(
    cookies: Array<{
      name: string;
      value: string;
      url?: string;
      domain?: string;
      path?: string;
      expires?: number;
      httpOnly?: boolean;
      secure?: boolean;
      sameSite?: 'Strict' | 'Lax' | 'None';
    }>,
  ): Promise<void> {
    if (this.closed || !cookies.length) return;
    const mapped = cookies.map((c) => {
      const out: Record<string, unknown> = {
        name: c.name,
        value: c.value,
      };
      if (c.url) out.url = c.url;
      if (c.domain) out.domain = c.domain;
      if (c.path) out.path = c.path;
      if (typeof c.expires === 'number' && c.expires >= 0) out.expires = c.expires;
      if (typeof c.httpOnly === 'boolean') out.httpOnly = c.httpOnly;
      if (typeof c.secure === 'boolean') out.secure = c.secure;
      if (c.sameSite) out.sameSite = c.sameSite;
      return out;
    });
    await this.connection.send('Storage.setCookies', {
      cookies: mapped,
    });
  }

  async clearCookies(): Promise<void> {
    if (this.closed) return;
    await this.connection.send('Storage.clearCookies', {});
  }

  async storageState(): Promise<StoredBrowserState> {
    if (this.closed) {
      throw new Error('Target context has been closed.');
    }
    const cookies = await this.cookies();
    const originMap = new Map<string, Array<{ name: string; value: string }>>();

    for (const page of this.pageList) {
      if (page.isClosed()) continue;
      const url = page.url();
      if (!/^https?:\/\//i.test(url)) continue;
      try {
        const origin = new URL(url).origin;
        if (originMap.has(origin)) continue;
        const items = await page.evalIsolated<Array<{ name: string; value: string }>>(
          `(() => {
            try {
              const out = [];
              for (let i = 0; i < localStorage.length; i += 1) {
                const k = localStorage.key(i);
                if (k !== null) out.push({ name: k, value: String(localStorage.getItem(k) ?? '') });
              }
              return out;
            } catch {
              return [];
            }
          })()`,
        );
        if (Array.isArray(items) && items.length > 0) {
          originMap.set(origin, items);
        }
      } catch (err) {
        if (!isTargetClosedError(err)) {
          // Ignore non-fatal origin access errors (e.g. sandboxed documents).
        }
      }
    }

    const origins = [...originMap.entries()].map(([origin, localStorage]) => ({ origin, localStorage }));
    return { cookies, origins };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const pagesToClose = [...this.pageList];
    for (const page of pagesToClose) {
      await page.close().catch(() => undefined);
    }
    this.pageList = [];
    this.pageByTarget.clear();
    this.owner.onContextClosed(this);
    // The default browser context is backed by the physical profile dir and
    // owned by the browser itself — it is never disposed via CDP.
    void removeDirWithRetry(this.tempWorkDir);
    this.emit('close');
  }
}

class NodriverBrowser extends EventEmitter {
  private closed = false;
  private contextsMap = new Map<string, NodriverContext>();
  private defaultContext: NodriverContext | null = null;
  private defaultBrowserContextId: string | null = null;
  private initialPageTargetId: string | null = null;
  private initialPageAdopted = false;
  private exitCleanupListener: () => void;

  constructor(
    private readonly proc: ChildProcess,
    private readonly connection: CdpConnection,
    readonly fullVersion: string,
    readonly profileDir: string,
  ) {
    super();
    this.setMaxListeners(32);

    this.exitCleanupListener = () => {
      try {
        if (!this.proc.killed) this.proc.kill();
      } catch {
        // Ignore termination failures during process exit.
      }
    };
    process.once('exit', this.exitCleanupListener);

    connection.on('Target.targetCreated', (raw) => {
      const evt = raw as { targetInfo?: { targetId?: string; type?: string; browserContextId?: string } };
      const info = evt.targetInfo;
      if (!info?.targetId || info.type !== 'page') return;
      const ctx =
        this.contextsMap.get(info.browserContextId ?? this.defaultBrowserContextId ?? '') ??
        this.defaultContext;
      if (ctx) {
        void ctx.handlePopupTargetCreated(info.targetId);
      }
    });

    connection.on('Target.targetDestroyed', (raw) => {
      const evt = raw as { targetId?: string };
      if (!evt.targetId) return;
      for (const ctx of this.contextsMap.values()) {
        ctx.handleTargetDestroyed(evt.targetId);
      }
    });

    connection.on('Browser.downloadWillBegin', (raw) => {
      const evt = raw as { frameId?: string; guid?: string; url?: string; suggestedFilename?: string };
      for (const ctx of this.contextsMap.values()) {
        ctx.handleDownloadWillBegin(evt);
      }
    });

    connection.on('Browser.downloadProgress', (raw) => {
      const evt = raw as { guid?: string; state?: string };
      for (const ctx of this.contextsMap.values()) {
        ctx.handleDownloadProgress(evt);
      }
    });

    const onDisconnect = () => {
      if (this.closed) return;
      this.closed = true;
      process.off('exit', this.exitCleanupListener);
      for (const ctx of [...this.contextsMap.values()]) {
        void ctx.close().catch(() => undefined);
      }
      this.contextsMap.clear();
      void removeDirWithRetry(this.profileDir);
      this.emit('disconnected');
    };

    connection.once('disconnected', onDisconnect);
    proc.once('exit', onDisconnect);
  }

  async init(): Promise<void> {
    await this.connection.send('Target.setDiscoverTargets', { discover: true });
    // Resolve the DEFAULT browser context: it is the context owning the
    // browser's own startup page target and is backed by the physical
    // --user-data-dir profile directory. No incognito/RAM context is ever
    // created via Target.createBrowserContext.
    const res = (await this.connection.send('Target.getTargets')) as {
      targetInfos?: Array<{ targetId?: string; type?: string; browserContextId?: string }>;
    };
    const startupPage = (res.targetInfos ?? []).find((t) => t.type === 'page' && t.targetId);
    this.defaultBrowserContextId = startupPage?.browserContextId ?? 'default';
    this.initialPageTargetId = startupPage?.targetId ?? null;
  }

  isConnected(): boolean {
    return !this.closed && this.connection.isOpen;
  }

  version(): string {
    return this.fullVersion;
  }

  contexts(): BrowserContext[] {
    return [...this.contextsMap.values()] as unknown as BrowserContext[];
  }

  onContextClosed(ctx: NodriverContext): void {
    this.contextsMap.delete(ctx.browserContextId);
    if (this.defaultContext === ctx) {
      this.defaultContext = null;
    }
  }

  async newContext(options: BrowserContextOptions = {}): Promise<BrowserContext> {
    if (!this.isConnected()) {
      throw new Error('Nodriver browser is not connected.');
    }
    // Nodriver runs exclusively on the single physical default browser context
    // (the fresh, empty --user-data-dir profile). Target.createBrowserContext
    // (incognito / off-the-record RAM profiles) is never used.
    if (this.defaultContext) {
      return this.defaultContext as unknown as BrowserContext;
    }
    const contextId = this.defaultBrowserContextId ?? 'default';
    const vp = options.viewport === null || options.viewport === undefined
      ? null
      : { width: options.viewport.width, height: options.viewport.height };

    const ctx = new NodriverContext(this, this.connection, contextId, vp);
    this.contextsMap.set(contextId, ctx);
    this.defaultContext = ctx;
    const storage =
      options.storageState && typeof options.storageState === 'object'
        ? (options.storageState as StoredBrowserState)
        : undefined;
    await ctx.init(storage);

    // Adopt the browser's own startup about:blank page (from Target.getTargets
    // at init) as the first tab so no orphan blank tab is left behind. New tabs
    // are created with Target.createTarget({ url: 'about:blank' }) — no
    // browserContextId — so they land on the same physical profile context.
    if (!this.initialPageAdopted && this.initialPageTargetId) {
      this.initialPageAdopted = true;
      await ctx.attachPageTarget(this.initialPageTargetId).catch(() => undefined);
    }
    return ctx as unknown as BrowserContext;
  }

  async close(): Promise<void> {
    if (this.closed) {
      await removeDirWithRetry(this.profileDir);
      return;
    }
    this.closed = true;
    process.off('exit', this.exitCleanupListener);

    for (const ctx of [...this.contextsMap.values()]) {
      await ctx.close().catch(() => undefined);
    }
    this.contextsMap.clear();

    if (this.connection.isOpen) {
      await this.connection.send('Browser.close').catch(() => undefined);
      this.connection.close();
    }

    if (this.proc.exitCode === null && !this.proc.killed) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          try {
            this.proc.kill();
          } catch {
            // Process may already have exited.
          }
          resolve();
        }, 1500);
        this.proc.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }

    await removeDirWithRetry(this.profileDir);
    this.emit('disconnected');
  }
}

/**
 * Launches a clean, independent native Google Chrome (with safe fallback)
 * using a brand-new empty temporary profile directory and minimal launch flags,
 * controlled directly over WebSocket CDP without Playwright main-world hooks.
 */
export async function launchNodriverBrowser(display: HostDisplayResolution): Promise<NodriverLaunchResult> {
  const { executablePath, channel } = await resolveNodriverExecutable();
  const debugPort = await allocateFreePort();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'moriko-nodriver-profile-'));
  const args = buildNodriverLaunchArgs({ userDataDir: profileDir, debugPort, display });

  const stderrChunks: string[] = [];
  const proc = spawn(executablePath, args, {
    stdio: ['ignore', 'ignore', 'pipe'],
    // Nodriver is always headed: keep the native Chrome window visible on the
    // real OS compositor (never hidden, never headless).
    windowsHide: false,
  });

  proc.stderr?.on('data', (chunk: Buffer) => {
    stderrChunks.push(chunk.toString('utf8'));
    if (stderrChunks.length > 24) stderrChunks.shift();
  });

  try {
    const { wsUrl, fullVersion } = await waitForCdpEndpoint(debugPort, proc, stderrChunks);
    const connection = await CdpConnection.connect(wsUrl);
    const nodriverBrowser = new NodriverBrowser(proc, connection, fullVersion, profileDir);
    await nodriverBrowser.init();

    return {
      browser: nodriverBrowser as unknown as Browser,
      channel,
      fullVersion,
      executablePath,
      profileDir,
      debugPort,
      close: () => nodriverBrowser.close(),
    };
  } catch (error) {
    try {
      if (!proc.killed) proc.kill();
    } catch {
      // Ignore secondary kill failure.
    }
    await removeDirWithRetry(profileDir);
    throw error;
  }
}
