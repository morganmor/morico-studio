/**
 * Session-scoped harness supervision state.
 *
 * The harness is an ADVISOR, never a jailer. This module owns only the policy
 * mode (`strict` = advisory supervisor, `openfree` = silent), stream-watchdog
 * telemetry and pending reprimands.
 *
 * There is no work queue, no scoped file lock, no operator freeze, no
 * `verified_locked` state, no micro-stepping and no per-file strike ladder.
 * Files may be edited, overwritten, moved and deleted any number of times for
 * the whole session. Nothing here touches disk.
 */

import { existsSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { atomicWriteJson } from '../atomicWrite.js';
import { appDataDir } from '../paths.js';
import { safeSession } from '../textUtil.js';
import { streamInterceptNotice, type ReasoningViolation } from './harness-stream-watchdog.js';

export type HarnessPolicyMode = 'strict' | 'openfree';

export const HARNESS_POLICY_MODES: readonly HarnessPolicyMode[] = ['strict', 'openfree'] as const;

export function normalizeHarnessPolicyMode(raw: unknown): HarnessPolicyMode {
  return raw === 'openfree' ? 'openfree' : 'strict';
}

export interface StreamInterceptRecord {
  id: string;
  pattern: string;
  snippet: string;
  notice: string;
  at: number;
}

export interface HarnessQueueSnapshot {
  sessionId: string;
  policyMode: HarnessPolicyMode;
  readOnlyMode: boolean;
  muteOutput: boolean;
  disabledTools: string[];
  streamStrikes: number;
  pendingReprimands: number;
}

interface HarnessSessionState {
  sessionId: string;
  policyMode: HarnessPolicyMode;
  readOnlyMode: boolean;
  muteOutput?: boolean;
  disabledTools: Set<string>;
  streamStrikes: number;
  reprimandSeq: number;
  pendingReprimands: StreamInterceptRecord[];
  updatedAt: number;
}

const MAX_SESSIONS = 200;
const MAX_PENDING_REPRIMANDS = 6;

const sessions = new Map<string, HarnessSessionState>();
const readOnlyListeners = new Map<string, Set<(readOnly: boolean) => void>>();
const muteOutputListeners = new Map<string, Set<(muteOutput: boolean) => void>>();
const disabledToolsListeners = new Map<string, Set<(disabledTools: string[]) => void>>();
const HARNESS_SESSIONS_DIR = path.join(appDataDir, 'harness-sessions');

interface PersistedHarnessSession {
  sessionId: string;
  policyMode?: HarnessPolicyMode;
  readOnlyMode?: boolean;
  muteOutput?: boolean;
  disabledTools?: string[];
  streamStrikes?: number;
  reprimandSeq?: number;
  pendingReprimands?: StreamInterceptRecord[];
  updatedAt?: number;
}

export function normalizeToolWireName(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  return trimmed.startsWith('agent__') ? trimmed : `agent__${trimmed}`;
}

function sortedDisabledList(set: ReadonlySet<string>): string[] {
  return [...set].sort();
}

function sessionStateFilePath(key: string): string {
  return path.join(HARNESS_SESSIONS_DIR, `${safeSession(key)}.json`);
}

function persistSessionState(state: HarnessSessionState): void {
  const payload: PersistedHarnessSession = {
    sessionId: state.sessionId,
    policyMode: state.policyMode,
    readOnlyMode: state.readOnlyMode,
    ...(typeof state.muteOutput === 'boolean' ? { muteOutput: state.muteOutput } : {}),
    disabledTools: sortedDisabledList(state.disabledTools),
    streamStrikes: state.streamStrikes,
    reprimandSeq: state.reprimandSeq,
    pendingReprimands: [...state.pendingReprimands],
    updatedAt: state.updatedAt,
  };
  try {
    atomicWriteJson(sessionStateFilePath(state.sessionId), payload);
  } catch (error) {
    throw new Error(
      `[HARNESS STORAGE ERROR]: Failed to persist session "${state.sessionId}": ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function loadPersistedSessionState(key: string): HarnessSessionState | null {
  const file = sessionStateFilePath(key);
  if (!existsSync(file)) return null;
  let raw: Partial<PersistedHarnessSession>;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<PersistedHarnessSession>;
  } catch (error) {
    throw new Error(
      `[HARNESS STORAGE ERROR]: Corrupt persisted harness state at "${file}": ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!raw || typeof raw !== 'object') {
    throw new Error(`[HARNESS STORAGE ERROR]: Invalid persisted harness state schema at "${file}".`);
  }
  const disabledSet = new Set<string>();
  if (Array.isArray(raw.disabledTools)) {
    for (const item of raw.disabledTools) {
      if (typeof item === 'string') {
        const normalized = normalizeToolWireName(item);
        if (normalized) disabledSet.add(normalized);
      }
    }
  }
  return {
    sessionId: key,
    policyMode: normalizeHarnessPolicyMode(raw.policyMode),
    readOnlyMode: raw.readOnlyMode === true,
    muteOutput: typeof raw.muteOutput === 'boolean' ? raw.muteOutput : undefined,
    disabledTools: disabledSet,
    streamStrikes: typeof raw.streamStrikes === 'number' ? raw.streamStrikes : 0,
    reprimandSeq: typeof raw.reprimandSeq === 'number' ? raw.reprimandSeq : 0,
    pendingReprimands: Array.isArray(raw.pendingReprimands)
      ? raw.pendingReprimands.filter((entry): entry is StreamInterceptRecord => Boolean(entry) && typeof entry === 'object')
      : [],
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : Date.now(),
  };
}

export function normalizeHarnessPath(raw: string): string {
  const trimmed = raw.trim().replace(/\\/g, '/');
  if (!trimmed) return '';
  const collapsed = trimmed.replace(/\/{2,}/g, '/').replace(/^\.\//, '');
  return collapsed.length > 1 && collapsed.endsWith('/') ? collapsed.slice(0, -1) : collapsed;
}

export function sessionKey(sessionId?: string): string {
  return sessionId && sessionId.trim() ? sessionId.trim() : '__default__';
}

/**
 * Scratch/recon scratchpads are standalone observation artifacts, not
 * application modules. They are exempt from supervisory advisories so probe
 * scripts never produce noisy compiler/TODO notes.
 */
const HARNESS_SCRATCH_DIRS = ['.recon', '_recon'] as const;

export function isHarnessScratchPath(rawPath: string): boolean {
  const normalized = normalizeHarnessPath(rawPath).toLowerCase();
  if (!normalized) return false;
  const segments = normalized.split('/');
  return HARNESS_SCRATCH_DIRS.some((dir) => segments.includes(dir));
}

function createState(sessionId: string): HarnessSessionState {
  return {
    sessionId,
    policyMode: 'strict',
    readOnlyMode: false,
    disabledTools: new Set(),
    streamStrikes: 0,
    reprimandSeq: 0,
    pendingReprimands: [],
    updatedAt: Date.now(),
  };
}

function stateFor(sessionId?: string): HarnessSessionState {
  const key = sessionKey(sessionId);
  const existing = sessions.get(key);
  if (existing) {
    existing.updatedAt = Date.now();
    return existing;
  }
  const fresh = loadPersistedSessionState(key) ?? createState(key);
  sessions.set(key, fresh);
  if (sessions.size > MAX_SESSIONS) {
    const oldest = sessions.keys().next().value;
    if (typeof oldest === 'string' && oldest !== key) sessions.delete(oldest);
  }
  return fresh;
}

export function getHarnessQueueSnapshot(sessionId?: string): HarnessQueueSnapshot {
  const state = stateFor(sessionId);
  return {
    sessionId: state.sessionId,
    policyMode: state.policyMode,
    readOnlyMode: state.readOnlyMode,
    muteOutput: state.muteOutput === true,
    disabledTools: sortedDisabledList(state.disabledTools),
    streamStrikes: state.streamStrikes,
    pendingReprimands: state.pendingReprimands.length,
  };
}

export function getDisabledTools(sessionId?: string): string[] {
  if (!sessionId || !sessionId.trim()) return [];
  return sortedDisabledList(stateFor(sessionId).disabledTools);
}

export function getDisabledToolsSignature(sessionId?: string): string {
  if (!sessionId || !sessionId.trim()) return '';
  const set = stateFor(sessionId).disabledTools;
  if (set.size === 0) return '';
  return sortedDisabledList(set).join(',');
}

export function isToolDisabledForSession(sessionId: string | undefined, wireName: string): boolean {
  if (!sessionId || !sessionId.trim()) return false;
  const normalized = normalizeToolWireName(wireName);
  if (!normalized) return false;
  if (normalized === 'agent__harness_choice' || normalized === 'agent__harness_lockdown') {
    return false;
  }
  return stateFor(sessionId).disabledTools.has(normalized);
}

export function toolDisabledBlockedMessage(wireName: string): string {
  const normalized = normalizeToolWireName(wireName) || wireName;
  return (
    `TOOL DISABLED BY USER — ${normalized} is turned OFF in Tools Bucket for this session. ` +
    `Nothing was executed. Do not call ${normalized} while it is disabled.`
  );
}

export function onSessionDisabledToolsChange(
  sessionId: string | undefined,
  listener: (disabledTools: string[]) => void,
): () => void {
  const key = sessionKey(sessionId);
  let bucket = disabledToolsListeners.get(key);
  if (!bucket) {
    bucket = new Set();
    disabledToolsListeners.set(key, bucket);
  }
  bucket.add(listener);
  return () => {
    const active = disabledToolsListeners.get(key);
    if (!active) return;
    active.delete(listener);
    if (active.size === 0) disabledToolsListeners.delete(key);
  };
}

export function setSessionToolEnabled(
  sessionId: string | undefined,
  wireName: string,
  enabled: boolean,
): HarnessQueueSnapshot {
  const normalized = normalizeToolWireName(wireName);
  if (!normalized) {
    throw new Error('A non-empty tool "wireName" is required.');
  }
  if (normalized === 'agent__harness_choice' || normalized === 'agent__harness_lockdown') {
    throw new Error(`Internal harness tool "${normalized}" cannot be toggled.`);
  }
  const state = stateFor(sessionId);
  const had = state.disabledTools.has(normalized);
  const shouldDisable = enabled !== true;
  if (had === shouldDisable) {
    return getHarnessQueueSnapshot(sessionId);
  }

  const prev = new Set(state.disabledTools);
  if (shouldDisable) state.disabledTools.add(normalized);
  else state.disabledTools.delete(normalized);
  state.updatedAt = Date.now();

  try {
    persistSessionState(state);
  } catch (error) {
    state.disabledTools = prev;
    throw error;
  }

  const list = sortedDisabledList(state.disabledTools);
  const listeners = disabledToolsListeners.get(state.sessionId);
  if (listeners) {
    for (const listener of [...listeners]) {
      try {
        listener(list);
      } catch (error) {
        console.error('[harness] disabledTools listener failed:', error);
      }
    }
  }
  return getHarnessQueueSnapshot(sessionId);
}

export function isSessionReadOnly(sessionId?: string): boolean {
  if (!sessionId || !sessionId.trim()) return false;
  return stateFor(sessionId).readOnlyMode === true;
}

export function onSessionReadOnlyChange(
  sessionId: string | undefined,
  listener: (readOnly: boolean) => void,
): () => void {
  const key = sessionKey(sessionId);
  let bucket = readOnlyListeners.get(key);
  if (!bucket) {
    bucket = new Set();
    readOnlyListeners.set(key, bucket);
  }
  bucket.add(listener);
  return () => {
    const active = readOnlyListeners.get(key);
    if (!active) return;
    active.delete(listener);
    if (active.size === 0) readOnlyListeners.delete(key);
  };
}

export function setSessionReadOnly(
  sessionId: string | undefined,
  readOnly: boolean,
): HarnessQueueSnapshot {
  const state = stateFor(sessionId);
  const next = readOnly === true;
  const changed = state.readOnlyMode !== next;
  state.readOnlyMode = next;
  state.updatedAt = Date.now();
  if (changed) {
    const listeners = readOnlyListeners.get(state.sessionId);
    if (listeners) {
      for (const listener of [...listeners]) {
        try {
          listener(next);
        } catch (error) {
          console.error('[harness] readOnly listener failed:', error);
        }
      }
    }
  }
  persistSessionState(state);
  return getHarnessQueueSnapshot(sessionId);
}

export function getSessionMuteOutputOverride(sessionId?: string): boolean | undefined {
  if (!sessionId || !sessionId.trim()) return undefined;
  return stateFor(sessionId).muteOutput;
}

export function isSessionMuteOutput(sessionId?: string): boolean {
  return getSessionMuteOutputOverride(sessionId) === true;
}

export function onSessionMuteOutputChange(
  sessionId: string | undefined,
  listener: (muteOutput: boolean) => void,
): () => void {
  const key = sessionKey(sessionId);
  let bucket = muteOutputListeners.get(key);
  if (!bucket) {
    bucket = new Set();
    muteOutputListeners.set(key, bucket);
  }
  bucket.add(listener);
  return () => {
    const active = muteOutputListeners.get(key);
    if (!active) return;
    active.delete(listener);
    if (active.size === 0) muteOutputListeners.delete(key);
  };
}

export function setSessionMuteOutput(
  sessionId: string | undefined,
  muteOutput: boolean,
): HarnessQueueSnapshot {
  const state = stateFor(sessionId);
  const next = muteOutput === true;
  const prev = state.muteOutput;
  if (prev === next) {
    return getHarnessQueueSnapshot(sessionId);
  }
  state.muteOutput = next;
  state.updatedAt = Date.now();
  try {
    persistSessionState(state);
  } catch (error) {
    state.muteOutput = prev;
    throw error;
  }
  const listeners = muteOutputListeners.get(state.sessionId);
  if (listeners) {
    for (const listener of [...listeners]) {
      try {
        listener(next);
      } catch (error) {
        console.error('[harness] muteOutput listener failed:', error);
      }
    }
  }
  return getHarnessQueueSnapshot(sessionId);
}

export function getHarnessPolicyMode(sessionId?: string): HarnessPolicyMode {
  return stateFor(sessionId).policyMode;
}

export function isHarnessOpenFree(sessionId?: string): boolean {
  return stateFor(sessionId).policyMode === 'openfree';
}

/**
 * True while Strict supervision is active. Supervision is advisory only and
 * never blocks a mutation.
 */
export function isHarnessEnforcing(sessionId?: string): boolean {
  return stateFor(sessionId).policyMode === 'strict';
}

export function setHarnessPolicyMode(sessionId: string | undefined, mode: HarnessPolicyMode): HarnessQueueSnapshot {
  const state = stateFor(sessionId);
  state.policyMode = normalizeHarnessPolicyMode(mode);
  if (state.policyMode === 'openfree') {
    // OpenFree is silent: drop watchdog telemetry so nothing re-enters a turn.
    state.streamStrikes = 0;
    state.pendingReprimands = [];
  }
  state.updatedAt = Date.now();
  persistSessionState(state);
  return getHarnessQueueSnapshot(sessionId);
}

export function recordStreamInterception(
  sessionId: string | undefined,
  violation: ReasoningViolation,
): { strikeCount: number; notice: string } {
  const state = stateFor(sessionId);
  const notice = streamInterceptNotice(violation);
  if (state.policyMode === 'openfree') {
    return { strikeCount: state.streamStrikes, notice };
  }
  state.streamStrikes += 1;
  state.reprimandSeq += 1;
  state.pendingReprimands.push({
    id: `harness-stream-intercept-${state.reprimandSeq}`,
    pattern: violation.pattern,
    // The raw offending snippet is deliberately dropped: re-injecting matched
    // text into the next prompt would re-trigger the watchdog on its own
    // diagnostic and trap the agent in a kill loop.
    snippet: '',
    notice,
    at: violation.at,
  });
  if (state.pendingReprimands.length > MAX_PENDING_REPRIMANDS) {
    state.pendingReprimands = state.pendingReprimands.slice(-MAX_PENDING_REPRIMANDS);
  }
  persistSessionState(state);
  return { strikeCount: state.streamStrikes, notice };
}

export function takeStreamReprimands(sessionId?: string): StreamInterceptRecord[] {
  const state = stateFor(sessionId);
  if (state.pendingReprimands.length === 0) return [];
  const drained = state.pendingReprimands;
  state.pendingReprimands = [];
  persistSessionState(state);
  return drained;
}

export function resetHarnessSession(sessionId?: string): void {
  const key = sessionKey(sessionId);
  sessions.delete(key);
  try {
    rmSync(sessionStateFilePath(key), { force: true });
  } catch {
    // Best-effort cleanup; an unreadable file must never break a session reset.
  }
}
