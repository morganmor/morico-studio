

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type {
  AddonManifest,
  LoadedAddon,
  AddonEvent,
  AddonMatcher,
  AddonHook,
  AddonRegistration,
  AddonRegisterFn,
} from './types.js';
import type { Disposable } from './disposables.js';
import {
  registerAddon,
  unregisterAddon,
  registerAddonHook,
  clearAllAddons,
} from './registry.js';
import { createAddonApi } from './api.js';
import { validateManifest } from './manifest.js';
import { consentSatisfied } from './permissions.js';
import { resolveGraph } from './graph.js';
import { registerContributions, unregisterContributions } from './contributions.js';
import { registerSettingsSchema } from './settings.js';
import { addonLifecycleLog, addonSessionMark } from './logbuffer.js';
import { morikoHome } from '../paths.js';

const ADDONS_DIR = () => path.join(morikoHome, 'addons');

function parseManifest(dir: string): AddonManifest | null {
  const manifestPath = path.join(dir, 'addon.json');
  if (!existsSync(manifestPath)) return null;
  try {
    const raw = readFileSync(manifestPath, 'utf8');
    const parsed = JSON.parse(raw) as AddonManifest;
    if (typeof parsed.id !== 'string' || typeof parsed.name !== 'string') return null;
    return parsed;
  } catch {
    return null;
  }
}


function createEventRegistrar(addonId: string) {
  return (
    event: AddonEvent,
    matcherOrHandler: AddonMatcher | AddonHook,
    handler?: AddonHook,
  ): AddonRegistration & Disposable => {
    const matcher = typeof matcherOrHandler === 'function' ? null : matcherOrHandler;
    const fn = typeof matcherOrHandler === 'function' ? matcherOrHandler : handler;
    if (!fn) return { catch() {}, dispose() {} };
    return registerAddonHook(addonId, event, matcher, fn);
  };
}


export interface AddonModuleV2 {
  activate(ctx: import('./types.js').AddonToolCtx & { api: import('./api.js').AddonApiOptions & Record<string, unknown> }): void | Promise<void>;
  deactivate?(): void | Promise<void>;
}

interface ActiveModule {
  addonId: string;
  module: Partial<AddonModuleV2>;
}


const activeModules = new Map<string, ActiveModule>();


export async function deactivateAddonModule(id: string): Promise<void> {
  const entry = activeModules.get(id);
  activeModules.delete(id);
  if (entry?.module.deactivate) {
    try {
      await entry.module.deactivate();
    } catch (error) {
      console.error(`[addons] deactivate() of "${id}" failed:`, error);
    }
  }
}

async function loadOneAddon(dir: string): Promise<LoadedAddon | null> {
  const t0 = Date.now();
  const rawManifest = parseManifest(dir);
  if (!rawManifest) return null;
  const validation = validateManifest(rawManifest);
  const manifest: AddonManifest = rawManifest;
  const id = manifest.id;

  addonLifecycleLog(id, `load ${dir}`);

  const loaded: LoadedAddon = {
    manifest,
    dir,
    enabled: manifest.enabled !== false,
    loadError: validation.ok ? null : validation.errors.join('; '),
    status: manifest.enabled !== false ? 'active' : 'disabled',
    apiVersion: validation.apiVersion ?? undefined,
  };
  if (!validation.ok) {
    loaded.status = 'invalid';
    addonLifecycleLog(id, `invalid manifest: ${loaded.loadError}`, undefined, 'error');
    return loaded;
  }
  if (!loaded.enabled) {
    loaded.status = 'disabled';
    addonLifecycleLog(id, 'skipped — disabled', undefined);
    return loaded;
  }

  if (validation.apiVersion === '2') {
    const extra = manifest as unknown as Record<string, unknown>;
    const perms = Array.isArray(extra.permissions) ? extra.permissions as string[] : [];
    if (!consentSatisfied(manifest.id, perms)) {
      loaded.status = 'needs-consent';
      addonLifecycleLog(id, `waiting for consent: ${perms.join(', ') || 'declared permissions'}`, undefined, 'warn');
      return loaded;
    }
  }

  const mainRel = (manifest as unknown as Record<string, unknown>).main;
  const registerPath = path.join(dir, 'register.ts');
  const registerJsPath = path.join(dir, 'register.js');
  const mainPath = typeof mainRel === 'string' ? path.resolve(dir, mainRel) : null;
  const entryPath = mainPath && existsSync(mainPath)
    ? mainPath
    : existsSync(registerPath) ? registerPath : existsSync(registerJsPath) ? registerJsPath : null;
  if (entryPath) {
    try {
      // Content hash, not mtime: two writes inside the same millisecond kept the
      // ESM module cache and the reload registered the previous tools only.
      const version = createHash('sha1').update(readFileSync(entryPath)).digest('hex').slice(0, 12);
      // tsx caches transformed sources per filename (a `?v=` query is ignored), so
      // the entry is loaded from a content-addressed sibling copy and cleaned up.
      const copyPath = path.join(
        path.dirname(entryPath),
        `.moriko-entry-${version}${path.extname(entryPath) || '.js'}`,
      );
      let loadPath = entryPath;
      try {
        writeFileSync(copyPath, readFileSync(entryPath));
        loadPath = copyPath;
      } catch {
        loadPath = entryPath;
      }
      const url = pathToFileURL(loadPath).href + `?v=${version}`;
      let mod: Record<string, unknown>;
      try {
        mod = await import(url) as Record<string, unknown>;
      } finally {
        if (loadPath !== entryPath) {
          try { unlinkSync(loadPath); } catch {  }
        }
      }
      const pick = (v: unknown): AddonRegisterFn | undefined =>
        typeof v === 'function' ? (v as AddonRegisterFn) : undefined;
      const fromObj = (obj: unknown): AddonRegisterFn | undefined => {
        if (!obj || typeof obj !== 'object') return undefined;
        const o = obj as Record<string, unknown>;
        return pick(o.register) ?? pick(o.default);
      };
      const v2Activate = typeof (mod as { activate?: unknown }).activate === 'function'
        ? (mod as { activate: (ctx: unknown) => unknown }).activate
        : undefined;
      if (validation.apiVersion === '2' && v2Activate) {
        const api = createAddonApi(manifest.id, { addonDir: dir });
        const on = createEventRegistrar(manifest.id);
        await v2Activate({ id: manifest.id, on, ...api, api });
        activeModules.set(manifest.id, { addonId: manifest.id, module: mod as Partial<AddonModuleV2> });
      } else {
        const registerFn: AddonRegisterFn | undefined =
          pick(mod.register) ??
          pick(mod.default) ??
          fromObj(mod.default) ??
          fromObj(mod.default && (mod.default as Record<string, unknown>).default);
        if (registerFn) {
          const api = createAddonApi(manifest.id, { addonDir: dir });
          const on = createEventRegistrar(manifest.id);
          await registerFn(on, api);
        }
      }
      if (validation.apiVersion === '2') {
        const m2 = manifest as unknown as { contributes?: import('./manifest.js').AddonContributes };
        registerContributions(manifest.id, m2.contributes);
        registerSettingsSchema(manifest.id, m2.contributes?.settings);
      }
      addonLifecycleLog(id, `ready v${manifest.version} (api v${validation.apiVersion})`, Date.now() - t0);
    } catch (error) {
      loaded.loadError = error instanceof Error ? error.message : 'Failed to load addon entry';
      loaded.status = 'error';
      addonLifecycleLog(id, `FAILED to activate: ${loaded.loadError}`, undefined, 'error');
    }
  }
  return loaded;
}

export async function loadAllAddons(): Promise<void> {
  const addonsDir = ADDONS_DIR();
  if (!existsSync(addonsDir)) {
    mkdirSync(addonsDir, { recursive: true });
    return;
  }
  clearAllAddons();
  const entries = readdirSync(addonsDir);
  const staged: LoadedAddon[] = [];
  for (const entry of entries) {
    if (entry.startsWith('.') || entry.includes('.bak')) continue;
    const dir = path.join(addonsDir, entry);
    if (!statSync(dir).isDirectory()) continue;
    const raw = parseManifest(dir);
    if (!raw) continue;
    staged.push({
      manifest: raw,
      dir,
      enabled: raw.enabled !== false,
      loadError: null,
      status: raw.enabled !== false ? 'active' : 'disabled',
    });
  }
  const graph = resolveGraph(
    staged.map((a) => ({
      id: a.manifest.id,
      version: a.manifest.version,
      dependencies: (a.manifest as unknown as Record<string, unknown>).dependencies as Record<string, string> ?? {},
      conflicts: (a.manifest as unknown as Record<string, unknown>).conflicts as string[] ?? [],
    })),
  );
  for (const addon of staged) {
    addonSessionMark(addon.manifest.id, 'session start');
    const blockedReason = graph.blocked[addon.manifest.id];
    if (blockedReason) {
      registerAddon(addon.manifest.id, { ...addon, status: 'blocked', loadError: blockedReason });
      addonLifecycleLog(addon.manifest.id, `blocked: ${blockedReason}`, undefined, 'error');
      continue;
    }
    const loaded = await loadOneAddon(addon.dir);
    if (loaded) registerAddon(loaded.manifest.id, loaded);
  }
}


export const ADDONS_ROOT = ADDONS_DIR;

export async function reloadAddon(id: string, enabledOverride?: boolean): Promise<boolean> {
  if (id.startsWith('.') || id.includes('.bak')) return false;
  const dir = path.join(ADDONS_DIR(), id);
  if (!existsSync(dir)) return false;
  const t0 = Date.now();
  unregisterAddon(id);
  unregisterContributions(id);
  addonLifecycleLog(id, 'reload — unregistered, reloading from disk…');
  const addon = await loadOneAddon(dir);
  if (!addon) return false;
  if (enabledOverride !== undefined) addon.enabled = enabledOverride;
  registerAddon(addon.manifest.id, addon);
  addonLifecycleLog(id, `reloaded (${enabledOverride === false ? 'disabled by user' : addon.status})`, Date.now() - t0);
  return true;
}
