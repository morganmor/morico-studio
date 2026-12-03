import { browserManager, normalizeSessionId, WS_OPEN, type PanelSubscriber } from './manager.js';

type Page = import('playwright-core').Page;

interface ActiveSession {
  sessionId: string;
  panel: PanelSubscriber;
  page: Page;
  clearWatchdog: (() => void) | null;
  navDebounce: ReturnType<typeof setTimeout> | null;
  retryTimer: ReturnType<typeof setTimeout> | null;
  retryCount: number;
  generation: number;
}

const MAX_AUTO_RETRIES = 2;
const NAV_SETTLE_DEBOUNCE_MS = 250;
const OFFER_WATCHDOG_MS = 10_000;

const activeSessions = new Map<string, ActiveSession>();
const latestGeneration = new Map<string, number>();
let nextGeneration = 1;

function sendToPanel(session: ActiveSession | undefined, message: Record<string, unknown>): void {
  if (!session || session.panel.readyState !== WS_OPEN) return;
  try {
    session.panel.send(JSON.stringify(message));
  } catch (error) {
    console.warn(`[browser:rtc] failed to send panel message: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function evalInRtcWorld<T>(
  sessionId: string,
  page: Page,
  expression: string,
  opts?: { createIfMissing?: boolean },
): Promise<T | null> {
  if (page.isClosed()) return null;
  return browserManager.evalInRtcWorld<T>(sessionId, page, expression, opts);
}

function clearTimers(session: ActiveSession): void {
  session.clearWatchdog?.();
  if (session.navDebounce) {
    clearTimeout(session.navDebounce);
    session.navDebounce = null;
  }
  if (session.retryTimer) {
    clearTimeout(session.retryTimer);
    session.retryTimer = null;
  }
}

async function stopActive(rawSessionId: string): Promise<void> {
  const sid = normalizeSessionId(rawSessionId);
  const current = activeSessions.get(sid);
  if (!current) return;
  activeSessions.delete(sid);
  clearTimers(current);
  try {
    if (!current.page.isClosed()) {
      await evalInRtcWorld(sid, current.page, 'window.__morikoRtc && window.__morikoRtc.stop()', {
        createIfMissing: false,
      });
    }
  } catch {
    // Old document may already be destroyed during navigation or shutdown.
  }
}

function scheduleRetry(session: ActiveSession, delayMs: number): void {
  if (session.panel.readyState !== WS_OPEN) return;
  if (activeSessions.get(session.sessionId) !== session) return;
  if (session.retryCount >= MAX_AUTO_RETRIES) return;
  if (session.retryTimer) clearTimeout(session.retryTimer);
  const nextRetry = session.retryCount + 1;
  session.retryTimer = setTimeout(() => {
    session.retryTimer = null;
    if (activeSessions.get(session.sessionId) !== session) return;
    if (session.panel.readyState !== WS_OPEN) return;
    void startForPanel(session.sessionId, session.panel, { retryCount: nextRetry });
  }, delayMs);
}

export async function startForPanel(
  rawSessionId: string,
  panel: PanelSubscriber,
  opts: { retryCount?: number } = {},
): Promise<void> {
  const sid = normalizeSessionId(rawSessionId);
  if (panel.readyState !== WS_OPEN) return;

  // Claim a monotonic generation up-front so overlapping startForPanel calls
  // (e.g. rapid WS reconnects, nav debounce + Retry click) cannot collide on
  // getDisplayMedia() or RTCPeerConnection negotiation.
  const generation = nextGeneration++;
  latestGeneration.set(sid, generation);
  const isSuperseded = () => latestGeneration.get(sid) !== generation || panel.readyState !== WS_OPEN;

  const previous = activeSessions.get(sid);
  if (previous && previous.panel !== panel && previous.panel.readyState === WS_OPEN) {
    try {
      previous.panel.send(JSON.stringify({ type: 'rtc-state', state: 'superseded' }));
    } catch {
    }
  }
  await stopActive(sid);
  if (isSuperseded()) return;

  let page: Page;
  let startVp: { width: number; height: number };
  try {
    page = await browserManager.getActivePage(sid);
    if (isSuperseded()) return;
    startVp = browserManager.getViewport(sid);
    await browserManager.syncPageViewportAndBounds(page, sid);
    if (isSuperseded()) return;
  } catch (error) {
    if (isSuperseded()) return;
    const message = error instanceof Error ? error.message : String(error);
    if (panel.readyState === WS_OPEN) {
      try {
        panel.send(JSON.stringify({ type: 'rtc-error', error: `Failed to initialize capture target: ${message}` }));
      } catch {
      }
    }
    return;
  }

  const session: ActiveSession = {
    sessionId: sid,
    panel,
    page,
    clearWatchdog: null,
    navDebounce: null,
    retryTimer: null,
    retryCount: opts.retryCount ?? 0,
    generation,
  };

  let watchdog: ReturnType<typeof setTimeout> | null = setTimeout(() => {
    const cur = activeSessions.get(sid);
    if (!cur || cur.generation !== generation) return;
    if (cur.retryCount < MAX_AUTO_RETRIES) {
      scheduleRetry(cur, 300);
      return;
    }
    sendToPanel(cur, {
      type: 'rtc-error',
      error: `No capture offer within ${Math.round(OFFER_WATCHDOG_MS / 1000)}s — capture may be blocked on this page.`,
    });
  }, OFFER_WATCHDOG_MS);

  session.clearWatchdog = () => {
    if (watchdog) clearTimeout(watchdog);
    watchdog = null;
    session.clearWatchdog = null;
  };

  activeSessions.set(sid, session);
  try {
    await page.bringToFront().catch(() => undefined);
    if (isSuperseded()) {
      session.clearWatchdog?.();
      if (activeSessions.get(sid) === session) activeSessions.delete(sid);
      return;
    }
    await browserManager.ensurePageSignalingReady(sid, page);
    if (isSuperseded()) {
      session.clearWatchdog?.();
      if (activeSessions.get(sid) === session) activeSessions.delete(sid);
      return;
    }
    await evalInRtcWorld(sid, page, `window.__morikoRtc && window.__morikoRtc.start(${startVp.width}, ${startVp.height})`);
  } catch (error) {
    session.clearWatchdog?.();
    if (latestGeneration.get(sid) !== generation || activeSessions.get(sid)?.generation !== generation) return;
    if (session.retryCount < MAX_AUTO_RETRIES) {
      scheduleRetry(session, 350);
      return;
    }
    sendToPanel(session, {
      type: 'rtc-error',
      error: `Tab capture failed: ${error instanceof Error ? error.message : String(error)}`,
    });
  }
}

export async function stopForPanel(rawSessionId: string, panel: PanelSubscriber): Promise<void> {
  const sid = normalizeSessionId(rawSessionId);
  const current = activeSessions.get(sid);
  if (current && current.panel === panel) {
    latestGeneration.set(sid, nextGeneration++);
    await stopActive(sid);
  }
}

export async function stopSession(rawSessionId: string): Promise<void> {
  const sid = normalizeSessionId(rawSessionId);
  latestGeneration.set(sid, nextGeneration++);
  await stopActive(sid);
}

export async function answer(rawSessionId: string, sdp: string): Promise<void> {
  const sid = normalizeSessionId(rawSessionId);
  const current = activeSessions.get(sid);
  if (!current) return;
  try {
    await evalInRtcWorld(sid, current.page, `window.__morikoRtc && window.__morikoRtc.accept(${JSON.stringify(sdp)})`, {
      createIfMissing: false,
    });
  } catch (error) {
    sendToPanel(current, {
      type: 'rtc-error',
      error: `WebRTC answer failed: ${error instanceof Error ? error.message : String(error)}`,
    });
  }
}

export async function ice(rawSessionId: string, candidate: unknown): Promise<void> {
  const sid = normalizeSessionId(rawSessionId);
  const current = activeSessions.get(sid);
  if (!current || !candidate) return;
  try {
    await evalInRtcWorld(
      sid,
      current.page,
      `window.__morikoRtc && window.__morikoRtc.addIce(${JSON.stringify(candidate)})`,
      { createIfMissing: false },
    );
  } catch (error) {
    sendToPanel(current, {
      type: 'rtc-log',
      text: `ICE candidate failed: ${error instanceof Error ? error.message : String(error)}`,
    });
  }
}

export function onSignaling(msg: Record<string, unknown>): void {
  const sid = typeof msg.__sessionId === 'string' ? msg.__sessionId : 'default';
  const current = activeSessions.get(sid);
  if (!current || msg.__page !== current.page) return;
  const type = typeof msg.type === 'string' ? msg.type : '';
  if (type === 'offer') {
    current.clearWatchdog?.();
    current.retryCount = 0;
    sendToPanel(current, { type: 'rtc-offer', sdp: msg.sdp });
  } else if (type === 'ice') {
    sendToPanel(current, { type: 'rtc-ice', candidate: msg.candidate });
  } else if (type === 'state') {
    const state = typeof msg.state === 'string' ? msg.state : '';
    sendToPanel(current, { type: 'rtc-state', state });
    if (state === 'failed' || state === 'disconnected') {
      scheduleRetry(current, 300);
    }
  } else if (type === 'log') {
    sendToPanel(current, { type: 'rtc-log', text: msg.text });
  } else if (type === 'rtc-ended') {
    sendToPanel(current, { type: 'rtc-state', state: 'capture-ended' });
    scheduleRetry(current, 250);
  } else if (type === 'acquiring') {
    sendToPanel(current, { type: 'rtc-state', state: 'acquiring' });
  } else if (type === 'acquire-attempt-failed') {
    sendToPanel(current, { type: 'rtc-state', state: 'acquire-failed', error: msg.error });
  } else if (type === '__pageNavigated') {
    // Wait until the newly committed document has settled (domcontentloaded)
    // before restarting WebRTC capture so redirect/POST chains are never interrupted.
    if (current.navDebounce) clearTimeout(current.navDebounce);
    current.navDebounce = setTimeout(() => {
      current.navDebounce = null;
      const latest = activeSessions.get(sid);
      if (latest && latest.generation === current.generation) {
        void startForPanel(sid, latest.panel, { retryCount: 0 });
      }
    }, NAV_SETTLE_DEBOUNCE_MS);
  }
}

export async function resize(rawSessionId: string, width: number, height: number): Promise<void> {
  const sid = normalizeSessionId(rawSessionId);
  const current = activeSessions.get(sid);
  if (!current || current.page.isClosed()) return;
  try {
    await evalInRtcWorld(sid, current.page, `window.__morikoRtc && window.__morikoRtc.resize(${width}, ${height})`, {
      createIfMissing: false,
    });
  } catch (error) {
    sendToPanel(current, {
      type: 'rtc-error',
      error: `Capture resize failed: ${error instanceof Error ? error.message : String(error)}`,
    });
  }
}

async function retarget(rawSessionId: string): Promise<void> {
  const sid = normalizeSessionId(rawSessionId);
  const current = activeSessions.get(sid);
  if (current) {
    await startForPanel(sid, current.panel, { retryCount: 0 });
  }
}

browserManager.registerTransport({ retarget, resize, onSignaling, stopSession });

export const browserRTC = { startForPanel, stopForPanel, stopSession, resize, answer, ice };
