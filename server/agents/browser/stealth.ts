import fs from 'node:fs';
import path from 'node:path';

type BrowserContext = import('playwright-core').BrowserContext;
type Page = import('playwright-core').Page;

export type BrowserChannel = 'chrome' | 'msedge' | 'chromium';

/**
 * Launch flags that remove the most common automation fingerprints. Merged with
 * the capture/GPU flags in engine.ts so `--disable-features` is emitted once.
 */
export const STEALTH_LAUNCH_ARGS: string[] = [
  '--disable-blink-features=AutomationControlled',
  '--disable-features=Translate,IsolateOrigins,site-per-process',
  '--disable-infobars',
  '--lang=en-US',
  '--no-first-run',
  '--no-default-browser-check',
];

/**
 * Merges launch flags, combining repeated `--disable-features=` entries so the
 * browser does not silently drop one list for another.
 */
export function mergeLaunchArgs(...groups: string[][]): string[] {
  const merged: string[] = [];
  const flags = new Map<string, number>();
  const disabledFeatures = new Set<string>();

  for (const group of groups) {
    for (const raw of group) {
      const arg = raw.trim();
      if (!arg) continue;
      if (arg.startsWith('--disable-features=')) {
        for (const feature of arg.slice('--disable-features='.length).split(',')) {
          const clean = feature.trim();
          if (clean) disabledFeatures.add(clean);
        }
        if (!flags.has('--disable-features')) {
          flags.set('--disable-features', merged.length);
          merged.push('');
        }
        continue;
      }
      if (flags.has(arg)) continue;
      flags.set(arg, merged.length);
      merged.push(arg);
    }
  }

  if (disabledFeatures.size > 0) {
    const index = flags.get('--disable-features') ?? merged.length;
    merged[index] = `--disable-features=${[...disabledFeatures].join(',')}`;
  }
  return merged.filter(Boolean);
}

/**
 * Injected into every frame (main document and all iframes) before any page
 * script runs, so Turnstile/reCAPTCHA checks see a normal Chrome Surface.
 */
export const STEALTH_INIT_SCRIPT = `(() => {
  try {
    const navProto = window.Navigator && window.Navigator.prototype;
    if (navProto) {
      try { delete navProto.webdriver; } catch (_) {}
      try {
        Object.defineProperty(navProto, 'webdriver', {
          configurable: true,
          enumerable: false,
          get: () => undefined,
        });
      } catch (_) {}
      try {
        Object.defineProperty(navProto, 'languages', {
          configurable: true,
          enumerable: true,
          get: () => ['en-US', 'en'],
        });
      } catch (_) {}
      try {
        const plugins = [];
        const mk = (name, filename, description) => {
          const plugin = {};
          Object.defineProperties(plugin, {
            name: { value: name, enumerable: true },
            filename: { value: filename, enumerable: true },
            description: { value: description, enumerable: true },
            length: { value: 1, enumerable: true },
          });
          return plugin;
        };
        plugins.push(
          mk('PDF Viewer', 'internal-pdf-viewer', 'Portable Document Format'),
          mk('Chrome PDF Viewer', 'internal-pdf-viewer', 'Portable Document Format'),
          mk('Chromium PDF Viewer', 'internal-pdf-viewer', 'Portable Document Format'),
          mk('Microsoft Edge PDF Viewer', 'internal-pdf-viewer', 'Portable Document Format'),
          mk('WebKit built-in PDF', 'internal-pdf-viewer', 'Portable Document Format'),
        );
        Object.defineProperty(plugins, 'item', { value: (i) => plugins[i] || null, enumerable: false });
        Object.defineProperty(plugins, 'namedItem', {
          value: (n) => plugins.find((p) => p.name === n) || null,
          enumerable: false,
        });
        Object.defineProperty(navProto, 'plugins', {
          configurable: true,
          enumerable: true,
          get: () => plugins,
        });
        Object.defineProperty(navProto, 'mimeTypes', {
          configurable: true,
          enumerable: true,
          get: () => {
            const list = [
              { type: 'application/pdf', suffixes: 'pdf', description: 'Portable Document Format' },
              { type: 'text/pdf', suffixes: 'pdf', description: 'Portable Document Format' },
            ];
            Object.defineProperty(list, 'item', { value: (i) => list[i] || null, enumerable: false });
            Object.defineProperty(list, 'namedItem', {
              value: (n) => list.find((m) => m.type === n) || null,
              enumerable: false,
            });
            return list;
          },
        });
      } catch (_) {}
    }

    const chromeObj = window.chrome && typeof window.chrome === 'object' ? window.chrome : {};
    if (!chromeObj.runtime) {
      chromeObj.runtime = {
        id: undefined,
        connect: () => ({
          onMessage: { addListener() {}, removeListener() {} },
          onDisconnect: { addListener() {}, removeListener() {} },
          postMessage() {},
          disconnect() {},
        }),
        sendMessage() {},
        onMessage: { addListener() {}, removeListener() {} },
      };
    }
    if (!chromeObj.app) {
      chromeObj.app = {
        isInstalled: false,
        InstallState: { DISABLED: 'disabled', INSTALLED: 'installed', NOT_INSTALLED: 'not_installed' },
        RunningState: { CANNOT_RUN: 'cannot_run', READY_TO_RUN: 'ready_to_run', RUNNING: 'running' },
        getDetails: () => null,
        getIsInstalled: () => false,
      };
    }
    if (!chromeObj.csi) {
      chromeObj.csi = () => ({
        onloadT: Date.now(),
        startE: Date.now() - 1200,
        pageT: 1200 + Math.random() * 500,
        tran: 15,
      });
    }
    if (!chromeObj.loadTimes) {
      chromeObj.loadTimes = () => {
        const now = Date.now() / 1000;
        return {
          requestTime: now - 0.9,
          startLoadTime: now - 0.85,
          commitLoadTime: now - 0.4,
          finishDocumentLoadTime: now - 0.2,
          finishLoadTime: now - 0.1,
          firstPaintTime: now - 0.3,
          firstPaintAfterLoadTime: 0,
          navigationType: 'Other',
          wasFetchedViaSpdy: true,
          wasNpnNegotiated: true,
          npnNegotiatedProtocol: 'h2',
          wasAlternateProtocolAvailable: false,
          connectionInfo: 'h2',
        };
      };
    }
    if (!window.chrome || typeof window.chrome !== 'object') {
      Object.defineProperty(window, 'chrome', { value: chromeObj, configurable: true, writable: true });
    }

    const permissions = window.Permissions;
    if (permissions && permissions.prototype && typeof permissions.prototype.query === 'function') {
      const original = permissions.prototype.query;
      permissions.prototype.query = function (params) {
        try {
          if (params && params.name === 'notifications') {
            const state = (window.Notification && window.Notification.permission) || 'default';
            return Promise.resolve({ state, onchange: null });
          }
        } catch (_) {}
        return original.call(this, params);
      };
    }
  } catch (_) {}
})();`;

export interface UserAgentOverride {
  userAgent: string;
  acceptLanguage: string;
  platform: string;
  userAgentMetadata: {
    brands: Array<{ brand: string; version: string }>;
    fullVersionList: Array<{ brand: string; version: string }>;
    fullVersion: string;
    platform: string;
    platformVersion: string;
    architecture: string;
    model: string;
    mobile: boolean;
    bitness: string;
    wow64: boolean;
  };
}

function osProfile(): { platform: string; platformVersion: string; architecture: string; uaToken: string } {
  if (process.platform === 'win32') {
    return {
      platform: 'Windows',
      platformVersion: '15.0.0',
      architecture: 'x86',
      uaToken: 'Windows NT 10.0; Win64; x64',
    };
  }
  if (process.platform === 'darwin') {
    return {
      platform: 'macOS',
      platformVersion: '14.0.0',
      architecture: process.arch === 'arm64' ? 'arm' : 'x86',
      uaToken: 'Macintosh; Intel Mac OS X 10_15_7',
    };
  }
  return {
    platform: 'Linux',
    platformVersion: '6.5.0',
    architecture: 'x86',
    uaToken: 'X11; Linux x86_64',
  };
}

/**
 * Builds a UA string and matching Client Hints payload for the real engine, so
 * neither `HeadlessChrome` nor chromium-only branding leaks to the page.
 */
export function buildUserAgentOverride(fullVersion: string, channel: BrowserChannel): UserAgentOverride {
  const os = osProfile();
  const version = fullVersion && fullVersion.trim() ? fullVersion.trim() : '131.0.0.0';
  const major = version.split('.')[0] || '131';
  const reduced = `${major}.0.0.0`;
  const base = `Mozilla/5.0 (${os.uaToken}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${reduced} Safari/537.36`;

  let brands: Array<{ brand: string; version: string }>;
  let fullVersionList: Array<{ brand: string; version: string }>;
  let userAgent = base;

  if (channel === 'msedge') {
    userAgent = `${base} Edg/${version}`;
    brands = [
      { brand: 'Chromium', version: major },
      { brand: 'Microsoft Edge', version: major },
      { brand: 'Not_A Brand', version: '24' },
    ];
    fullVersionList = [
      { brand: 'Chromium', version },
      { brand: 'Microsoft Edge', version },
      { brand: 'Not_A Brand', version: '24.0.0.0' },
    ];
  } else if (channel === 'chrome') {
    brands = [
      { brand: 'Chromium', version: major },
      { brand: 'Google Chrome', version: major },
      { brand: 'Not_A Brand', version: '24' },
    ];
    fullVersionList = [
      { brand: 'Chromium', version },
      { brand: 'Google Chrome', version },
      { brand: 'Not_A Brand', version: '24.0.0.0' },
    ];
  } else {
    brands = [
      { brand: 'Chromium', version: major },
      { brand: 'Not_A Brand', version: '24' },
    ];
    fullVersionList = [
      { brand: 'Chromium', version },
      { brand: 'Not_A Brand', version: '24.0.0.0' },
    ];
  }

  return {
    userAgent,
    acceptLanguage: 'en-US,en;q=0.9',
    platform: os.platform,
    userAgentMetadata: {
      brands,
      fullVersionList,
      fullVersion: version,
      platform: os.platform,
      platformVersion: os.platformVersion,
      architecture: os.architecture,
      model: '',
      mobile: false,
      bitness: '64',
      wow64: false,
    },
  };
}

export function isTargetClosedError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return (
    /Target (page|context|browser)?,? ?(page|context|browser),? ?has been closed/i.test(message) ||
    /TargetClosedError/i.test(message) ||
    /has been closed/i.test(message) ||
    /Browser has been disconnected/i.test(message)
  );
}

/** Fire-and-forget that never produces an unhandled rejection (closed targets included). */
export function swallow(promise: Promise<unknown>): void {
  void promise.catch((error: unknown) => {
    if (!isTargetClosedError(error)) {
      console.warn(
        `[browser] ignored async failure: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  });
}

/**
 * Applies per-page Client Hints override via CDP. Playwright's `userAgent`
 * context option does not touch `sec-ch-ua`, so this is required to keep
 * `HeadlessChrome` out of UA-CH as well as `navigator.userAgent`.
 */
type CdpSession = {
  send: (method: string, params?: Record<string, unknown>) => Promise<unknown>;
};

/**
 * Emulation overrides live inside their CDP session, so the session is kept
 * alive for the page's lifetime — detaching would silently revert the UA back
 * to `HeadlessChrome`.
 */
const pageCdpSessions = new WeakMap<Page, CdpSession>();

export async function applyStealthToPage(
  context: BrowserContext,
  page: Page,
  override: UserAgentOverride | null,
): Promise<void> {
  if (!override || !page || page.isClosed()) return;
  try {
    let cdp = pageCdpSessions.get(page);
    if (!cdp) {
      cdp = (await context.newCDPSession(page)) as unknown as CdpSession;
      pageCdpSessions.set(page, cdp);
    }
    await cdp.send('Emulation.setUserAgentOverride', {
      userAgent: override.userAgent,
      acceptLanguage: override.acceptLanguage,
      platform: override.platform,
      userAgentMetadata: override.userAgentMetadata,
    });
  } catch (error) {
    if (!isTargetClosedError(error)) {
      console.warn(
        `[browser] could not apply user-agent override: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

export type StoredBrowserState = Awaited<ReturnType<BrowserContext['storageState']>>;

export function storageStateFileFor(profileDir: string, sessionId: string): string {
  const segment = sessionId.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 64) || 'default';
  return path.join(profileDir, segment, 'storageState.json');
}

/** Reads a previously persisted storage state; unreadable files are ignored. */
export function readStorageStateFile(file: string): StoredBrowserState | undefined {
  try {
    if (!fs.existsSync(file)) return undefined;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<StoredBrowserState>;
    if (!parsed || !Array.isArray(parsed.cookies)) return undefined;
    return { cookies: parsed.cookies, origins: Array.isArray(parsed.origins) ? parsed.origins : [] };
  } catch {
    return undefined;
  }
}

/** Persists cookies + localStorage atomically so cf_clearance survives restarts. */
export function writeStorageStateFile(file: string, state: StoredBrowserState): boolean {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state), 'utf8');
    fs.renameSync(tmp, file);
    return true;
  } catch {
    return false;
  }
}
