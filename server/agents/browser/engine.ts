import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson } from '../../atomicWrite.js';
import { morikoHome } from '../../paths.js';
import {
  getHostDisplayResolution,
  resolveViewportOrHost,
  type HostDisplayResolution,
} from './display.js';
import {
  detectNativeChromeSync,
  launchNodriverBrowser,
  type NativeChromeDetection,
} from './nodriver.js';
import { mergeLaunchArgs, type BrowserChannel } from './stealth.js';

type PlaywrightModule = typeof import('playwright-core');
type Browser = import('playwright-core').Browser;
type BrowserContext = import('playwright-core').BrowserContext;
type BrowserContextOptions = import('playwright-core').BrowserContextOptions;

export type BrowserEngineMode = 'playwright' | 'nodriver';

export const BROWSER_ENGINES: readonly BrowserEngineMode[] = ['playwright', 'nodriver'] as const;

export function normalizeBrowserEngineMode(raw: unknown): BrowserEngineMode | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().toLowerCase();
  if (cleaned === 'playwright' || cleaned === 'nodriver') return cleaned;
  return null;
}

export const SHARED_BROWSER_ARGS: string[] = [
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-infobars',
  '--disable-features=Translate',
  '--auto-accept-this-tab-capture',
  '--autoplay-policy=no-user-gesture-required',
  '--use-gl=angle',
  '--enable-gpu-rasterization',
  '--ignore-gpu-blocklist',
];

export interface BrowserIdentity {
  engine: BrowserEngineMode;
  channel: BrowserChannel;
  fullVersion: string;
  display: HostDisplayResolution;
  executablePath?: string;
  profileDir?: string;
  debugPort?: number;
}

interface EngineSlot {
  browser: Browser | null;
  launchPromise: Promise<Browser> | null;
  identity: BrowserIdentity | null;
  cleanup: (() => Promise<void>) | null;
}

function createSlot(): EngineSlot {
  return { browser: null, launchPromise: null, identity: null, cleanup: null };
}

const engineSlots: Record<BrowserEngineMode, EngineSlot> = {
  playwright: createSlot(),
  nodriver: createSlot(),
};

let cachedPw: PlaywrightModule | null | undefined;
let cachedDefaultEngine: BrowserEngineMode | null = null;

function enginePreferenceFile(): string {
  return path.join(morikoHome, 'browser-engine.json');
}

function readPersistedEnginePreference(): BrowserEngineMode {
  try {
    const file = enginePreferenceFile();
    if (!fs.existsSync(file)) return 'playwright';
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as { engine?: unknown };
    return normalizeBrowserEngineMode(parsed?.engine) ?? 'playwright';
  } catch {
    return 'playwright';
  }
}

export function getDefaultBrowserEngine(): BrowserEngineMode {
  if (cachedDefaultEngine === null) {
    cachedDefaultEngine = readPersistedEnginePreference();
  }
  return cachedDefaultEngine;
}

export function setDefaultBrowserEngine(mode: BrowserEngineMode): BrowserEngineMode {
  cachedDefaultEngine = mode;
  try {
    atomicWriteJson(enginePreferenceFile(), { engine: mode, updatedAt: Date.now() });
  } catch (error) {
    console.warn(
      `[browser] Failed to persist default browser engine preference: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  return mode;
}

export function resetBrowserEnginePreferenceCache(): void {
  cachedDefaultEngine = null;
}

export interface BrowserEngineCapabilities {
  availableEngines: readonly BrowserEngineMode[];
  defaultEngine: BrowserEngineMode;
  activeIdentities: Partial<Record<BrowserEngineMode, BrowserIdentity>>;
  nativeChrome: NativeChromeDetection;
}

export function getEngineCapabilities(): BrowserEngineCapabilities {
  const activeIdentities: Partial<Record<BrowserEngineMode, BrowserIdentity>> = {};
  for (const mode of BROWSER_ENGINES) {
    const slot = engineSlots[mode];
    if (slot.browser && slot.browser.isConnected() && slot.identity) {
      activeIdentities[mode] = slot.identity;
    }
  }
  return {
    availableEngines: BROWSER_ENGINES,
    defaultEngine: getDefaultBrowserEngine(),
    activeIdentities,
    nativeChrome: detectNativeChromeSync(),
  };
}

/**
 * Active browser engine identity and the host device resolution used to size it.
 */
export function getBrowserIdentity(mode?: BrowserEngineMode): BrowserIdentity | null {
  if (mode) {
    const slot = engineSlots[mode];
    return slot.browser && slot.browser.isConnected() ? slot.identity : null;
  }
  const preferred = engineSlots[getDefaultBrowserEngine()];
  if (preferred.browser && preferred.browser.isConnected() && preferred.identity) {
    return preferred.identity;
  }
  for (const engine of BROWSER_ENGINES) {
    const slot = engineSlots[engine];
    if (slot.browser && slot.browser.isConnected() && slot.identity) {
      return slot.identity;
    }
  }
  return null;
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

function launchErrorMessage(errors: Array<{ label: BrowserChannel; message: string }>): string {
  const details = errors.map((entry) => `${entry.label}: ${entry.message}`).join(' | ');
  return (
    'Could not launch the shared browser (tried channel "chrome", channel "msedge", then bundled "chromium"). ' +
    'Install Google Chrome or Microsoft Edge, or run "npx playwright install chromium" once. ' +
    `Underlying errors: ${details || 'unknown error'}`
  );
}

interface LaunchCandidate {
  channel?: 'chrome' | 'msedge';
  label: BrowserChannel;
}

/**
 * Ordered Playwright engine preference: system Google Chrome first, then system Edge,
 * then the bundled Playwright Chromium build.
 */
const LAUNCH_CANDIDATES: LaunchCandidate[] = [
  { channel: 'chrome', label: 'chrome' },
  { channel: 'msedge', label: 'msedge' },
  { label: 'chromium' },
];

async function launchPlaywrightShared(slot: EngineSlot): Promise<Browser> {
  const pw = await loadPlaywright();
  if (!pw) {
    throw new Error(
      'playwright-core is not installed. Run: pnpm add -D playwright-core — ' +
        'the Playwright browser engine requires it.',
    );
  }

  const hostDisplay = getHostDisplayResolution();
  const args = mergeLaunchArgs(SHARED_BROWSER_ARGS, [
    `--window-size=${hostDisplay.width},${hostDisplay.height}`,
  ]);
  const launchErrors: Array<{ label: BrowserChannel; message: string }> = [];
  let browser: Browser | null = null;
  let launchedAs: BrowserChannel = 'chromium';

  for (const candidate of LAUNCH_CANDIDATES) {
    try {
      browser = await pw.chromium.launch({
        ...(candidate.channel ? { channel: candidate.channel } : {}),
        headless: true,
        args,
      });
      launchedAs = candidate.label;
      break;
    } catch (error) {
      launchErrors.push({
        label: candidate.label,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (!browser) throw new Error(launchErrorMessage(launchErrors));

  const version = browser.version();
  slot.identity = {
    engine: 'playwright',
    channel: launchedAs,
    fullVersion: version,
    display: hostDisplay,
  };
  slot.cleanup = () => browser!.close().catch(() => undefined);

  browser.on('disconnected', () => {
    if (slot.browser === browser) {
      slot.browser = null;
      slot.identity = null;
      slot.cleanup = null;
    }
  });
  slot.browser = browser;
  return browser;
}

async function launchNodriverShared(slot: EngineSlot): Promise<Browser> {
  const hostDisplay = getHostDisplayResolution();
  const launched = await launchNodriverBrowser(hostDisplay);
  const { browser } = launched;

  slot.identity = {
    engine: 'nodriver',
    channel: launched.channel,
    fullVersion: launched.fullVersion,
    display: hostDisplay,
    executablePath: launched.executablePath,
    profileDir: launched.profileDir,
    debugPort: launched.debugPort,
  };
  slot.cleanup = () => launched.close().catch(() => undefined);

  browser.on('disconnected', () => {
    if (slot.browser === browser) {
      slot.browser = null;
      slot.identity = null;
      slot.cleanup = null;
    }
  });
  slot.browser = browser;
  return browser;
}

/**
 * Returns the shared Chromium Browser engine for the requested mode
 * (`'playwright'` or `'nodriver'`, defaulting to the persisted active preference).
 * Sizes the host window strictly from the live OS display resolution.
 */
export async function getSharedBrowser(mode?: BrowserEngineMode): Promise<Browser> {
  const targetMode = mode ?? getDefaultBrowserEngine();
  const slot = engineSlots[targetMode];
  if (slot.browser && slot.browser.isConnected()) return slot.browser;
  if (slot.launchPromise) return slot.launchPromise;

  slot.launchPromise = (
    targetMode === 'nodriver' ? launchNodriverShared(slot) : launchPlaywrightShared(slot)
  ).finally(() => {
    slot.launchPromise = null;
  });

  return slot.launchPromise;
}

export interface EphemeralContextOptions extends BrowserContextOptions {
  engine?: BrowserEngineMode;
}

/**
 * Opens an ephemeral isolated BrowserContext on the active shared engine. Uses the
 * host device display resolution when no explicit viewport is provided.
 * Callers must close the returned context in a finally block.
 */
export async function acquireEphemeralContext(
  options: EphemeralContextOptions = {},
): Promise<BrowserContext> {
  const { engine, ...contextOptions } = options;
  const viewport =
    contextOptions.viewport === null
      ? null
      : resolveViewportOrHost(
          contextOptions.viewport
            ? { width: contextOptions.viewport.width, height: contextOptions.viewport.height }
            : undefined,
        );
  const browser = await getSharedBrowser(engine);
  return browser.newContext({
    deviceScaleFactor: 1,
    ...contextOptions,
    viewport,
  });
}

export function isSharedBrowserAlive(mode?: BrowserEngineMode): boolean {
  if (mode) {
    const slot = engineSlots[mode];
    return Boolean(slot.browser && slot.browser.isConnected());
  }
  return BROWSER_ENGINES.some((engine) => {
    const slot = engineSlots[engine];
    return Boolean(slot.browser && slot.browser.isConnected());
  });
}

async function closeEngineSlot(slot: EngineSlot): Promise<void> {
  const target = slot.browser;
  const cleanup = slot.cleanup;
  slot.browser = null;
  slot.launchPromise = null;
  slot.identity = null;
  slot.cleanup = null;
  if (cleanup) {
    await cleanup().catch(() => undefined);
  } else if (target) {
    await target.close().catch(() => undefined);
  }
}

export async function closeSharedBrowser(mode?: BrowserEngineMode): Promise<void> {
  if (mode) {
    await closeEngineSlot(engineSlots[mode]);
    return;
  }
  await Promise.all(BROWSER_ENGINES.map((engine) => closeEngineSlot(engineSlots[engine])));
}
