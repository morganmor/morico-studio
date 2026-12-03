import type { Server } from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import { normalizeBrowserEngineMode } from './engine.js';
import { browserManager, normalizeSessionId, WS_OPEN, type PanelSubscriber } from './manager.js';
import { isTargetClosedError } from './stealth.js';
import { browserRTC } from './webrtc.js';

export function shutdownBrowserPanels(reason: string, sessionId?: string): void {
  if (sessionId !== undefined) {
    browserManager.broadcast({ type: 'shutdown', reason }, normalizeSessionId(sessionId));
    return;
  }
  browserManager.broadcast({ type: 'shutdown', reason });
}

function omniboxTarget(raw: string): URL {
  const trimmed = raw.trim();
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  return browserManager.assertUrl(withScheme, true);
}

function sendWsError(ws: WebSocket, message: string): void {
  if (ws.readyState !== WS_OPEN) return;
  try {
    ws.send(JSON.stringify({ type: 'error', message }));
  } catch {
  }
}

function runPanelAction(ws: WebSocket, label: string, promise: Promise<unknown>): void {
  void promise.catch((error: unknown) => {
    if (ws.readyState !== WS_OPEN && isTargetClosedError(error)) return;
    const message = `${label}: ${error instanceof Error ? error.message : String(error)}`;
    console.warn(`[browser:ws] ${message}`);
    sendWsError(ws, message);
  });
}

let wss: WebSocketServer | null = null;

export function attachBrowserPanelWs(server: Server): void {
  if (wss) return;
  wss = new WebSocketServer({
    server,
    path: '/api/browser/ws',
    maxPayload: 32 * 1024 * 1024,
  });

  wss.on('connection', (ws: WebSocket, req) => {
    void handleConnection(ws, req).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[browser] panel connection failed: ${message}`);
      sendWsError(ws, `Browser panel connection failed: ${message}`);
      try {
        ws.close(1011, 'panel-error');
      } catch {
      }
    });
  });

  async function handleConnection(ws: WebSocket, req: import('node:http').IncomingMessage): Promise<void> {
    const url = new URL(req.url ?? '/api/browser/ws', 'http://localhost');
    const sessionId = normalizeSessionId(url.searchParams.get('session') ?? undefined);

    if (browserManager.isWebAccessOn(sessionId) === false) {
      try {
        ws.send(JSON.stringify({ type: 'shutdown', reason: 'web-access-off' }));
      } catch {
      }
      ws.close(1000, 'web-access-off');
      return;
    }

    const sub: PanelSubscriber = {
      get readyState() {
        return ws.readyState;
      },
      send(data: string) {
        if (ws.readyState === WS_OPEN) ws.send(data);
      },
    };
    browserManager.subscribe(sub, sessionId);

    let viewport: { width: number; height: number };
    try {
      await browserManager.ensureContext(sessionId);
      viewport = browserManager.getViewport(sessionId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (ws.readyState === WS_OPEN) {
        ws.send(JSON.stringify({ type: 'error', message }));
        ws.send(JSON.stringify({ type: 'rtc-error', error: message }));
      }
      browserManager.unsubscribe(sub, sessionId);
      return;
    }

    if (ws.readyState !== WS_OPEN) {
      browserManager.unsubscribe(sub, sessionId);
      return;
    }

    const tabs = await browserManager.listTabs(sessionId);
    const engineStatus = browserManager.getEngineStatus(sessionId);
    ws.send(
      JSON.stringify({
        type: 'hello',
        sessionId,
        mode: browserManager.isTakeover(sessionId) ? 'takeover' : 'agent',
        engine: engineStatus.engine,
        engineStatus,
        handoverMessage: browserManager.getHandoverMessage(sessionId),
        cursor: browserManager.getCursor(sessionId),
        tabs,
        activeTabId: tabs.find((t) => t.active)?.id ?? '',
        viewport,
        pendingDialog: browserManager.getPendingDialog(sessionId),
        pendingFileChooser: browserManager.getPendingFileChooser(sessionId),
      }),
    );

    runPanelAction(ws, 'Video stream start failed', browserRTC.startForPanel(sessionId, sub));

    ws.on('message', (raw) => {
      if (browserManager.isWebAccessOn(sessionId) === false) {
        try {
          ws.send(JSON.stringify({ type: 'shutdown', reason: 'web-access-off' }));
        } catch {
        }
        ws.close(1000, 'web-access-off');
        return;
      }
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(raw.toString()) as Record<string, unknown>;
      } catch (error) {
        sendWsError(ws, `Malformed WebSocket message: ${error instanceof Error ? error.message : String(error)}`);
        return;
      }
      runPanelAction(ws, `Panel action "${String(msg.type ?? 'unknown')}" failed`, handlePanelMessage(sessionId, ws, sub, msg));
    });

    ws.on('close', () => {
      browserManager.unsubscribe(sub, sessionId);
      void browserRTC.stopForPanel(sessionId, sub).catch(() => undefined);
    });

    ws.on('error', () => {
      browserManager.unsubscribe(sub, sessionId);
      void browserRTC.stopForPanel(sessionId, sub).catch(() => undefined);
    });
  }
}

async function handlePanelMessage(
  sessionId: string,
  ws: WebSocket,
  sub: PanelSubscriber,
  msg: Record<string, unknown>,
): Promise<void> {
  const type = typeof msg.type === 'string' ? msg.type : '';
  switch (type) {
    case 'ping': {
      if (ws.readyState === WS_OPEN) ws.send(JSON.stringify({ type: 'pong' }));
      return;
    }
    case 'rtc-answer': {
      if (typeof msg.sdp === 'string') await browserRTC.answer(sessionId, msg.sdp);
      return;
    }
    case 'rtc-ice': {
      if (msg.candidate) await browserRTC.ice(sessionId, msg.candidate);
      return;
    }
    case 'rtc-restart': {
      await browserRTC.startForPanel(sessionId, sub);
      return;
    }
    case 'set-engine': {
      const nextEngine = normalizeBrowserEngineMode(msg.engine);
      if (!nextEngine) {
        sendWsError(ws, `Invalid browser engine "${String(msg.engine ?? '')}". Expected "playwright" or "nodriver".`);
        return;
      }
      await browserManager.setEngineMode(nextEngine, {
        sessionId,
        persistDefault: msg.persistDefault !== false,
        relaunch: msg.relaunch !== false,
      });
      return;
    }
    case 'takeover': {
      browserManager.startTakeover('user:panel', '', sessionId);
      await pushTabs(sessionId);
      return;
    }
    case 'release': {
      await browserManager.endTakeover(sessionId);
      await pushTabs(sessionId);
      return;
    }
    case 'new-tab': {
      if (!browserManager.isTakeover(sessionId)) browserManager.startTakeover('user:new-tab', '', sessionId);
      await browserManager.openInNewTab(sessionId);
      await pushTabs(sessionId);
      return;
    }
    case 'switch-tab': {
      const tabId = typeof msg.tabId === 'string' ? msg.tabId : '';
      if (!tabId) return;
      if (!browserManager.isTakeover(sessionId)) browserManager.startTakeover('user:switch-tab', '', sessionId);
      await browserManager.switchTo(tabId, sessionId);
      await pushTabs(sessionId);
      return;
    }
    case 'close-tab': {
      const tabId = typeof msg.tabId === 'string' ? msg.tabId : '';
      if (!tabId) return;
      if (!browserManager.isTakeover(sessionId)) browserManager.startTakeover('user:close-tab', '', sessionId);
      await browserManager.closePage(tabId, sessionId);
      await pushTabs(sessionId);
      return;
    }
    case 'back': {
      if (!browserManager.isTakeover(sessionId)) browserManager.startTakeover('user:nav', '', sessionId);
      await browserManager.navigateBack(sessionId);
      await pushTabs(sessionId);
      return;
    }
    case 'forward': {
      if (!browserManager.isTakeover(sessionId)) browserManager.startTakeover('user:nav', '', sessionId);
      await browserManager.navigateForward(sessionId);
      await pushTabs(sessionId);
      return;
    }
    case 'reload': {
      if (!browserManager.isTakeover(sessionId)) browserManager.startTakeover('user:nav', '', sessionId);
      await browserManager.reloadPage(sessionId);
      await pushTabs(sessionId);
      return;
    }
    case 'stop': {
      await browserManager.stopLoading(sessionId);
      return;
    }
    case 'goto': {
      const raw = typeof msg.url === 'string' ? msg.url : '';
      if (!raw.trim()) return;
      if (!browserManager.isTakeover(sessionId)) {
        browserManager.startTakeover('user:omnibox', '', sessionId);
      }
      const target = omniboxTarget(raw);
      const page = await browserManager.getActivePage(sessionId);
      await page.goto(target.toString(), { waitUntil: 'commit', timeout: 30_000 });
      await page.waitForLoadState('domcontentloaded', { timeout: 10_000 });
      await pushTabs(sessionId);
      return;
    }
    case 'mouseMove': {
      const x = Number(msg.x);
      const y = Number(msg.y);
      if (Number.isFinite(x) && Number.isFinite(y)) {
        browserManager.forwardMouseMove(x, y, sessionId);
      }
      return;
    }
    case 'mouseDown': {
      const x = Number(msg.x);
      const y = Number(msg.y);
      const btn = msg.button === 'right' || msg.button === 'middle' ? msg.button : 'left';
      if (Number.isFinite(x) && Number.isFinite(y)) {
        await browserManager.forwardMouseDown(x, y, btn, sessionId);
      }
      return;
    }
    case 'mouseUp': {
      const x = Number(msg.x);
      const y = Number(msg.y);
      const btn = msg.button === 'right' || msg.button === 'middle' ? msg.button : 'left';
      if (Number.isFinite(x) && Number.isFinite(y)) {
        await browserManager.forwardMouseUp(x, y, btn, sessionId);
      }
      return;
    }
    case 'mouseClick': {
      const x = Number(msg.x);
      const y = Number(msg.y);
      const btn = msg.button === 'right' || msg.button === 'middle' ? msg.button : 'left';
      if (Number.isFinite(x) && Number.isFinite(y)) {
        await browserManager.forwardMouseClick(x, y, btn, sessionId);
      }
      return;
    }
    case 'scroll': {
      const dx = Number(msg.deltaX) || 0;
      const dy = Number(msg.deltaY) || 0;
      await browserManager.forwardScroll(dx, dy, sessionId);
      return;
    }
    case 'keyboardType': {
      const text = typeof msg.text === 'string' ? msg.text : '';
      if (text) await browserManager.forwardKeyboardType(text, sessionId);
      return;
    }
    case 'keyboardPress': {
      const key = typeof msg.key === 'string' ? msg.key : '';
      if (!key) return;
      const modifiers = {
        ctrlKey: msg.ctrlKey === true,
        altKey: msg.altKey === true,
        shiftKey: msg.shiftKey === true,
        metaKey: msg.metaKey === true,
      };
      await browserManager.forwardKeyboardPress(key, modifiers, sessionId);
      return;
    }
    case 'paste': {
      const text = typeof msg.text === 'string' ? msg.text : '';
      if (text) await browserManager.forwardPaste(text, sessionId);
      return;
    }
    case 'clipboard-copy-req': {
      const text = await browserManager.copySelection(sessionId);
      if (ws.readyState === WS_OPEN) {
        ws.send(JSON.stringify({ type: 'clipboard-copy', text }));
      }
      return;
    }
    case 'dialog-response': {
      const id = typeof msg.id === 'string' ? msg.id : '';
      const accept = msg.accept === true;
      const promptText = typeof msg.promptText === 'string' ? msg.promptText : undefined;
      browserManager.respondToDialog(id, accept, promptText, sessionId);
      return;
    }
    case 'file-chooser-upload': {
      const id = typeof msg.id === 'string' ? msg.id : '';
      const rawFiles = Array.isArray(msg.files) ? msg.files : [];
      const files = rawFiles
        .filter(
          (f): f is { name: string; mimeType?: string; bufferBase64: string } =>
            Boolean(f) &&
            typeof (f as { name?: unknown }).name === 'string' &&
            typeof (f as { bufferBase64?: unknown }).bufferBase64 === 'string',
        )
        .slice(0, 10);
      await browserManager.uploadFileChooser(id, files, sessionId);
      return;
    }
    case 'file-chooser-cancel': {
      const id = typeof msg.id === 'string' ? msg.id : '';
      await browserManager.cancelFileChooser(id, sessionId);
      return;
    }
    case 'userCursorMove': {
      if (browserManager.isTakeover(sessionId)) return;
      const x = Number(msg.x);
      const y = Number(msg.y);
      if (Number.isFinite(x) && Number.isFinite(y)) {
        browserManager.moveUserCursor(x, y, sessionId);
      }
      return;
    }
    case 'annotation': {
      if (browserManager.isTakeover(sessionId)) return;
      const x = Number(msg.x);
      const y = Number(msg.y);
      const w = Number(msg.w);
      const h = Number(msg.h);
      if (
        Number.isFinite(x) &&
        Number.isFinite(y) &&
        Number.isFinite(w) &&
        Number.isFinite(h) &&
        w > 2 &&
        h > 2
      ) {
        browserManager.pushAnnotation({ x, y, w, h }, sessionId);
        browserManager.broadcast({ type: 'annotation', shape: 'rect', x, y, w, h }, sessionId);
      }
      return;
    }
    default:
      return;
  }
}

async function pushTabs(sessionId: string): Promise<void> {
  const list = await browserManager.listTabs(sessionId);
  browserManager.broadcast(
    {
      type: 'tabList',
      tabs: list,
      activeTabId: list.find((t) => t.active)?.id ?? '',
    },
    sessionId,
  );
}
