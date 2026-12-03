import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { morikoHome } from '../../paths.js';
import { assertAllowedTarget } from '../spatial-runtime.js';
import { getHostDisplayResolution, resolveViewportOrHost } from './display.js';
import {
  getBrowserIdentity,
  getDefaultBrowserEngine,
  getEngineCapabilities,
  getSharedBrowser,
  setDefaultBrowserEngine,
  type BrowserEngineMode,
  type BrowserIdentity,
} from './engine.js';
import {
  isTargetClosedError,
  readStorageStateFile,
  storageStateFileFor,
  writeStorageStateFile,
  type BrowserChannel,
} from './stealth.js';
import { TAB_CAPTURE_SCRIPT } from './tab-capture.js';

type BrowserContext = import('playwright-core').BrowserContext;
type CDPSession = import('playwright-core').CDPSession;
type Page = import('playwright-core').Page;
type FileChooser = import('playwright-core').FileChooser;

const RTC_ISOLATED_WORLD_NAME = 'moriko_rtc_isolated';

/**
 * Signal transport prelude, evaluated strictly inside the RTC isolated world.
 *
 * `__morikoRtcSignal` pushes JSON payloads onto an in-isolated-world queue and
 * wakes `__morikoRtcDrain()`, a long-poll promise resolved with the batched
 * payloads. The Node side drains that queue with `Runtime.evaluate` scoped to
 * the isolated world's `contextId`, so the whole signaling path needs neither
 * `Runtime.enable`, nor `Runtime.addBinding`, and never touches the page's
 * main world or network.
 */
const RTC_QUEUE_PRELUDE = String.raw`
(() => {
  if (window.__morikoRtcSignalQueueInstalled) return;
  window.__morikoRtcSignalQueueInstalled = true;
  const queue = [];
  const waiters = [];
  let flushScheduled = false;
  const flush = () => {
    // Batch every signal emitted synchronously in the same tick (for example
    // log() immediately followed by signal({type:'offer'})) before resolving
    // a waiter. A synchronous flush would resolve on log() and leave the
    // offer stranded in the queue after startForPanel() already returned.
    if (flushScheduled) return;
    flushScheduled = true;
    queueMicrotask(() => {
      flushScheduled = false;
      while (waiters.length > 0 && queue.length > 0) {
        const resolve = waiters.shift();
        resolve(queue.splice(0));
      }
    });
  };
  window.__morikoRtcSignal = (payload) => {
    try { queue.push(String(payload)); } catch {}
    flush();
  };
  window.__morikoRtcDrain = () => {
    if (queue.length > 0) return Promise.resolve(queue.splice(0));
    return new Promise((resolve) => {
      // Heartbeat: resolve an (empty) batch periodically so the host drain
      // pump can never wedge on a lost wake-up or a stale context.
      const timer = setTimeout(() => resolve(queue.splice(0)), 15000);
      waiters.push((batch) => { clearTimeout(timer); resolve(batch); });
    });
  };
  // Host-side synchronous drain: evalInRtcWorld calls this immediately after
  // any expression so signals emitted during that evaluation are emitted
  // before the tool call returns, even when a microtask has not run yet.
  window.__morikoRtcFlushSync = () => queue.splice(0);
})();
`;

interface PageRtcBridge {
  cdp: CDPSession;
  contextId: number | null;
  closed: boolean;
  /** In-flight isolated-world (re)injection, shared by the pump and callers. */
  injecting: Promise<void> | null;
  /** True while the async signal drain pump loop is running for this bridge. */
  pumping: boolean;
}

export const WS_OPEN = 1;
export const DEFAULT_BROWSER_SESSION = 'default';

/** Human-paced pointer forwarding while the user drives the takeover panel. */
const TAKEOVER_MOVE_INTERVAL_MS = 48;
const TAKEOVER_MOVE_STEPS_MIN = 6;
const TAKEOVER_MOVE_STEPS_MAX = 12;
const TAKEOVER_HOLD_MIN_MS = 45;
const TAKEOVER_HOLD_MAX_MS = 85;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function takeoverHoldMs(): number {
  return TAKEOVER_HOLD_MIN_MS + Math.floor(Math.random() * (TAKEOVER_HOLD_MAX_MS - TAKEOVER_HOLD_MIN_MS + 1));
}

export function normalizeSessionId(sessionId?: string): string {
  if (typeof sessionId !== 'string') return DEFAULT_BROWSER_SESSION;
  const trimmed = sessionId.trim();
  return trimmed || DEFAULT_BROWSER_SESSION;
}

export function browserProfileDir(): string {
  return path.join(morikoHome, 'browser-profile');
}

function sanitizeSessionPathSegment(sessionId: string): string {
  return sessionId.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 64) || DEFAULT_BROWSER_SESSION;
}

export interface BrowserCursor {
  x: number;
  y: number;
  visible: boolean;
}

export interface DiagnosticEntry {
  seq: number;
  ts: number;
  tabId?: string;
  kind: 'console' | 'pageerror' | 'http';
  text: string;
}

export interface NetworkResourceEntry {
  seq: number;
  ts: number;
  tabId: string;
  url: string;
  method: string;
  resourceType: string;
  status: number;
  mimeType: string;
  bytes: number;
  fromCache: boolean;
}

export interface CdpClient {
  send: (method: string, params?: Record<string, unknown>) => Promise<unknown>;
  on: (event: string, listener: (payload: unknown) => void) => void;
  off?: (event: string, listener: (payload: unknown) => void) => void;
}

export interface PanelSubscriber {
  readonly readyState: number;
  send(data: string): void;
}

export interface BrowserTab {
  id: string;
  page: Page;
  loading: boolean;
}

export interface PendingDialogView {
  id: string;
  dialogType: string;
  message: string;
  defaultValue: string;
}

export interface PendingFileChooserView {
  id: string;
  multiple: boolean;
}

export interface BrowserDownloadEntry {
  id: string;
  filename: string;
  path: string;
  size: number;
  url: string;
  ts: number;
  status: 'done' | 'failed';
  error?: string;
}

export interface BrowserSession {
  sessionId: string;
  context: BrowserContext;
  tabs: Map<string, BrowserTab>;
  activeTabId: string;
  nextTabNumber: number;
}

export interface BrowserEngineStatus {
  engine: BrowserEngineMode;
  defaultEngine: BrowserEngineMode;
  activeEngine: BrowserEngineMode | null;
  sessionId: string | null;
  live: boolean;
  identity: BrowserIdentity | null;
  availableEngines: readonly BrowserEngineMode[];
  nativeChrome: {
    found: boolean;
    channel: BrowserChannel | null;
    executablePath: string | null;
    isFallback: boolean;
  };
}

interface SessionState {
  sessionId: string;
  context: BrowserContext | null;
  activeEngine: BrowserEngineMode | null;
  ensuring: Promise<BrowserSession> | null;
  tabs: Map<string, BrowserTab>;
  activeTabId: string;
  nextTabNumber: number;
  internalPageCreates: number;
  knownPages: WeakSet<Page>;
  rtcBridgePromises: WeakMap<Page, Promise<PageRtcBridge>>;
  viewport: { width: number; height: number } | null;
  cursor: BrowserCursor;
  userCursor: { x: number; y: number; visible: boolean };
  annotations: Array<{ type: 'rect'; x: number; y: number; w: number; h: number; ts: number }>;
  diagBuffer: DiagnosticEntry[];
  networkBuffer: NetworkResourceEntry[];
  nextDiagSeq: number;
  nextNetSeq: number;
  lastActionTs: number;
  dialogPolicy: { action: 'accept' | 'dismiss' | 'default'; text?: string } | null;
  pendingDialog: {
    id: string;
    dialogType: string;
    message: string;
    defaultValue: string;
    resolve: (res: { accept: boolean; text?: string }) => void;
  } | null;
  pendingFileChooser: {
    id: string;
    multiple: boolean;
    chooser: FileChooser;
  } | null;
  downloads: Map<string, BrowserDownloadEntry>;
  agentDownloadDepth: number;
  domCache: Map<string, { url: string; ts: number; value: unknown }>;
  auditLog: Array<{ ts: number; action: string; detail: string }>;
  watchSnapshots: Map<string, { html: string; text: string; cls: string; exists: boolean } | null>;
  activeRecording: {
    name: string;
    startedAt: number;
    lastTs: number;
    steps: Array<Record<string, unknown>>;
  } | null;
  subscribers: Set<PanelSubscriber>;
  takeoverActive: boolean;
  takeoverBy: string;
  handoverMessage: string;
  agentAbortControllers: Set<AbortController>;
  mouseButtonsDown: Set<'left' | 'right' | 'middle'>;
  inputChain: Promise<void>;
  pendingMove: { x: number; y: number } | null;
  moveLoopActive: boolean;
  pendingScroll: { deltaX: number; deltaY: number } | null;
  scrollLoopActive: boolean;
  mouseDownAt: Map<'left' | 'right' | 'middle', number>;
}

function matchHostGlob(host: string, pattern: string): boolean {
  const clean = pattern.trim().toLowerCase();
  if (!clean) return false;
  const escaped = clean
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`, 'i').test(host.toLowerCase());
}

class BrowserManager {
  private static readonly DIAG_CAP = 10_000;
  private static readonly NETWORK_CAP = 20_000;
  private static readonly DOM_CACHE_TTL_MS = 10_000;
  private static readonly AUDIT_CAP = 10_000;

  private sessions = new Map<string, SessionState>();
  private webAccessBySession = new Map<string, boolean>();
  private engineBySession = new Map<string, BrowserEngineMode>();
  private domainPolicy: { allow?: string[]; block?: string[] } | null = null;
  private storedScripts: Array<{ name: string; matches: string; script: string }> | null = null;

  private retargetCapture: ((sessionId: string) => Promise<void>) | null = null;
  private resizeCapture: ((sessionId: string, width: number, height: number) => Promise<void>) | null = null;
  private signalingSink: ((msg: Record<string, unknown>) => void) | null = null;
  private stopTransportSession: ((sessionId: string) => Promise<void>) | null = null;

  constructor() {
    this.loadDomainPolicy();
  }

  private getOrCreateState(sessionId?: string): SessionState {
    const sid = normalizeSessionId(sessionId);
    let state = this.sessions.get(sid);
    if (!state) {
      state = {
        sessionId: sid,
        context: null,
        activeEngine: null,
        ensuring: null,
        tabs: new Map(),
        activeTabId: '',
        nextTabNumber: 1,
        internalPageCreates: 0,
        knownPages: new WeakSet(),
        rtcBridgePromises: new WeakMap(),
        viewport: null,
        cursor: { x: 0, y: 0, visible: false },
        userCursor: { x: 0, y: 0, visible: false },
        annotations: [],
        diagBuffer: [],
        networkBuffer: [],
        nextDiagSeq: 1,
        nextNetSeq: 1,
        lastActionTs: Date.now(),
        dialogPolicy: null,
        pendingDialog: null,
        pendingFileChooser: null,
        downloads: new Map(),
        agentDownloadDepth: 0,
        domCache: new Map(),
        auditLog: [],
        watchSnapshots: new Map(),
        activeRecording: null,
        subscribers: new Set(),
        takeoverActive: false,
        takeoverBy: '',
        handoverMessage: '',
        agentAbortControllers: new Set(),
        mouseButtonsDown: new Set(),
        inputChain: Promise.resolve(),
        pendingMove: null,
        moveLoopActive: false,
        pendingScroll: null,
        scrollLoopActive: false,
        mouseDownAt: new Map(),
      };
      this.sessions.set(sid, state);
    }
    return state;
  }

  private resolveSessionViewport(s: SessionState): { width: number; height: number } {
    if (!s.viewport) {
      const host = getHostDisplayResolution();
      s.viewport = { width: host.width, height: host.height };
    }
    return { ...s.viewport };
  }

  getViewport(sessionId?: string): { width: number; height: number } {
    return this.resolveSessionViewport(this.getOrCreateState(sessionId));
  }

  async withPageCdp<T>(
    page: Page,
    fn: (cdp: CdpClient) => Promise<T>,
    sessionId?: string,
  ): Promise<T> {
    const s = this.getOrCreateState(sessionId);
    if (page.isClosed() || !s.context) {
      throw new Error('Browser page or context is not active.');
    }
    const cdp = (await s.context.newCDPSession(page)) as unknown as CdpClient & {
      detach: () => Promise<void>;
    };
    try {
      return await fn(cdp);
    } finally {
      await cdp.detach().catch(() => undefined);
    }
  }

  /**
   * Aligns the page viewport strictly to the session's authoritative resolution
   * (derived from the host device display) without mutating outer window bounds.
   */
  async syncPageViewportAndBounds(page: Page, sessionId?: string): Promise<void> {
    if (page.isClosed()) return;
    const s = this.getOrCreateState(sessionId);
    const vp = this.resolveSessionViewport(s);
    const cur = page.viewportSize();
    if (!cur || cur.width !== vp.width || cur.height !== vp.height) {
      await page.setViewportSize(vp);
    }
  }

  async setViewport(
    width: number,
    height: number,
    sessionId?: string,
  ): Promise<{ width: number; height: number }> {
    const s = this.getOrCreateState(sessionId);
    const next = resolveViewportOrHost({ width, height });
    const prev = s.viewport;
    const changed = !prev || prev.width !== next.width || prev.height !== next.height;
    s.viewport = { ...next };

    const active = s.tabs.get(s.activeTabId)?.page;
    if (active && !active.isClosed()) {
      await this.syncPageViewportAndBounds(active, s.sessionId);
    }
    for (const tab of s.tabs.values()) {
      if (tab.page !== active && !tab.page.isClosed()) {
        await tab.page.setViewportSize(next);
      }
    }
    if (changed) {
      this.broadcast({ type: 'viewport', width: next.width, height: next.height }, s.sessionId);
      if (this.resizeCapture) {
        await this.resizeCapture(s.sessionId, next.width, next.height);
      }
    }
    return { ...next };
  }

  async ensureContext(sessionId?: string): Promise<BrowserSession> {
    const s = this.getOrCreateState(sessionId);
    if (s.context && s.tabs.size > 0) {
      return {
        sessionId: s.sessionId,
        context: s.context,
        tabs: s.tabs,
        activeTabId: s.activeTabId,
        nextTabNumber: s.nextTabNumber,
      };
    }
    if (s.ensuring) return s.ensuring;

    s.ensuring = (async () => {
      const vp = this.resolveSessionViewport(s);
      const engineMode = this.getEngineMode(s.sessionId);
      const browser = await getSharedBrowser(engineMode);
      // Restore the persisted profile so cookies & session state survive restarts.
      const restored = readStorageStateFile(this.storageStateFile(s.sessionId));
      const context = await browser.newContext({
        viewport: { ...vp },
        deviceScaleFactor: 1,
        acceptDownloads: true,
        locale: 'en-US',
        ...(restored ? { storageState: restored } : {}),
      });

      s.context = context;
      s.activeEngine = engineMode;
      s.tabs.clear();
      s.activeTabId = '';
      s.nextTabNumber = 1;

      for (const entry of this.loadScripts()) {
        await context.addInitScript(this.wrapScript(entry)).catch(() => undefined);
      }

      context.on('page', (popupPage: Page) => {
        if (s.internalPageCreates > 0 || s.knownPages.has(popupPage)) return;
        void this.registerPopupPage(s, popupPage);
      });

      context.on('close', () => {
        if (s.context !== context) return;
        this.cleanupSessionContext(s);
        this.broadcast({ type: 'shutdown', reason: 'closed' }, s.sessionId);
      });

      let firstPage: Page;
      s.internalPageCreates += 1;
      try {
        const existing = context.pages()[0];
        firstPage = existing ?? (await context.newPage());
      } finally {
        s.internalPageCreates = Math.max(0, s.internalPageCreates - 1);
      }

      await firstPage.setViewportSize(vp);
      await this.registerTabPage(s, firstPage, true);

      return {
        sessionId: s.sessionId,
        context,
        tabs: s.tabs,
        activeTabId: s.activeTabId,
        nextTabNumber: s.nextTabNumber,
      };
    })().finally(() => {
      s.ensuring = null;
    });

    return s.ensuring;
  }

  private async registerPopupPage(s: SessionState, popupPage: Page): Promise<void> {
    if (s.knownPages.has(popupPage) || popupPage.isClosed()) return;
    const vp = this.resolveSessionViewport(s);
    await popupPage.setViewportSize(vp);
    await this.registerTabPage(s, popupPage, true);
    this.notifyTabsChanged(s.sessionId);
    if (this.retargetCapture) {
      await this.retargetCapture(s.sessionId).catch(() => undefined);
    }
  }

  private async registerTabPage(s: SessionState, page: Page, activate: boolean): Promise<BrowserTab> {
    s.knownPages.add(page);
    const id = `tab-${s.nextTabNumber}`;
    s.nextTabNumber += 1;
    const tab: BrowserTab = { id, page, loading: false };
    s.tabs.set(id, tab);
    if (activate || !s.activeTabId) {
      s.activeTabId = id;
    }

    this.attachDiagnostics(s, page, tab);

    page.on('close', () => {
      const existed = s.tabs.delete(id);
      if (!existed) return;
      if (s.pendingDialog) {
        s.pendingDialog.resolve({ accept: false });
        const did = s.pendingDialog.id;
        s.pendingDialog = null;
        this.broadcast({ type: 'dialog-closed', id: did }, s.sessionId);
      }
      if (s.activeTabId === id) {
        const next = s.tabs.keys().next().value as string | undefined;
        s.activeTabId = next ?? '';
        if (s.activeTabId && this.retargetCapture) {
          void this.retargetCapture(s.sessionId).catch(() => undefined);
        }
      }
      this.notifyTabsChanged(s.sessionId);
    });

    // Attach WebRTC signaling only when a live browser panel subscriber is active.
    if (s.subscribers.size > 0) {
      await this.ensurePageSignalingReady(s.sessionId, page).catch((error) => {
        console.warn(`[browser] initial signaling setup deferred for ${id}: ${error instanceof Error ? error.message : String(error)}`);
      });
    }

    return tab;
  }

  private async getOrCreateRtcBridge(s: SessionState, page: Page): Promise<PageRtcBridge> {
    let bridgePromise = s.rtcBridgePromises.get(page);
    if (!bridgePromise) {
      bridgePromise = (async () => {
        const cdp = await page.context().newCDPSession(page);
        const bridge: PageRtcBridge = { cdp, contextId: null, closed: false, injecting: null, pumping: false };

        page.once('close', () => {
          bridge.closed = true;
          bridge.contextId = null;
          s.rtcBridgePromises.delete(page);
          void cdp.detach().catch(() => undefined);
        });

        // Page-level navigation tracking only. `Page.enable` is a browser-side
        // subscription: it does NOT attach a debugger to any JavaScript
        // execution context (unlike Runtime.enable) and is undetectable by the
        // target page. Only the top frame's navigation invalidates the
        // isolated world; iframe navigations keep their own frame ids.
        await cdp.send('Page.enable');
        cdp.on('Page.frameNavigated', (evt: { frame?: { id?: string; parentId?: string } }) => {
          if (evt.frame?.id && !evt.frame.parentId) {
            bridge.contextId = null;
          }
        });

        // Long-poll drain pump: reads batched signals out of the isolated
        // world via Runtime.evaluate({ contextId }) — no Runtime domain
        // subscription is ever enabled on this session.
        this.startRtcSignalDrainPump(s, page, bridge);

        return bridge;
      })().catch((error) => {
        s.rtcBridgePromises.delete(page);
        throw error;
      });
      s.rtcBridgePromises.set(page, bridgePromise);
    }
    return bridgePromise;
  }

  private startRtcSignalDrainPump(s: SessionState, page: Page, bridge: PageRtcBridge): void {
    if (bridge.pumping) return;
    bridge.pumping = true;
    void this.runRtcSignalDrainPump(s, page, bridge);
  }

  private async runRtcSignalDrainPump(s: SessionState, page: Page, bridge: PageRtcBridge): Promise<void> {
    try {
      while (!bridge.closed && !page.isClosed()) {
        if (bridge.contextId === null) {
          // (Re)build the isolated world after a top-frame navigation.
          try {
            await this.injectRtcWorld(s, page, bridge);
          } catch {
            await sleep(120);
          }
          continue;
        }
        const contextId = bridge.contextId;
        try {
          const res = await bridge.cdp.send('Runtime.evaluate', {
            contextId,
            expression: 'window.__morikoRtcDrain()',
            awaitPromise: true,
            returnByValue: true,
          });
          if (bridge.closed || page.isClosed()) break;
          if (res.exceptionDetails) {
            bridge.contextId = null;
            continue;
          }
          const batch = (res.result as { value?: unknown } | undefined)?.value;
          if (Array.isArray(batch)) {
            for (const raw of batch) {
              try {
                const parsed = JSON.parse(String(raw)) as Record<string, unknown>;
                if (parsed && typeof parsed === 'object') {
                  this.emitSignaling(s.sessionId, page, parsed);
                }
              } catch {
                // A malformed payload is dropped; the rest of the batch stays valid.
              }
            }
          }
        } catch (error) {
          if (bridge.closed || page.isClosed()) break;
          const message = error instanceof Error ? error.message : String(error);
          if (
            /Cannot find context with specified id|Execution context was destroyed|Target closed|Session (is )?closed|detached/i.test(
              message,
            )
          ) {
            bridge.contextId = null;
            continue;
          }
          await sleep(250);
        }
      }
    } finally {
      bridge.pumping = false;
    }
  }

  private injectRtcWorld(_s: SessionState, _page: Page, bridge: PageRtcBridge): Promise<void> {
    if (!bridge.injecting) {
      bridge.injecting = (async () => {
        const contextId = await this.ensureIsolatedTopContext(bridge);
        // 1) Signal queue prelude: installs __morikoRtcSignal / __morikoRtcDrain
        //    inside this isolated world only. Main world untouched.
        const prelude = await bridge.cdp.send('Runtime.evaluate', {
          contextId,
          expression: RTC_QUEUE_PRELUDE,
          awaitPromise: false,
          returnByValue: true,
        });
        if (prelude.exceptionDetails) {
          bridge.contextId = null;
          const detail =
            (prelude.exceptionDetails as { exception?: { description?: string }; text?: string }).exception
              ?.description ||
            (prelude.exceptionDetails as { text?: string }).text ||
            'Failed to initialize the isolated WebRTC signal queue';
          throw new Error(detail);
        }
        // 2) TAB_CAPTURE_SCRIPT is idempotent (`if (window.__morikoRtc) return;`) and runs
        //    exclusively inside the top-frame isolated world without polluting the main
        //    world or any same-origin / cross-origin iframe.
        const res = await bridge.cdp.send('Runtime.evaluate', {
          contextId,
          expression: TAB_CAPTURE_SCRIPT,
          awaitPromise: false,
          returnByValue: true,
        });
        if (res.exceptionDetails) {
          bridge.contextId = null;
          const detail =
            res.exceptionDetails.exception?.description ||
            res.exceptionDetails.text ||
            'Failed to initialize isolated WebRTC capture script';
          throw new Error(detail);
        }
      })().finally(() => {
        bridge.injecting = null;
      });
    }
    return bridge.injecting;
  }

  private async ensureIsolatedTopContext(bridge: PageRtcBridge): Promise<number> {
    if (bridge.contextId !== null) return bridge.contextId;
    const { frameTree } = await bridge.cdp.send('Page.getFrameTree');
    const topFrameId = frameTree.frame.id;
    const { executionContextId } = await bridge.cdp.send('Page.createIsolatedWorld', {
      frameId: topFrameId,
      worldName: RTC_ISOLATED_WORLD_NAME,
    });
    bridge.contextId = executionContextId;
    return executionContextId;
  }

  async ensurePageSignalingReady(sessionId: string, page: Page): Promise<void> {
    const s = this.getOrCreateState(sessionId);
    if (page.isClosed()) return;
    const bridge = await this.getOrCreateRtcBridge(s, page);
    if (bridge.closed || page.isClosed()) return;

    try {
      await this.injectRtcWorld(s, page, bridge);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/Cannot find context with specified id|Execution context was destroyed/i.test(message) && !page.isClosed()) {
        bridge.contextId = null;
        await this.injectRtcWorld(s, page, bridge);
        return;
      }
      throw error;
    }
  }

  private async drainRtcSignalsSync(
    sessionId: string,
    page: Page,
    bridge: PageRtcBridge,
    contextId: number,
  ): Promise<void> {
    try {
      const res = await bridge.cdp.send('Runtime.evaluate', {
        contextId,
        expression: 'window.__morikoRtcFlushSync ? window.__morikoRtcFlushSync() : []',
        awaitPromise: false,
        returnByValue: true,
      });
      if (res.exceptionDetails) return;
      const batch = (res.result as { value?: unknown } | undefined)?.value;
      if (!Array.isArray(batch)) return;
      for (const raw of batch) {
        try {
          const parsed = JSON.parse(String(raw)) as Record<string, unknown>;
          if (parsed && typeof parsed === 'object') {
            this.emitSignaling(sessionId, page, parsed);
          }
        } catch {
          // A malformed payload is dropped; the rest of the batch stays valid.
        }
      }
    } catch {
      // Best-effort flush: the async pump remains the fallback transport.
    }
  }

  async evalInRtcWorld<T = unknown>(
    sessionId: string,
    page: Page,
    expression: string,
    opts: { createIfMissing?: boolean } = {},
  ): Promise<T | null> {
    const s = this.getOrCreateState(sessionId);
    if (page.isClosed()) return null;

    let bridge: PageRtcBridge;
    if (opts.createIfMissing === false) {
      const existing = s.rtcBridgePromises.get(page);
      if (!existing) return null;
      bridge = await existing;
      if (bridge.closed || bridge.contextId === null || page.isClosed()) return null;
    } else {
      await this.ensurePageSignalingReady(s.sessionId, page);
      const existing = s.rtcBridgePromises.get(page);
      if (!existing) return null;
      bridge = await existing;
      if (bridge.closed || bridge.contextId === null || page.isClosed()) return null;
    }

    const contextId = bridge.contextId;
    try {
      const res = await bridge.cdp.send('Runtime.evaluate', {
        contextId,
        expression,
        awaitPromise: true,
        returnByValue: true,
      });
      // Flush anything signalled during the evaluation before returning. This
      // closes the log()+offer() same-tick race even if the drain pump has not
      // woken up yet.
      await this.drainRtcSignalsSync(sessionId, page, bridge, contextId);
      if (res.exceptionDetails) {
        const detail =
          res.exceptionDetails.exception?.description ||
          res.exceptionDetails.text ||
          'Isolated WebRTC evaluation failed';
        throw new Error(detail);
      }
      return (res.result?.value ?? null) as T | null;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/Cannot find context with specified id|Execution context was destroyed/i.test(message)) {
        if (bridge.contextId === contextId) bridge.contextId = null;
      }
      throw error;
    }
  }

  async getActivePage(sessionId?: string): Promise<Page> {
    const s = this.getOrCreateState(sessionId);
    const session = await this.ensureContext(s.sessionId);
    const current = session.tabs.get(s.activeTabId);
    if (current && !current.page.isClosed()) return current.page;
    const first = session.tabs.values().next().value as BrowserTab | undefined;
    if (first && !first.page.isClosed()) {
      s.activeTabId = first.id;
      return first.page;
    }
    const tab = await this.openInNewTab(s.sessionId);
    return tab.page;
  }

  async getTabPage(tabId: string, sessionId?: string): Promise<Page> {
    const s = this.getOrCreateState(sessionId);
    await this.ensureContext(s.sessionId);
    const tab = s.tabs.get(tabId);
    if (!tab || tab.page.isClosed()) {
      throw new Error(`No tab "${tabId}" exists in session "${s.sessionId}".`);
    }
    if (s.activeTabId !== tab.id) {
      await tab.page.bringToFront?.().catch(() => undefined);
    }
    return tab.page;
  }

  getActiveTabId(sessionId?: string): string | undefined {
    const s = this.sessions.get(normalizeSessionId(sessionId));
    return s?.activeTabId || undefined;
  }

  getTabIdForPage(page: Page, sessionId?: string): string | undefined {
    const s = this.sessions.get(normalizeSessionId(sessionId));
    if (!s) return undefined;
    for (const tab of s.tabs.values()) {
      if (tab.page === page) return tab.id;
    }
    return undefined;
  }

  async openInNewTab(sessionId?: string): Promise<BrowserTab> {
    const s = this.getOrCreateState(sessionId);
    const session = await this.ensureContext(s.sessionId);
    let page: Page;
    s.internalPageCreates += 1;
    try {
      page = await session.context.newPage();
    } finally {
      s.internalPageCreates = Math.max(0, s.internalPageCreates - 1);
    }
    await this.syncPageViewportAndBounds(page, s.sessionId);
    const tab = await this.registerTabPage(s, page, true);
    this.notifyTabsChanged(s.sessionId);
    if (this.retargetCapture) {
      void this.retargetCapture(s.sessionId).catch(() => undefined);
    }
    return tab;
  }

  /**
   * Opens a hidden/ephemeral Playwright Page inside the session context without
   * registering it as a user-visible tab or interrupting the live panel stream.
   */
  async openEphemeralPage(sessionId?: string): Promise<Page> {
    const s = this.getOrCreateState(sessionId);
    const session = await this.ensureContext(s.sessionId);
    s.internalPageCreates += 1;
    try {
      const vp = this.resolveSessionViewport(s);
      const page = await session.context.newPage();
      await page.setViewportSize(vp);
      return page;
    } finally {
      s.internalPageCreates = Math.max(0, s.internalPageCreates - 1);
    }
  }

  async listTabs(sessionId?: string): Promise<Array<{ id: string; url: string; title: string; active: boolean; loading: boolean }>> {
    const s = this.sessions.get(normalizeSessionId(sessionId));
    if (!s || !s.context) return [];
    const out: Array<{ id: string; url: string; title: string; active: boolean; loading: boolean }> = [];
    for (const tab of s.tabs.values()) {
      if (tab.page.isClosed()) continue;
      const title = await tab.page.title().catch(() => '');
      out.push({
        id: tab.id,
        url: tab.page.url() || 'about:blank',
        title,
        active: tab.id === s.activeTabId,
        loading: tab.loading,
      });
    }
    return out;
  }

  async switchTo(tabId: string, sessionId?: string): Promise<Page> {
    const s = this.getOrCreateState(sessionId);
    await this.ensureContext(s.sessionId);
    const tab = s.tabs.get(tabId);
    if (!tab || tab.page.isClosed()) {
      throw new Error(`No tab "${tabId}" exists.`);
    }
    const vp = this.resolveSessionViewport(s);
    s.activeTabId = tabId;
    await tab.page.bringToFront();
    await tab.page.setViewportSize(vp);
    this.notifyTabsChanged(s.sessionId);
    if (this.retargetCapture) {
      void this.retargetCapture(s.sessionId).catch(() => undefined);
    }
    return tab.page;
  }

  async closePage(tabId: string, sessionId?: string): Promise<void> {
    const s = this.getOrCreateState(sessionId);
    const tab = s.tabs.get(tabId);
    if (!tab) return;
    s.tabs.delete(tabId);
    const wasActive = s.activeTabId === tabId;
    if (!tab.page.isClosed()) {
      await tab.page.close().catch(() => undefined);
    }
    if (wasActive) {
      const next = s.tabs.keys().next().value as string | undefined;
      s.activeTabId = next ?? '';
    }
    this.notifyTabsChanged(s.sessionId);
    if (wasActive && s.activeTabId && this.retargetCapture) {
      void this.retargetCapture(s.sessionId).catch(() => undefined);
    }
  }

  assertUrl(raw: string, allowPublic = true, sessionId?: string): URL {
    void sessionId;
    const url = assertAllowedTarget(raw, allowPublic);
    const policy = this.domainPolicy;
    if (policy?.block?.some((pat) => matchHostGlob(url.hostname, pat))) {
      throw new Error(`URL blocked by ~/.moriko/browser-policy.json blocklist (${url.hostname}).`);
    }
    if (policy?.allow?.length && !policy.allow.some((pat) => matchHostGlob(url.hostname, pat))) {
      throw new Error(`URL not permitted by ~/.moriko/browser-policy.json allowlist (${url.hostname}).`);
    }
    return url;
  }

  loadDomainPolicy(): void {
    try {
      const file = path.join(morikoHome, 'browser-policy.json');
      if (!fs.existsSync(file)) {
        this.domainPolicy = null;
        return;
      }
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as { allow?: unknown; block?: unknown };
      const allow = Array.isArray(parsed.allow)
        ? parsed.allow.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
        : undefined;
      const block = Array.isArray(parsed.block)
        ? parsed.block.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
        : undefined;
      this.domainPolicy = allow?.length || block?.length ? { allow, block } : null;
    } catch {
      this.domainPolicy = null;
    }
  }

  setDomainPolicy(policy: { allow?: string[]; block?: string[] } | null): void {
    this.domainPolicy = policy;
  }

  getDomainPolicy(): { allow?: string[]; block?: string[] } | null {
    return this.domainPolicy;
  }

  logAction(action: string, detail: string, sessionId?: string): void {
    const s = this.getOrCreateState(sessionId);
    s.lastActionTs = Date.now();
    s.auditLog.push({ ts: s.lastActionTs, action, detail });
    if (s.auditLog.length > BrowserManager.AUDIT_CAP) {
      s.auditLog.splice(0, s.auditLog.length - BrowserManager.AUDIT_CAP);
    }
  }

  getAuditLog(sessionId?: string): Array<{ ts: number; action: string; detail: string }> {
    return [...this.getOrCreateState(sessionId).auditLog];
  }

  private attachDiagnostics(s: SessionState, page: Page, tab: BrowserTab): void {
    page.on('console', (msg: { type(): string; text(): string }) => {
      const type = msg.type();
      if (type === 'error' || type === 'warning') {
        this.pushDiag(s, { tabId: tab.id, kind: 'console', text: `${type}: ${msg.text()}` });
      }
    });
    page.on('pageerror', (err: unknown) => {
      this.pushDiag(s, { tabId: tab.id, kind: 'pageerror', text: String(err) });
    });
    page.on('dialog', (dialog) => {
      if (s.takeoverActive && s.subscribers.size > 0) {
        if (s.pendingDialog) {
          s.pendingDialog.resolve({ accept: false });
          const oldId = s.pendingDialog.id;
          s.pendingDialog = null;
          this.broadcast({ type: 'dialog-closed', id: oldId }, s.sessionId);
        }
        const id = crypto.randomUUID().slice(0, 12);
        const dialogType = dialog.type();
        const message = dialog.message().slice(0, 1000);
        const defaultValue = dialog.defaultValue().slice(0, 400);
        void new Promise<{ accept: boolean; text?: string }>((resolve) => {
          s.pendingDialog = { id, dialogType, message, defaultValue, resolve };
          this.broadcast(
            { type: 'dialog-open', id, dialogType, message, defaultValue },
            s.sessionId,
          );
        })
          .then(async (decision) => {
            if (decision.accept) {
              await dialog.accept(decision.text);
            } else {
              await dialog.dismiss();
            }
          })
          .catch(() => {
            void dialog.dismiss().catch(() => undefined);
          });
        return;
      }

      const p = s.dialogPolicy;
      const summary = `dialog ${dialog.type()}: "${dialog.message().slice(0, 240)}" → ${p?.action === 'accept' ? 'accepted' : p?.action === 'dismiss' ? 'dismissed' : 'dismissed (default)'}`;
      this.pushDiag(s, { tabId: tab.id, kind: 'console', text: summary });
      void (p?.action === 'accept' ? dialog.accept(p.text) : dialog.dismiss()).catch(() => undefined);
    });

    page.on('filechooser', (chooser) => {
      if (!s.takeoverActive || s.subscribers.size === 0) return;
      const id = crypto.randomUUID().slice(0, 12);
      s.pendingFileChooser = { id, multiple: chooser.isMultiple(), chooser };
      this.broadcast({ type: 'file-chooser', id, multiple: chooser.isMultiple() }, s.sessionId);
    });

    page.on('download', (download) => {
      if (s.agentDownloadDepth > 0) return;
      void this.captureUserDownload(s, download);
    });

    page.on('response', (res) => {
      const status = res.status();
      const url = res.url();
      if (status >= 400) {
        this.pushDiag(s, { tabId: tab.id, kind: 'http', text: `HTTP ${status} ${url}` });
      }
      try {
        const req = res.request();
        const headers = res.headers();
        const rawLen = headers['content-length'];
        const bytes = rawLen ? Number.parseInt(rawLen, 10) || 0 : 0;
        const mimeType = (headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
        s.networkBuffer.push({
          seq: s.nextNetSeq++,
          ts: Date.now(),
          tabId: tab.id,
          url,
          method: req.method(),
          resourceType: req.resourceType(),
          status,
          mimeType,
          bytes,
          fromCache: status === 304,
        });
        if (s.networkBuffer.length > BrowserManager.NETWORK_CAP) {
          s.networkBuffer.splice(0, s.networkBuffer.length - BrowserManager.NETWORK_CAP);
        }
      } catch {
      }
    });

    page.on('request', (req) => {
      if (req.isNavigationRequest() && req.frame() === page.mainFrame()) {
        tab.loading = true;
        if (s.activeTabId === tab.id) {
          this.broadcast({ type: 'nav-state', loading: true, url: page.url() }, s.sessionId);
        }
      }
    });

    const markIdle = () => {
      if (!tab.loading) return;
      tab.loading = false;
      this.schedulePersistStorage(s);
      this.notifyTabsChanged(s.sessionId);
      if (s.activeTabId === tab.id) {
        this.broadcast({ type: 'nav-state', loading: false, url: page.url() }, s.sessionId);
      }
    };
    page.on('load', markIdle);
    page.on('domcontentloaded', () => {
      this.notifyTabsChanged(s.sessionId);
      if (this.signalingSink && s.subscribers.size > 0) {
        this.signalingSink({ type: '__pageNavigated', __page: page, __sessionId: s.sessionId });
      }
    });

    page.on('framenavigated', (frame) => {
      if (frame !== page.mainFrame()) return;
      this.schedulePersistStorage(s);
      this.notifyTabsChanged(s.sessionId);
      if (s.activeTabId === tab.id) {
        this.broadcast({ type: 'nav-state', loading: tab.loading, url: page.url() }, s.sessionId);
      }
    });
  }

  private async captureUserDownload(
    s: SessionState,
    download: import('playwright-core').Download,
  ): Promise<void> {
    const id = crypto.randomUUID().slice(0, 12);
    const rawName = download.suggestedFilename() || 'download.bin';
    const filename = rawName.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 80) || 'download.bin';
    const dir = path.join(morikoHome, 'browser-downloads', sanitizeSessionPathSegment(s.sessionId));
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(dir, `${id}-${filename}`);
    const url = download.url();
    try {
      await download.saveAs(target);
      const size = fs.existsSync(target) ? fs.statSync(target).size : 0;
      const entry: BrowserDownloadEntry = {
        id,
        filename,
        path: target,
        size,
        url,
        ts: Date.now(),
        status: 'done',
      };
      s.downloads.set(id, entry);
      this.broadcast(
        {
          type: 'download-complete',
          id,
          filename,
          size,
          url,
          downloadUrl: `/api/agent/browser/download/${encodeURIComponent(s.sessionId)}/${encodeURIComponent(id)}`,
        },
        s.sessionId,
      );
    } catch (error) {
      const entry: BrowserDownloadEntry = {
        id,
        filename,
        path: target,
        size: 0,
        url,
        ts: Date.now(),
        status: 'failed',
        error: error instanceof Error ? error.message : String(error),
      };
      s.downloads.set(id, entry);
      this.broadcast(
        {
          type: 'download-failed',
          id,
          filename,
          error: entry.error,
        },
        s.sessionId,
      );
    }
  }

  beginAgentDownload(sessionId?: string): () => void {
    const s = this.getOrCreateState(sessionId);
    s.agentDownloadDepth += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      s.agentDownloadDepth = Math.max(0, s.agentDownloadDepth - 1);
    };
  }

  getDownload(downloadId: string, sessionId?: string): BrowserDownloadEntry | undefined {
    return this.sessions.get(normalizeSessionId(sessionId))?.downloads.get(downloadId);
  }

  respondToDialog(
    dialogId: string,
    accept: boolean,
    promptText?: string,
    sessionId?: string,
  ): boolean {
    const s = this.getOrCreateState(sessionId);
    if (!s.pendingDialog) return false;
    if (dialogId && s.pendingDialog.id !== dialogId) return false;
    const pending = s.pendingDialog;
    s.pendingDialog = null;
    pending.resolve({ accept, text: promptText });
    this.broadcast({ type: 'dialog-closed', id: pending.id }, s.sessionId);
    return true;
  }

  async uploadFileChooser(
    chooserId: string,
    files: Array<{ name: string; mimeType?: string; bufferBase64: string }>,
    sessionId?: string,
  ): Promise<void> {
    const s = this.getOrCreateState(sessionId);
    const pending = s.pendingFileChooser;
    if (!pending || (chooserId && pending.id !== chooserId)) return;
    s.pendingFileChooser = null;
    const payload = files.slice(0, 10).map((f) => ({
      name: String(f.name || 'file.bin').slice(0, 180),
      mimeType: String(f.mimeType || 'application/octet-stream'),
      buffer: Buffer.from(f.bufferBase64, 'base64'),
    }));
    await pending.chooser.setFiles(payload);
    this.broadcast({ type: 'file-chooser-closed', id: pending.id }, s.sessionId);
  }

  async cancelFileChooser(chooserId: string, sessionId?: string): Promise<void> {
    const s = this.getOrCreateState(sessionId);
    const pending = s.pendingFileChooser;
    if (!pending || (chooserId && pending.id !== chooserId)) return;
    s.pendingFileChooser = null;
    await pending.chooser.setFiles([]).catch(() => undefined);
    this.broadcast({ type: 'file-chooser-closed', id: pending.id }, s.sessionId);
  }

  /**
   * Attaches the DOM MutationObserver ONLY on-demand when browser_watch runs,
   * eliminating continuous background DOM overhead on regular pages.
   */
  async enableWatchObserver(page: Page, selector?: string): Promise<void> {
    if (page.isClosed()) return;
    await page.evaluate(
      `((sel) => {
        try {
          if (typeof globalThis.__morikoMutationsStop === 'function') {
            globalThis.__morikoMutationsStop();
          }
          const target = (sel ? document.querySelector(sel) : null) || document.documentElement;
          if (!target) return;
          const state = { count: 0, lastText: '', attrChanges: [] };
          globalThis.__morikoMutations = state;
          const obs = new MutationObserver((muts) => {
            state.count += muts.length;
            for (const m of muts) {
              if (m.addedNodes && m.addedNodes.length) {
                state.lastText = (m.addedNodes[0].textContent || '').trim().slice(0, 240);
              }
              if (m.type === 'attributes' && m.attributeName && m.target && m.target.nodeType === 1) {
                const el = m.target;
                state.attrChanges.push({
                  tag: el.tagName.toLowerCase(),
                  id: el.id || undefined,
                  attr: m.attributeName,
                  from: m.oldValue,
                  to: el.getAttribute(m.attributeName),
                });
              }
            }
          });
          obs.observe(target, { childList: true, subtree: true, characterData: true, attributes: true, attributeOldValue: true });
          globalThis.__morikoMutationsStop = () => {
            try { obs.disconnect(); } catch {}
            delete globalThis.__morikoMutationsStop;
          };
        } catch {}
      })(${JSON.stringify(selector ?? '')})`,
    ).catch(() => undefined);
  }

  async disableWatchObserver(page: Page): Promise<void> {
    if (page.isClosed()) return;
    await page.evaluate(
      `(() => {
        try {
          if (typeof globalThis.__morikoMutationsStop === 'function') {
            globalThis.__morikoMutationsStop();
          }
          delete globalThis.__morikoMutations;
        } catch {}
      })()`,
    ).catch(() => undefined);
  }

  private pushDiag(s: SessionState, entry: { tabId?: string; kind: 'console' | 'pageerror' | 'http'; text: string }): void {
    s.diagBuffer.push({ seq: s.nextDiagSeq++, ts: Date.now(), ...entry });
    if (s.diagBuffer.length > BrowserManager.DIAG_CAP) {
      s.diagBuffer.splice(0, s.diagBuffer.length - BrowserManager.DIAG_CAP);
    }
  }

  getDiagnosticsCursor(sessionId?: string): number {
    const s = this.getOrCreateState(sessionId);
    return s.nextDiagSeq - 1;
  }

  getNetworkCursor(sessionId?: string): number {
    const s = this.getOrCreateState(sessionId);
    return s.nextNetSeq - 1;
  }

  getDiagnosticsSinceSeq(
    afterSeq: number,
    options?: { tabId?: string; allTabs?: boolean },
    sessionId?: string,
  ): DiagnosticEntry[] {
    const s = this.getOrCreateState(sessionId);
    const filterTab = options?.allTabs ? undefined : (options?.tabId || s.activeTabId || undefined);
    return s.diagBuffer.filter((e) => e.seq > afterSeq && (!filterTab || !e.tabId || e.tabId === filterTab));
  }

  getNetworkSinceSeq(
    afterSeq: number,
    options?: { tabId?: string; allTabs?: boolean },
    sessionId?: string,
  ): NetworkResourceEntry[] {
    const s = this.getOrCreateState(sessionId);
    const filterTab = options?.allTabs ? undefined : (options?.tabId || s.activeTabId || undefined);
    return s.networkBuffer.filter((e) => e.seq > afterSeq && (!filterTab || e.tabId === filterTab));
  }

  getDiagnostics(
    sinceTs?: number,
    sessionId?: string,
    options?: { tabId?: string; allTabs?: boolean },
  ): {
    sinceTs: number;
    tabId?: string;
    console: Array<{ ts: number; text: string; tabId?: string }>;
    pageErrors: Array<{ ts: number; text: string; tabId?: string }>;
    http: Array<{ ts: number; text: string; tabId?: string }>;
  } {
    const s = this.getOrCreateState(sessionId);
    const since = sinceTs ?? s.lastActionTs;
    const filterTab = options?.allTabs ? undefined : (options?.tabId || s.activeTabId || undefined);
    const pick = (kind: DiagnosticEntry['kind']) =>
      s.diagBuffer
        .filter((e) => e.ts >= since && e.kind === kind && (!filterTab || !e.tabId || e.tabId === filterTab))
        .map((e) => ({ ts: e.ts, text: e.text, ...(e.tabId ? { tabId: e.tabId } : {}) }));
    return {
      sinceTs: since,
      ...(filterTab ? { tabId: filterTab } : {}),
      console: pick('console'),
      pageErrors: pick('pageerror'),
      http: pick('http'),
    };
  }

  getNetworkLog(
    options?: { tabId?: string; types?: string[]; query?: string; limit?: number; clear?: boolean },
    sessionId?: string,
  ): { totalCaptured: number; entries: NetworkResourceEntry[] } {
    const s = this.getOrCreateState(sessionId);
    const totalCaptured = s.networkBuffer.length;
    let entries = [...s.networkBuffer];
    if (options?.tabId) {
      entries = entries.filter((entry) => entry.tabId === options.tabId);
    }
    if (options?.types && options.types.length > 0) {
      const allowed = new Set(options.types.map((t) => t.toLowerCase()));
      entries = entries.filter((entry) => allowed.has(entry.resourceType.toLowerCase()));
    }
    if (options?.query) {
      const needle = options.query.toLowerCase();
      entries = entries.filter(
        (entry) =>
          entry.url.toLowerCase().includes(needle) ||
          entry.mimeType.toLowerCase().includes(needle),
      );
    }
    const rawLimit = options?.limit;
    const sliced = rawLimit === 0
      ? entries
      : entries.slice(-Math.max(1, Math.round(rawLimit ?? 60)));
    if (options?.clear) s.networkBuffer.length = 0;
    return { totalCaptured, entries: sliced };
  }

  setDialogPolicy(
    policy: { action: 'accept' | 'dismiss' | 'default'; text?: string } | null,
    sessionId?: string,
  ): void {
    this.getOrCreateState(sessionId).dialogPolicy = policy;
  }

  getDialogPolicy(sessionId?: string): { action: 'accept' | 'dismiss' | 'default'; text?: string } | null {
    return this.getOrCreateState(sessionId).dialogPolicy;
  }

  moveUserCursor(x: number, y: number, sessionId?: string): void {
    const s = this.getOrCreateState(sessionId);
    s.userCursor = { x, y, visible: true };
    this.broadcast({ type: 'userCursor', x: s.userCursor.x, y: s.userCursor.y, visible: true }, s.sessionId);
  }

  getUserCursor(sessionId?: string): { x: number; y: number; visible: boolean } {
    return { ...this.getOrCreateState(sessionId).userCursor };
  }

  pushAnnotation(a: { x: number; y: number; w: number; h: number }, sessionId?: string): void {
    const s = this.getOrCreateState(sessionId);
    s.annotations.push({ type: 'rect', ...a, ts: Date.now() });
    if (s.annotations.length > 50) s.annotations.shift();
  }

  takeAnnotations(sessionId?: string): Array<{ type: 'rect'; x: number; y: number; w: number; h: number; ts: number }> {
    const s = this.getOrCreateState(sessionId);
    return s.annotations.splice(0, s.annotations.length);
  }

  getCachedDom<T>(key: string, url: string, sessionId?: string): T | undefined {
    const s = this.getOrCreateState(sessionId);
    const hit = s.domCache.get(key);
    if (!hit) return undefined;
    if (hit.url !== url || Date.now() - hit.ts > BrowserManager.DOM_CACHE_TTL_MS) {
      s.domCache.delete(key);
      return undefined;
    }
    return hit.value as T;
  }

  putCachedDom(key: string, url: string, value: unknown, sessionId?: string): void {
    const s = this.getOrCreateState(sessionId);
    s.domCache.set(key, { url, ts: Date.now(), value });
  }

  invalidateDomCache(sessionId?: string): void {
    this.getOrCreateState(sessionId).domCache.clear();
  }

  private scriptsFile(): string {
    return path.join(morikoHome, 'browser-scripts.json');
  }

  private loadScripts(): Array<{ name: string; matches: string; script: string }> {
    if (this.storedScripts) return this.storedScripts;
    try {
      const file = this.scriptsFile();
      if (!fs.existsSync(file)) {
        this.storedScripts = [];
        return this.storedScripts;
      }
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
      this.storedScripts = Array.isArray(parsed)
        ? parsed.filter(
            (x): x is { name: string; matches: string; script: string } =>
              Boolean(x) &&
              typeof (x as { name?: unknown }).name === 'string' &&
              typeof (x as { matches?: unknown }).matches === 'string' &&
              typeof (x as { script?: unknown }).script === 'string',
          )
        : [];
      return this.storedScripts;
    } catch {
      this.storedScripts = [];
      return this.storedScripts;
    }
  }

  private saveScripts(): void {
    fs.mkdirSync(morikoHome, { recursive: true });
    fs.writeFileSync(this.scriptsFile(), JSON.stringify(this.storedScripts ?? [], null, 2), 'utf8');
  }

  private wrapScript(entry: { matches: string; script: string }): string {
    return `(() => {
      try {
        const pattern = ${JSON.stringify(entry.matches)};
        const escaped = pattern.replace(/[.+?^\${}()|[\\]\\\\]/g, '\\\\$&').replace(/\\*/g, '.*');
        if (!new RegExp('^' + escaped + '$', 'i').test(location.href)) return;
        ${entry.script}
      } catch {}
    })();`;
  }

  async installScript(
    entry: { name: string; matches: string; script: string },
    sessionId?: string,
  ): Promise<void> {
    const list = this.loadScripts();
    const idx = list.findIndex((x) => x.name === entry.name);
    if (idx >= 0) list[idx] = entry;
    else list.push(entry);
    this.storedScripts = list;
    this.saveScripts();
    const sid = normalizeSessionId(sessionId);
    const s = this.sessions.get(sid);
    if (s?.context) {
      await s.context.addInitScript(this.wrapScript(entry)).catch(() => undefined);
    }
  }

  listScripts(): Array<{ name: string; matches: string; script: string }> {
    return [...this.loadScripts()];
  }

  removeScript(name: string): boolean {
    const list = this.loadScripts();
    const before = list.length;
    this.storedScripts = list.filter((x) => x.name !== name);
    if (this.storedScripts.length === before) return false;
    this.saveScripts();
    return true;
  }

  private macrosDir(): string {
    return path.join(morikoHome, 'browser-macros');
  }

  startRecording(name: string, sessionId?: string): void {
    const s = this.getOrCreateState(sessionId);
    const now = Date.now();
    s.activeRecording = { name, startedAt: now, lastTs: now, steps: [] };
  }

  isRecording(sessionId?: string): boolean {
    return Boolean(this.getOrCreateState(sessionId).activeRecording);
  }

  private pushRecordedStep(s: SessionState, step: Record<string, unknown>): void {
    if (!s.activeRecording) return;
    const now = Date.now();
    const dt = Math.min(5000, Math.max(0, now - s.activeRecording.lastTs));
    s.activeRecording.lastTs = now;
    s.activeRecording.steps.push({ ...step, dt });
  }

  stopRecording(sessionId?: string): { file: string; steps: number } | null {
    const s = this.getOrCreateState(sessionId);
    const rec = s.activeRecording;
    if (!rec) return null;
    s.activeRecording = null;
    const dir = this.macrosDir();
    fs.mkdirSync(dir, { recursive: true });
    const safe = rec.name.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 60) || 'macro';
    const file = path.join(dir, `${safe}.json`);
    fs.writeFileSync(file, JSON.stringify({ name: rec.name, startedAt: rec.startedAt, steps: rec.steps }, null, 2), 'utf8');
    return { file, steps: rec.steps.length };
  }

  loadMacro(name: string): Array<Record<string, unknown>> | null {
    try {
      const safe = name.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 60) || 'macro';
      const parsed = JSON.parse(fs.readFileSync(path.join(this.macrosDir(), `${safe}.json`), 'utf8')) as {
        steps?: Array<Record<string, unknown>>;
      };
      return Array.isArray(parsed.steps) ? parsed.steps : null;
    } catch {
      return null;
    }
  }

  registerTransport(hooks: {
    retarget: (sessionId: string) => Promise<void>;
    resize?: (sessionId: string, width: number, height: number) => Promise<void>;
    onSignaling: (msg: Record<string, unknown>) => void;
    stopSession?: (sessionId: string) => Promise<void>;
  }): void {
    this.retargetCapture = hooks.retarget;
    this.resizeCapture = hooks.resize ?? null;
    this.signalingSink = hooks.onSignaling;
    this.stopTransportSession = hooks.stopSession ?? null;
  }

  emitSignaling(sessionId: string, page: Page, msg: Record<string, unknown>): void {
    if (this.signalingSink) {
      this.signalingSink({ ...msg, __page: page, __sessionId: normalizeSessionId(sessionId) });
    }
  }

  private cleanupSessionContext(s: SessionState): void {
    for (const ctrl of s.agentAbortControllers) {
      ctrl.abort(new Error('Browser session closed'));
    }
    s.agentAbortControllers.clear();
    if (s.pendingDialog) {
      s.pendingDialog.resolve({ accept: false });
      s.pendingDialog = null;
    }
    s.pendingFileChooser = null;
    s.context = null;
    s.activeEngine = null;
    s.tabs.clear();
    s.activeTabId = '';
    s.cursor.visible = false;
    s.mouseButtonsDown.clear();
    s.mouseDownAt.clear();
    s.pendingMove = null;
    s.pendingScroll = null;
    s.domCache.clear();
  }

  getEngineMode(sessionId?: string): BrowserEngineMode {
    if (sessionId !== undefined) {
      const sid = normalizeSessionId(sessionId);
      const override = this.engineBySession.get(sid);
      if (override) return override;
    }
    return getDefaultBrowserEngine();
  }

  getActiveSessionEngine(sessionId?: string): BrowserEngineMode | null {
    const s = this.sessions.get(normalizeSessionId(sessionId));
    return s && s.context ? s.activeEngine : null;
  }

  getEngineStatus(sessionId?: string): BrowserEngineStatus {
    const hasSession = typeof sessionId === 'string' && sessionId.trim().length > 0;
    const sid = hasSession ? normalizeSessionId(sessionId) : null;
    const engine = this.getEngineMode(sid ?? undefined);
    const activeEngine = sid ? this.getActiveSessionEngine(sid) : this.getActiveSessionEngine();
    const caps = getEngineCapabilities();
    const identity = getBrowserIdentity(activeEngine ?? engine);
    return {
      engine,
      defaultEngine: caps.defaultEngine,
      activeEngine,
      sessionId: sid,
      live: sid ? this.isLive(sid) : [...this.sessions.values()].some((st) => Boolean(st.context && st.tabs.size > 0)),
      identity,
      availableEngines: caps.availableEngines,
      nativeChrome: caps.nativeChrome,
    };
  }

  async setEngineMode(
    mode: BrowserEngineMode,
    options: { sessionId?: string; persistDefault?: boolean; relaunch?: boolean } = {},
  ): Promise<BrowserEngineStatus> {
    const hasSession = typeof options.sessionId === 'string' && options.sessionId.trim().length > 0;
    const sid = hasSession ? normalizeSessionId(options.sessionId) : undefined;
    const persistDefault = options.persistDefault !== false;
    const relaunch = options.relaunch !== false;

    if (persistDefault) {
      setDefaultBrowserEngine(mode);
    }
    if (sid) {
      this.engineBySession.set(sid, mode);
    } else {
      // Global switch updates default preference and aligns existing session overrides.
      this.engineBySession.clear();
    }

    const targetSessions: SessionState[] = [];
    if (sid) {
      const existing = this.sessions.get(sid);
      if (existing) targetSessions.push(existing);
    } else {
      for (const st of this.sessions.values()) {
        if (st.context || st.subscribers.size > 0) {
          targetSessions.push(st);
        }
      }
    }

    for (const s of targetSessions) {
      if (s.ensuring) {
        await s.ensuring.catch(() => undefined);
      }
      const wasLive = Boolean(s.context && s.tabs.size > 0);
      const hadSubscribers = s.subscribers.size > 0;
      const needsRelaunch = Boolean(s.context && s.activeEngine !== mode);

      if (!needsRelaunch) {
        if (hadSubscribers) {
          this.broadcast(
            {
              type: 'engineChange',
              engine: mode,
              switching: false,
              status: this.getEngineStatus(s.sessionId),
            },
            s.sessionId,
          );
        }
        continue;
      }

      const activeTab = s.tabs.get(s.activeTabId);
      const prevUrl =
        activeTab && !activeTab.page.isClosed() && /^https?:\/\//i.test(activeTab.page.url())
          ? activeTab.page.url()
          : '';

      if (hadSubscribers) {
        this.broadcast(
          {
            type: 'engineChange',
            engine: mode,
            switching: true,
            status: this.getEngineStatus(s.sessionId),
          },
          s.sessionId,
        );
      }

      await this.closeSessionInternal(s.sessionId, { broadcastShutdown: false });

      if (relaunch && (wasLive || hadSubscribers)) {
        try {
          await this.ensureContext(s.sessionId);
          if (prevUrl) {
            const page = await this.getActivePage(s.sessionId);
            await page.goto(prevUrl, { waitUntil: 'commit', timeout: 25_000 }).catch(() => undefined);
            await page.waitForLoadState('domcontentloaded', { timeout: 10_000 }).catch(() => undefined);
          }
          this.notifyTabsChanged(s.sessionId);
          if (hadSubscribers && this.retargetCapture) {
            await this.retargetCapture(s.sessionId).catch(() => undefined);
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (hadSubscribers) {
            this.broadcast({ type: 'error', message: `Failed to switch browser engine to ${mode}: ${message}` }, s.sessionId);
            this.broadcast(
              {
                type: 'engineChange',
                engine: this.getEngineMode(s.sessionId),
                switching: false,
                status: this.getEngineStatus(s.sessionId),
              },
              s.sessionId,
            );
          }
          throw error;
        }
      }

      if (hadSubscribers) {
        this.broadcast(
          {
            type: 'engineChange',
            engine: mode,
            switching: false,
            status: this.getEngineStatus(s.sessionId),
          },
          s.sessionId,
        );
      }
    }

    return this.getEngineStatus(sid);
  }

  async close(sessionId?: string): Promise<void> {
    if (sessionId === undefined) {
      for (const sid of [...this.sessions.keys()]) {
        await this.closeSession(sid);
      }
      return;
    }
    await this.closeSession(normalizeSessionId(sessionId));
  }

  private async closeSessionInternal(sessionId: string, opts: { broadcastShutdown: boolean }): Promise<void> {
    const sid = normalizeSessionId(sessionId);
    const s = this.sessions.get(sid);
    if (!s) return;
    if (this.stopTransportSession) {
      await this.stopTransportSession(sid).catch(() => undefined);
    }
    const ctx = s.context;
    if (ctx) await this.persistStorage(s);
    this.cleanupSessionContext(s);
    if (ctx) {
      await ctx.close().catch(() => undefined);
    }
    if (opts.broadcastShutdown) {
      this.broadcast({ type: 'shutdown', reason: 'closed' }, sid);
    }
  }

  async closeSession(sessionId: string): Promise<void> {
    await this.closeSessionInternal(sessionId, { broadcastShutdown: true });
  }

  isWebAccessOn(sessionId?: string): boolean {
    const sid = normalizeSessionId(sessionId);
    const val = this.webAccessBySession.get(sid);
    return val !== false;
  }

  async setWebAccess(on: boolean, sessionId?: string): Promise<void> {
    const sid = normalizeSessionId(sessionId);
    this.webAccessBySession.set(sid, on);
    if (!on) {
      await this.closeSession(sid);
    }
  }

  isLive(sessionId?: string): boolean {
    const s = this.sessions.get(normalizeSessionId(sessionId));
    return Boolean(s && s.context && s.tabs.size > 0);
  }

  getCursor(sessionId?: string): BrowserCursor {
    return { ...this.getOrCreateState(sessionId).cursor };
  }

  async moveCursor(x: number, y: number, steps = 1, sessionId?: string): Promise<BrowserCursor> {
    const s = this.getOrCreateState(sessionId);
    const vp = this.resolveSessionViewport(s);
    const page = await this.getActivePage(s.sessionId);
    const clampedX = Math.max(0, Math.min(vp.width, x));
    const clampedY = Math.max(0, Math.min(vp.height, y));
    await page.mouse.move(clampedX, clampedY, { steps: Math.max(1, steps) });
    s.cursor = { x: clampedX, y: clampedY, visible: true };
    this.broadcast({ type: 'cursorMove', x: clampedX, y: clampedY, visible: true }, s.sessionId);
    return { ...s.cursor };
  }

  /**
   * Standard agent-initiated click with smooth pointer movement so the live
   * browser panel cursor overlay reflects real motion into the target point.
   */
  async performAgentClick(
    x: number,
    y: number,
    options?: { button?: 'left' | 'right' | 'middle'; clickCount?: number },
    sessionId?: string,
  ): Promise<{ x: number; y: number; holdMs: number }> {
    const s = this.getOrCreateState(sessionId);
    const vp = this.resolveSessionViewport(s);
    const page = await this.getActivePage(s.sessionId);
    const button = options?.button ?? 'left';
    const clickCount = Math.max(1, Math.round(options?.clickCount ?? 1));
    const cx = Math.max(0, Math.min(vp.width, x));
    const cy = Math.max(0, Math.min(vp.height, y));

    await this.glideCursor(page, cx, cy);
    await sleep(20);

    let holdMs = 0;
    for (let click = 0; click < clickCount; click += 1) {
      if (click > 0) await sleep(55);
      await page.mouse.down({ button });
      s.mouseButtonsDown.add(button);
      holdMs = takeoverHoldMs();
      await sleep(holdMs);
      await page.mouse.up({ button });
      s.mouseButtonsDown.delete(button);
    }

    s.cursor = { x: cx, y: cy, visible: true };
    this.broadcast({ type: 'cursorMove', x: cx, y: cy, visible: true }, s.sessionId);
    this.broadcastClick(cx, cy, s.sessionId);
    this.schedulePersistStorage(s, 800);
    return { x: Math.round(cx), y: Math.round(cy), holdMs };
  }

  hideCursor(sessionId?: string): void {
    const s = this.getOrCreateState(sessionId);
    s.cursor.visible = false;
    this.broadcast({ type: 'cursorMove', x: s.cursor.x, y: s.cursor.y, visible: false }, s.sessionId);
  }

  subscribe(sub: PanelSubscriber, sessionId?: string): void {
    this.getOrCreateState(sessionId).subscribers.add(sub);
  }

  unsubscribe(sub: PanelSubscriber, sessionId?: string): void {
    this.getOrCreateState(sessionId).subscribers.delete(sub);
  }

  subscriberCount(sessionId?: string): number {
    return this.getOrCreateState(sessionId).subscribers.size;
  }

  broadcast(message: Record<string, unknown>, sessionId?: string): void {
    const s = this.sessions.get(normalizeSessionId(sessionId));
    if (!s || s.subscribers.size === 0) return;
    const payload = JSON.stringify(message);
    for (const sub of s.subscribers) {
      if (sub.readyState === WS_OPEN) {
        try {
          sub.send(payload);
        } catch {
        }
      }
    }
  }

  broadcastClick(x: number, y: number, sessionId?: string): void {
    const s = this.getOrCreateState(sessionId);
    const vp = this.resolveSessionViewport(s);
    const cx = Math.max(0, Math.min(vp.width, x));
    const cy = Math.max(0, Math.min(vp.height, y));
    this.broadcast({ type: 'cursorClick', x: cx, y: cy }, s.sessionId);
  }

  broadcastDrag(
    fromX: number,
    fromY: number,
    toX: number,
    toY: number,
    button: 'left' | 'right' | 'middle',
    points?: Array<{ x: number; y: number }>,
    sessionId?: string,
  ): void {
    const s = this.getOrCreateState(sessionId);
    const pts = points ?? [{ x: fromX, y: fromY }, { x: toX, y: toY }];
    this.broadcast({ type: 'cursorDrag', fromX, fromY, toX, toY, button, points: pts }, s.sessionId);
  }

  setWatchSnapshot(
    selector: string,
    snapshot: { html: string; text: string; cls: string; exists: boolean } | null | undefined,
    sessionId?: string,
  ): void {
    const s = this.getOrCreateState(sessionId);
    if (snapshot === undefined) s.watchSnapshots.delete(selector);
    else s.watchSnapshots.set(selector, snapshot);
  }

  getWatchSnapshot(
    selector: string,
    sessionId?: string,
  ): { found: boolean; snapshot: { html: string; text: string; cls: string; exists: boolean } | null | undefined } {
    const s = this.getOrCreateState(sessionId);
    if (!s.watchSnapshots.has(selector)) return { found: false, snapshot: undefined };
    return { found: true, snapshot: s.watchSnapshots.get(selector) };
  }

  listWatched(sessionId?: string): { selector: string; snapshot: { html: string; text: string; cls: string; exists: boolean } | null } | undefined {
    const s = this.getOrCreateState(sessionId);
    const first = s.watchSnapshots.entries().next().value as
      | [string, { html: string; text: string; cls: string; exists: boolean } | null]
      | undefined;
    if (!first) return undefined;
    return { selector: first[0], snapshot: first[1] };
  }

  clearWatchSnapshots(sessionId?: string): void {
    this.getOrCreateState(sessionId).watchSnapshots.clear();
  }

  notifyTabsChanged(sessionId?: string): void {
    const sid = normalizeSessionId(sessionId);
    const s = this.sessions.get(sid);
    if (!s || s.subscribers.size === 0) return;
    void this.listTabs(sid).then((tabs) => {
      this.broadcast(
        {
          type: 'tabList',
          tabs,
          activeTabId: tabs.find((t) => t.active)?.id ?? s.activeTabId,
        },
        sid,
      );
    });
  }

  notifyStatusChanged(sessionId?: string): void {
    const s = this.getOrCreateState(sessionId);
    this.broadcast(
      {
        type: 'statusChange',
        mode: s.takeoverActive ? 'takeover' : 'agent',
        ...(s.takeoverActive ? { by: s.takeoverBy, message: s.handoverMessage } : {}),
      },
      s.sessionId,
    );
  }

  async performDrag(
    fromX: number,
    fromY: number,
    toX: number,
    toY: number,
    steps: number,
    button: 'left' | 'right' | 'middle',
    delayMs: number,
    sessionId?: string,
  ): Promise<void> {
    const s = this.getOrCreateState(sessionId);
    const vp = this.resolveSessionViewport(s);
    const page = await this.getActivePage(s.sessionId);
    const sx = Math.max(0, Math.min(vp.width, fromX));
    const sy = Math.max(0, Math.min(vp.height, fromY));
    const ex = Math.max(0, Math.min(vp.width, toX));
    const ey = Math.max(0, Math.min(vp.height, toY));
    const count = Math.max(1, steps);
    const points: Array<{ x: number; y: number }> = [];

    await page.mouse.move(sx, sy);
    await page.mouse.down({ button });
    s.mouseButtonsDown.add(button);
    try {
      for (let i = 1; i <= count; i += 1) {
        const t = i / count;
        const ix = sx + (ex - sx) * t;
        const iy = sy + (ey - sy) * t;
        await page.mouse.move(ix, iy);
        points.push({ x: ix, y: iy });
        if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
      }
    } finally {
      await page.mouse.up({ button }).catch(() => undefined);
      s.mouseButtonsDown.delete(button);
    }
    s.cursor = { x: ex, y: ey, visible: true };
    this.broadcastDrag(sx, sy, ex, ey, button, [{ x: sx, y: sy }, ...points], s.sessionId);
  }

  async performMouseDown(x: number, y: number, button: 'left' | 'right' | 'middle', sessionId?: string): Promise<void> {
    const s = this.getOrCreateState(sessionId);
    const vp = this.resolveSessionViewport(s);
    const page = await this.getActivePage(s.sessionId);
    const cx = Math.max(0, Math.min(vp.width, x));
    const cy = Math.max(0, Math.min(vp.height, y));
    await page.mouse.move(cx, cy);
    await page.mouse.down({ button });
    s.mouseButtonsDown.add(button);
    s.cursor = { x: cx, y: cy, visible: true };
    this.broadcast({ type: 'cursorDrag', fromX: cx, fromY: cy, toX: cx, toY: cy, button, points: [{ x: cx, y: cy }], phase: 'down' }, s.sessionId);
  }

  async performMouseUp(
    x: number | undefined,
    y: number | undefined,
    button: 'left' | 'right' | 'middle',
    sessionId?: string,
  ): Promise<void> {
    const s = this.getOrCreateState(sessionId);
    const vp = this.resolveSessionViewport(s);
    const page = await this.getActivePage(s.sessionId);
    const cx = Math.max(0, Math.min(vp.width, x ?? s.cursor.x));
    const cy = Math.max(0, Math.min(vp.height, y ?? s.cursor.y));
    if (x !== undefined && y !== undefined) await page.mouse.move(cx, cy);
    await page.mouse.up({ button });
    s.mouseButtonsDown.delete(button);
    s.cursor = { x: cx, y: cy, visible: true };
    this.broadcast({ type: 'cursorDrag', fromX: cx, fromY: cy, toX: cx, toY: cy, button, points: [{ x: cx, y: cy }], phase: 'up' }, s.sessionId);
  }

  isMouseDown(sessionId?: string): boolean {
    return this.getOrCreateState(sessionId).mouseButtonsDown.size > 0;
  }

  trackAgentAbort(sessionId?: string, parentSignal?: AbortSignal): { signal: AbortSignal; dispose(): void } {
    const s = this.getOrCreateState(sessionId);
    const controller = new AbortController();
    s.agentAbortControllers.add(controller);
    if (parentSignal) {
      if (parentSignal.aborted) controller.abort(parentSignal.reason);
      else parentSignal.addEventListener('abort', () => controller.abort(parentSignal.reason), { once: true });
    }
    return {
      signal: controller.signal,
      dispose: () => {
        s.agentAbortControllers.delete(controller);
      },
    };
  }

  startTakeover(by = 'user', message = '', sessionId?: string): void {
    const s = this.getOrCreateState(sessionId);
    s.takeoverActive = true;
    s.takeoverBy = by;
    s.handoverMessage = message;
    for (const ctrl of s.agentAbortControllers) {
      ctrl.abort(new Error(`User takeover activated by ${by}`));
    }
    this.broadcast(
      { type: 'statusChange', mode: 'takeover', by: s.takeoverBy, message: s.handoverMessage },
      s.sessionId,
    );
  }

  async endTakeover(sessionId?: string): Promise<void> {
    const s = this.getOrCreateState(sessionId);
    if (s.pendingDialog) {
      const id = s.pendingDialog.id;
      s.pendingDialog.resolve({ accept: false });
      s.pendingDialog = null;
      this.broadcast({ type: 'dialog-closed', id }, s.sessionId);
    }
    if (s.pendingFileChooser) {
      const id = s.pendingFileChooser.id;
      await s.pendingFileChooser.chooser.setFiles([]).catch(() => undefined);
      s.pendingFileChooser = null;
      this.broadcast({ type: 'file-chooser-closed', id }, s.sessionId);
    }
    s.takeoverActive = false;
    s.takeoverBy = '';
    s.handoverMessage = '';
    try {
      await this.flushStorageState(s.sessionId);
    } finally {
      this.broadcast({ type: 'statusChange', mode: 'agent', message: '' }, s.sessionId);
    }
  }

  isTakeover(sessionId?: string): boolean {
    return this.getOrCreateState(sessionId).takeoverActive;
  }

  getHandoverMessage(sessionId?: string): string {
    return this.getOrCreateState(sessionId).handoverMessage;
  }

  getPendingDialog(sessionId?: string): PendingDialogView | null {
    const d = this.getOrCreateState(sessionId).pendingDialog;
    if (!d) return null;
    return { id: d.id, dialogType: d.dialogType, message: d.message, defaultValue: d.defaultValue };
  }

  getPendingFileChooser(sessionId?: string): PendingFileChooserView | null {
    const fc = this.getOrCreateState(sessionId).pendingFileChooser;
    if (!fc) return null;
    return { id: fc.id, multiple: fc.multiple };
  }

  takeoverNotice(sessionId?: string): string {
    const s = this.getOrCreateState(sessionId);
    return (
      `Browser control is currently with the user (TAKEOVER${s.takeoverBy ? `: ${s.takeoverBy}` : ''}). ` +
      'Refusing automated browser mutations until control is returned (user clicks "Hand Back to Agent" or browser_release is called).'
    );
  }

  private storageTimers = new Map<string, ReturnType<typeof setTimeout>>();

  private storageStateFile(sessionId: string): string {
    return storageStateFileFor(browserProfileDir(), sessionId);
  }

  /** Snapshot cookies + localStorage for the session's persistent profile. */
  private async persistStorage(s: SessionState, options: { rethrow?: boolean } = {}): Promise<void> {
    const context = s.context;
    if (!context) return;
    try {
      const state = await context.storageState();
      writeStorageStateFile(this.storageStateFile(s.sessionId), state);
    } catch (error) {
      if (isTargetClosedError(error)) return;
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[browser] Failed to persist storageState for session "${s.sessionId}": ${message}`);
      this.broadcast({ type: 'error', message: `Failed to save browser session cookies: ${message}` }, s.sessionId);
      if (options.rethrow) throw error;
    }
  }

  /** Debounced profile save triggered by page loads and navigations. */
  private schedulePersistStorage(s: SessionState, delayMs = 1200): void {
    if (!s.context) return;
    const existing = this.storageTimers.get(s.sessionId);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.storageTimers.delete(s.sessionId);
      void this.persistStorage(s, { rethrow: false });
    }, delayMs);
    timer.unref?.();
    this.storageTimers.set(s.sessionId, timer);
  }

  /** Flushes the persistent browser profile immediately (takeover end, shutdown, tests). */
  async flushStorageState(sessionId?: string): Promise<void> {
    const s = this.getOrCreateState(sessionId);
    const timer = this.storageTimers.get(s.sessionId);
    if (timer) {
      clearTimeout(timer);
      this.storageTimers.delete(s.sessionId);
    }
    await this.persistStorage(s, { rethrow: true });
  }

  private async enqueueInput(s: SessionState, fn: () => Promise<void>): Promise<void> {
    const next = s.inputChain.then(fn, fn);
    s.inputChain = next.catch(() => undefined);
    return next;
  }

  /**
   * Latest-Wins mouse movement slot outside serial inputChain so rapid pointer
   * events never queue stale intermediate coordinates or artificial sleeps.
   */
  forwardMouseMove(x: number, y: number, sessionId?: string): void {
    const s = this.getOrCreateState(sessionId);
    if (!s.takeoverActive) return;
    const vp = this.resolveSessionViewport(s);
    const cx = Math.max(0, Math.min(vp.width, x));
    const cy = Math.max(0, Math.min(vp.height, y));
    s.userCursor = { x: cx, y: cy, visible: true };
    s.pendingMove = { x: cx, y: cy };
    if (s.moveLoopActive) return;
    s.moveLoopActive = true;
    void (async () => {
      try {
        while (s.pendingMove) {
          const target = s.pendingMove;
          s.pendingMove = null;
          const page = await this.getActivePage(s.sessionId).catch(() => null);
          if (!page || page.isClosed()) break;
          s.cursor = { x: target.x, y: target.y, visible: true };
          await page.mouse.move(target.x, target.y, { steps: 2 }).catch(() => undefined);
          // Pace the stream to human speed (40–60ms) so Turnstile sees a real
          // trajectory instead of a single teleporting pointer event.
          if (s.pendingMove) await sleep(TAKEOVER_MOVE_INTERVAL_MS);
        }
      } finally {
        s.moveLoopActive = false;
      }
    })();
  }

  /**
   * Glides the virtual pointer along an interpolated path (6–12 steps) — a
   * single instantaneous jump is the main Turnstile mousemove heuristic.
   */
  private async glideCursor(page: Page, x: number, y: number): Promise<void> {
    if (page.isClosed()) return;
    const steps =
      TAKEOVER_MOVE_STEPS_MIN +
      Math.floor(Math.random() * (TAKEOVER_MOVE_STEPS_MAX - TAKEOVER_MOVE_STEPS_MIN + 1));
    await page.mouse.move(x, y, { steps }).catch(() => undefined);
  }

  forwardMouseDown(x: number, y: number, button: 'left' | 'right' | 'middle' = 'left', sessionId?: string): Promise<void> {
    const s = this.getOrCreateState(sessionId);
    if (!s.takeoverActive) return Promise.resolve();
    const vp = this.resolveSessionViewport(s);
    const cx = Math.max(0, Math.min(vp.width, x));
    const cy = Math.max(0, Math.min(vp.height, y));
    s.pendingMove = null;
    return this.enqueueInput(s, async () => {
      const page = await this.getActivePage(s.sessionId);
      await this.glideCursor(page, cx, cy);
      await sleep(20 + Math.random() * 35);
      await page.mouse.down({ button });
      s.mouseButtonsDown.add(button);
      s.mouseDownAt.set(button, Date.now());
      s.cursor = { x: cx, y: cy, visible: true };
      s.userCursor = { x: cx, y: cy, visible: true };
      this.pushRecordedStep(s, { type: 'click', x: cx, y: cy, button });
    });
  }

  forwardMouseUp(x: number, y: number, button: 'left' | 'right' | 'middle' = 'left', sessionId?: string): Promise<void> {
    const s = this.getOrCreateState(sessionId);
    if (!s.takeoverActive) return Promise.resolve();
    const vp = this.resolveSessionViewport(s);
    const cx = Math.max(0, Math.min(vp.width, x));
    const cy = Math.max(0, Math.min(vp.height, y));
    s.pendingMove = null;
    return this.enqueueInput(s, async () => {
      const page = await this.getActivePage(s.sessionId);
      const downAt = s.mouseDownAt.get(button);
      // Hold the button for a human 45–85ms; an instant down/up pair is flagged.
      if (downAt) {
        const remaining = takeoverHoldMs() - (Date.now() - downAt);
        if (remaining > 0) await sleep(remaining);
      }
      if (Math.abs(cx - s.cursor.x) > 1 || Math.abs(cy - s.cursor.y) > 1) {
        await this.glideCursor(page, cx, cy);
      }
      await page.mouse.up({ button });
      s.mouseButtonsDown.delete(button);
      s.mouseDownAt.delete(button);
      s.cursor = { x: cx, y: cy, visible: true };
      s.userCursor = { x: cx, y: cy, visible: true };
    });
  }

  async forwardMouseClick(
    x: number,
    y: number,
    button: 'left' | 'right' | 'middle' = 'left',
    sessionId?: string,
  ): Promise<void> {
    const s = this.getOrCreateState(sessionId);
    if (!s.takeoverActive) return;
    const vp = this.resolveSessionViewport(s);
    const cx = Math.max(0, Math.min(vp.width, x));
    const cy = Math.max(0, Math.min(vp.height, y));
    s.pendingMove = null;
    return this.enqueueInput(s, async () => {
      const page = await this.getActivePage(s.sessionId);
      await this.glideCursor(page, cx, cy);
      await sleep(15 + Math.random() * 30);
      await page.mouse.down({ button });
      await sleep(takeoverHoldMs());
      await page.mouse.up({ button });
      s.mouseButtonsDown.delete(button);
      s.cursor = { x: cx, y: cy, visible: true };
      s.userCursor = { x: cx, y: cy, visible: true };
      this.pushRecordedStep(s, { type: 'click', x: cx, y: cy, button });
    });
  }

  async forwardKeyboardType(text: string, sessionId?: string): Promise<void> {
    const s = this.getOrCreateState(sessionId);
    if (!s.takeoverActive || !text) return;
    return this.enqueueInput(s, async () => {
      const page = await this.getActivePage(s.sessionId);
      await page.keyboard.insertText(text);
      this.pushRecordedStep(s, { type: 'type', text });
    });
  }

  async forwardKeyboardPress(
    key: string,
    modifiers?: { ctrlKey?: boolean; altKey?: boolean; shiftKey?: boolean; metaKey?: boolean },
    sessionId?: string,
  ): Promise<void> {
    const s = this.getOrCreateState(sessionId);
    if (!s.takeoverActive || !key) return;
    const parts: string[] = [];
    if (modifiers?.ctrlKey) parts.push('Control');
    if (modifiers?.altKey) parts.push('Alt');
    if (modifiers?.shiftKey) parts.push('Shift');
    if (modifiers?.metaKey) parts.push('Meta');
    const chord = parts.length > 0 && !parts.includes(key) ? `${parts.join('+')}+${key}` : key;
    return this.enqueueInput(s, async () => {
      const page = await this.getActivePage(s.sessionId);
      await page.keyboard.press(chord);
      this.pushRecordedStep(s, { type: 'press', key: chord });
    });
  }

  async forwardPaste(text: string, sessionId?: string): Promise<void> {
    const s = this.getOrCreateState(sessionId);
    if (!s.takeoverActive || !text) return;
    return this.enqueueInput(s, async () => {
      const page = await this.getActivePage(s.sessionId);
      await page.keyboard.insertText(text);
      this.pushRecordedStep(s, { type: 'type', text });
    });
  }

  async copySelection(sessionId?: string): Promise<string> {
    const s = this.getOrCreateState(sessionId);
    const page = await this.getActivePage(s.sessionId);
    const text = await page.evaluate(
      `(() => {
        const el = document.activeElement;
        if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') && typeof el.selectionStart === 'number' && typeof el.selectionEnd === 'number') {
          const val = String(el.value || '');
          const sliced = val.slice(el.selectionStart, el.selectionEnd);
          if (sliced) return sliced;
        }
        return String(window.getSelection ? window.getSelection() : '');
      })()`,
    );
    return typeof text === 'string' ? text : '';
  }

  /**
   * Coalescing wheel scroll slot outside serial inputChain so rapid wheel events
   * merge their deltas instead of queuing dozens of Playwright IPC calls.
   */
  async forwardScroll(deltaX: number, deltaY: number, sessionId?: string): Promise<void> {
    const s = this.getOrCreateState(sessionId);
    if (!s.takeoverActive) return;
    if (s.pendingScroll) {
      s.pendingScroll.deltaX += deltaX;
      s.pendingScroll.deltaY += deltaY;
    } else {
      s.pendingScroll = { deltaX, deltaY };
    }
    this.pushRecordedStep(s, { type: 'scroll', deltaX, deltaY });
    if (s.scrollLoopActive) return;
    s.scrollLoopActive = true;
    void (async () => {
      try {
        while (s.pendingScroll) {
          const delta = s.pendingScroll;
          s.pendingScroll = null;
          const page = await this.getActivePage(s.sessionId).catch(() => null);
          if (!page || page.isClosed()) break;
          await page.mouse.wheel(delta.deltaX, delta.deltaY).catch(() => undefined);
        }
      } finally {
        s.scrollLoopActive = false;
      }
    })();
  }

  async navigateBack(sessionId?: string): Promise<void> {
    const page = await this.getActivePage(sessionId);
    await page.goBack({ waitUntil: 'commit', timeout: 15_000 }).catch(() => undefined);
  }

  async navigateForward(sessionId?: string): Promise<void> {
    const page = await this.getActivePage(sessionId);
    await page.goForward({ waitUntil: 'commit', timeout: 15_000 }).catch(() => undefined);
  }

  async reloadPage(sessionId?: string): Promise<void> {
    const page = await this.getActivePage(sessionId);
    await page.reload({ waitUntil: 'commit', timeout: 25_000 }).catch(() => undefined);
  }

  async stopLoading(sessionId?: string): Promise<void> {
    const s = this.getOrCreateState(sessionId);
    const tab = s.tabs.get(s.activeTabId);
    if (!tab || tab.page.isClosed() || !s.context) return;
    const cdp = await s.context.newCDPSession(tab.page).catch(() => null);
    if (cdp) {
      await cdp.send('Page.stopLoading').catch(() => undefined);
      await cdp.detach().catch(() => undefined);
    }
    tab.loading = false;
    this.broadcast({ type: 'nav-state', loading: false, url: tab.page.url() }, s.sessionId);
    this.notifyTabsChanged(s.sessionId);
  }

  async navigateToUrl(rawUrl: string, sessionId?: string): Promise<string> {
    const sid = normalizeSessionId(sessionId);
    const trimmed = rawUrl.trim();
    const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    const url = this.assertUrl(withScheme, true, sid);
    const page = await this.getActivePage(sid);
    await page.goto(url.toString(), { waitUntil: 'commit', timeout: 30_000 });
    await page.waitForLoadState('domcontentloaded', { timeout: 10_000 }).catch(() => undefined);
    return page.url();
  }
}

export const browserManager = new BrowserManager();
