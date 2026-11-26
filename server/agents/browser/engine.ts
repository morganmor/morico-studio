import {
  STEALTH_LAUNCH_ARGS,
  buildUserAgentOverride,
  mergeLaunchArgs,
  type BrowserChannel,
  type UserAgentOverride,
} from './stealth.js';

type PlaywrightModule = typeof import('playwright-core');
type Browser = import('playwright-core').Browser;
type BrowserContext = import('playwright-core').BrowserContext;
type BrowserContextOptions = import('playwright-core').BrowserContextOptions;

let cachedPw: PlaywrightModule | null | undefined;
let sharedBrowser: Browser | null = null;
let launchPromise: Promise<Browser> | null = null;

export const SHARED_BROWSER_ARGS: string[] = [
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-blink-features=AutomationControlled',
  '--disable-features=Translate',
  '--auto-accept-this-tab-capture',
  '--autoplay-policy=no-user-gesture-required',
  '--use-gl=angle',
  '--enable-gpu-rasterization',
  '--enable-unsafe-swiftshader',
  '--ignore-gpu-blocklist',
];

export interface BrowserIdentity {
  channel: BrowserChannel;
  fullVersion: string;
  ua: UserAgentOverride;
}

let identity: BrowserIdentity | null = null;

/**
 * The engine actually in use plus the matching UA/Client-Hints payload derived
 * from its real version, so pages never see `HeadlessChrome`.
 */
export function getBrowserIdentity(): BrowserIdentity | null {
  return identity;
}

export async function loadPlaywright(): Promise<PlaywrightModule | null> {
  if (cachedPw !== undefined) return cachedPw;
  try {
    const imported = await import('playwright-core');
    cachedPw = (imported as { default?: PlaywrightModule }).default ?? imported;
    return cachedPw;
  } catch {
    cachedPw = null;
    return null;
  }
}

function launchErrorMessage(error: unknown): string {
  return (
    'Could not launch the shared headless browser (tried channel "chrome", channel "msedge", then bundled "chromium"). ' +
    'Install Google Chrome or Microsoft Edge, or run "npx playwright install chromium" once. ' +
    `Underlying error: ${error instanceof Error ? error.message : String(error)}`
  );
}

interface LaunchCandidate {
  channel?: 'chrome' | 'msedge';
  label: BrowserChannel;
}

/**
 * Ordered engine preference: real Google Chrome first (authentic TLS/codec/WebGL
 * fingerprint), then system Edge, then the bundled Chromium build.
 */
const LAUNCH_CANDIDATES: LaunchCandidate[] = [
  { channel: 'chrome', label: 'chrome' },
  { channel: 'msedge', label: 'msedge' },
  { label: 'chromium' },
];

/**
 * Returns the single shared Chromium Browser engine reused across interactive
 * browser sessions, screenshots, spatial runtime probes, and game probes.
 */
export async function getSharedBrowser(): Promise<Browser> {
  if (sharedBrowser && sharedBrowser.isConnected()) return sharedBrowser;
  if (launchPromise) return launchPromise;

  launchPromise = (async () => {
    const pw = await loadPlaywright();
    if (!pw) {
      throw new Error(
        'playwright-core is not installed. Run: pnpm add -D playwright-core — ' +
          'the shared headless browser requires it.',
      );
    }

    const args = mergeLaunchArgs(SHARED_BROWSER_ARGS, STEALTH_LAUNCH_ARGS);
    let lastError: unknown = null;
    let browser: Browser | null = null;
    let launchedAs: BrowserChannel = 'chromium';

    for (const candidate of LAUNCH_CANDIDATES) {
      try {
        browser = await pw.chromium.launch({
          ...(candidate.channel ? { channel: candidate.channel } : {}),
          headless: true,
          ignoreDefaultArgs: ['--enable-automation'],
          args,
        });
        launchedAs = candidate.label;
        break;
      } catch (error) {
        lastError = error;
      }
    }

    if (!browser) throw new Error(launchErrorMessage(lastError));

    const version = browser.version();
    identity = {
      channel: launchedAs,
      fullVersion: version,
      ua: buildUserAgentOverride(version, launchedAs),
    };

    browser.on('disconnected', () => {
      if (sharedBrowser === browser) {
        sharedBrowser = null;
        identity = null;
      }
    });
    sharedBrowser = browser;
    return browser;
  })().finally(() => {
    launchPromise = null;
  });

  return launchPromise;
}

/**
 * Opens an ephemeral isolated BrowserContext on the shared engine. Callers
 * must close the returned context in a finally block so cookies and tabs
 * never leak across runs.
 */
export async function acquireEphemeralContext(
  options: BrowserContextOptions = {},
): Promise<BrowserContext> {
  const browser = await getSharedBrowser();
  return browser.newContext({
    deviceScaleFactor: 1,
    ...options,
  });
}

export function isSharedBrowserAlive(): boolean {
  return Boolean(sharedBrowser && sharedBrowser.isConnected());
}

export async function closeSharedBrowser(): Promise<void> {
  const target = sharedBrowser;
  sharedBrowser = null;
  launchPromise = null;
  identity = null;
  if (target) {
    await target.close().catch(() => undefined);
  }
}
