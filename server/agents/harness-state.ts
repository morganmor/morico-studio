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

import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { atomicWriteJson } from '../atomicWrite.js';
import { appDataDir } from '../paths.js';
import { safeSession } from '../textUtil.js';
import type {
  GateAutoDecisionMode,
  LiveEnforcementStateDTO,
  LiveProbationStateDTO,
} from '../contracts.js';
import {
  createUniformAutoDecisionBucket,
  deriveAggregateAutoDecisionMode,
  isAutoDecisionMode,
  isAutoDecisionPanelId,
  normalizeAutoDecisionBucket,
  type AutoDecisionBucketMap,
  type AutoDecisionPanelId,
} from '../../shared/autoDecisionBucket.js';
import {
  defaultShellKindForPlatform,
  isShellKind,
  type ShellKind,
} from '../../shared/shellConfig.js';
import {
  defaultAutoContinueConfig,
  normalizeAutoContinueConfig,
  type AutoContinueConfig,
} from '../../shared/autoContinueConfig.js';
import {
  defaultSessionShellListConfig,
  sanitizeSessionShellListConfig,
  SHELL_LIST_MAX_ENTRIES,
  shellListRuleDedupeKey,
  validateShellListRule,
  type SessionShellListConfig,
  type ShellListEntry,
} from '../../shared/shellList.js';
import { streamInterceptNotice, type ReasoningViolation } from './harness-stream-watchdog.js';

export type HarnessPolicyMode = 'strict' | 'openfree';

export const HARNESS_POLICY_MODES: readonly HarnessPolicyMode[] = ['strict', 'openfree'] as const;

export function normalizeHarnessPolicyMode(raw: unknown): HarnessPolicyMode {
  return raw === 'openfree' ? 'openfree' : 'strict';
}

export function normalizeGateAutoDecision(raw: unknown): GateAutoDecisionMode {
  return raw === 'accept' || raw === 'reject' ? raw : 'off';
}

export type LiveProbationState = LiveProbationStateDTO;
export type LiveEnforcementState = LiveEnforcementStateDTO;

export function normalizeProbationLevel(raw: unknown): 1 | 2 | 3 | 4 | 5 {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const clamped = Math.max(1, Math.min(5, Math.trunc(raw)));
    return clamped as 1 | 2 | 3 | 4 | 5;
  }
  return 1;
}

export function normalizeEnforcementLevel(raw: unknown): 0 | 1 | 2 | 3 | 4 | 5 {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const clamped = Math.max(0, Math.min(5, Math.trunc(raw)));
    return clamped as 0 | 1 | 2 | 3 | 4 | 5;
  }
  return 0;
}

export function normalizeLiveProbationState(
  raw: unknown,
  fallback?: Partial<LiveProbationState>,
): LiveProbationState {
  const src = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const enabled =
    typeof src.enabled === 'boolean'
      ? src.enabled
      : typeof fallback?.enabled === 'boolean'
        ? fallback.enabled
        : false;
  const level =
    src.level !== undefined
      ? normalizeProbationLevel(src.level)
      : fallback?.level !== undefined
        ? normalizeProbationLevel(fallback.level)
        : 1;
  const outputFrozen =
    typeof src.outputFrozen === 'boolean'
      ? src.outputFrozen
      : src.level !== undefined
        ? level === 4
        : typeof fallback?.outputFrozen === 'boolean'
          ? fallback.outputFrozen
          : level === 4;
  const evadeAt =
    typeof src.evadeAt === 'number' && Number.isFinite(src.evadeAt)
      ? src.evadeAt
      : src.evadeAt === null
        ? undefined
        : fallback?.evadeAt;
  const continueCount =
    typeof src.continueCount === 'number' && Number.isFinite(src.continueCount)
      ? Math.max(0, Math.trunc(src.continueCount))
      : fallback?.continueCount;
  const continueSeized =
    typeof src.continueSeized === 'boolean'
      ? src.continueSeized
      : fallback?.continueSeized;
  return {
    enabled,
    level,
    outputFrozen,
    ...(evadeAt !== undefined ? { evadeAt } : {}),
    ...(continueCount !== undefined ? { continueCount } : {}),
    ...(continueSeized !== undefined ? { continueSeized } : {}),
  };
}

export function normalizeLiveEnforcementState(
  raw: unknown,
  fallback?: Partial<LiveEnforcementState>,
): LiveEnforcementState {
  const src = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const level =
    src.level !== undefined
      ? normalizeEnforcementLevel(src.level)
      : fallback?.level !== undefined
        ? normalizeEnforcementLevel(fallback.level)
        : 0;
  const mode: 'manual' | 'auto' =
    src.mode === 'auto' || src.mode === 'manual'
      ? src.mode
      : fallback?.mode === 'auto'
        ? 'auto'
        : 'manual';
  const message =
    typeof src.message === 'string'
      ? src.message
      : typeof fallback?.message === 'string'
        ? fallback.message
        : '';
  return { level, mode, message };
}

export interface StreamInterceptRecord {
  id: string;
  pattern: string;
  snippet: string;
  notice: string;
  at: number;
}

export interface LiveContextNotice {
  id: string;
  title: string;
  content: string;
  at: number;
}

export interface HarnessQueueSnapshot {
  sessionId: string;
  policyMode: HarnessPolicyMode;
  readOnlyMode: boolean;
  muteOutput: boolean;
  gateAutoDecision: GateAutoDecisionMode;
  autoDecisionBucket: AutoDecisionBucketMap;
  disabledTools: string[];
  shellList: SessionShellListConfig;
  probation?: LiveProbationState;
  enforcement?: LiveEnforcementState;
  streamStrikes: number;
  pendingReprimands: number;
}

interface HarnessSessionState {
  sessionId: string;
  policyMode: HarnessPolicyMode;
  readOnlyMode: boolean;
  muteOutput?: boolean;
  gateAutoDecision?: GateAutoDecisionMode;
  autoDecisionBucket?: AutoDecisionBucketMap;
  shellKind?: ShellKind;
  autoContinue?: AutoContinueConfig;
  disabledTools: Set<string>;
  shellList?: SessionShellListConfig;
  probation?: LiveProbationState;
  enforcement?: LiveEnforcementState;
  streamStrikes: number;
  reprimandSeq: number;
  pendingReprimands: StreamInterceptRecord[];
  updatedAt: number;
}

const MAX_SESSIONS = 200;
const MAX_PENDING_REPRIMANDS = 6;
const MAX_LIVE_CONTEXT_NOTICES = 16;

const sessions = new Map<string, HarnessSessionState>();
const liveContextNotices = new Map<string, LiveContextNotice[]>();
const readOnlyListeners = new Map<string, Set<(readOnly: boolean) => void>>();
const muteOutputListeners = new Map<string, Set<(muteOutput: boolean) => void>>();
const gateAutoDecisionListeners = new Map<string, Set<(mode: GateAutoDecisionMode) => void>>();
const autoDecisionBucketListeners = new Set<(bucket: AutoDecisionBucketMap) => void>();
const shellKindListeners = new Set<(shell: ShellKind) => void>();
const autoContinueListeners = new Set<(config: AutoContinueConfig) => void>();
const disabledToolsListeners = new Map<string, Set<(disabledTools: string[]) => void>>();
const shellListListeners = new Map<string, Set<(config: SessionShellListConfig) => void>>();
const probationListeners = new Map<
  string,
  Set<(next: LiveProbationState, prev?: LiveProbationState) => void>
>();
const enforcementListeners = new Map<
  string,
  Set<(next: LiveEnforcementState, prev?: LiveEnforcementState) => void>
>();
const HARNESS_SESSIONS_DIR = path.join(appDataDir, 'harness-sessions');

interface PersistedHarnessSession {
  sessionId: string;
  policyMode?: HarnessPolicyMode;
  readOnlyMode?: boolean;
  muteOutput?: boolean;
  gateAutoDecision?: GateAutoDecisionMode;
  autoDecisionBucket?: Partial<Record<AutoDecisionPanelId, GateAutoDecisionMode | boolean>>;
  shellKind?: ShellKind;
  autoContinue?: Partial<AutoContinueConfig>;
  disabledTools?: string[];
  shellList?: SessionShellListConfig;
  probation?: LiveProbationState;
  enforcement?: LiveEnforcementState;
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
    ...(state.gateAutoDecision !== undefined ? { gateAutoDecision: state.gateAutoDecision } : {}),
    ...(state.sessionId === '__default__' && state.autoDecisionBucket !== undefined
      ? { autoDecisionBucket: { ...state.autoDecisionBucket } }
      : {}),
    ...(state.sessionId === '__default__' && state.shellKind !== undefined
      ? { shellKind: state.shellKind }
      : {}),
    ...(state.sessionId === '__default__' && state.autoContinue !== undefined
      ? { autoContinue: { ...state.autoContinue } }
      : {}),
    disabledTools: sortedDisabledList(state.disabledTools),
    ...(state.sessionId !== '__default__' && state.shellList !== undefined
      ? { shellList: cloneShellList(state.shellList) }
      : {}),
    ...(state.probation ? { probation: { ...state.probation } } : {}),
    ...(state.enforcement ? { enforcement: { ...state.enforcement } } : {}),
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
    const text = readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    raw = JSON.parse(text) as Partial<PersistedHarnessSession>;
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
  const legacyGlobalMode =
    key === '__default__' && raw.gateAutoDecision !== undefined
      ? normalizeGateAutoDecision(raw.gateAutoDecision)
      : undefined;
  return {
    sessionId: key,
    policyMode: normalizeHarnessPolicyMode(raw.policyMode),
    readOnlyMode: raw.readOnlyMode === true,
    muteOutput: typeof raw.muteOutput === 'boolean' ? raw.muteOutput : undefined,
    gateAutoDecision:
      raw.gateAutoDecision !== undefined &&
      (key === '__default__' || raw.gateAutoDecision === 'accept' || raw.gateAutoDecision === 'reject')
        ? normalizeGateAutoDecision(raw.gateAutoDecision)
        : undefined,
    autoDecisionBucket:
      key === '__default__' && (raw.autoDecisionBucket !== undefined || legacyGlobalMode !== undefined)
        ? normalizeAutoDecisionBucket(raw.autoDecisionBucket, legacyGlobalMode)
        : undefined,
    shellKind:
      key === '__default__' && isShellKind(raw.shellKind)
        ? raw.shellKind
        : undefined,
    autoContinue:
      key === '__default__' && raw.autoContinue !== undefined
        ? normalizeAutoContinueConfig(raw.autoContinue)
        : undefined,
    disabledTools: disabledSet,
    shellList:
      key !== '__default__' && raw.shellList !== undefined
        ? sanitizeSessionShellListConfig(raw.shellList)
        : undefined,
    probation:
      raw.probation && typeof raw.probation === 'object'
        ? normalizeLiveProbationState(raw.probation)
        : undefined,
    enforcement:
      raw.enforcement && typeof raw.enforcement === 'object'
        ? normalizeLiveEnforcementState(raw.enforcement)
        : undefined,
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
  const bucket = getAutoDecisionBucket();
  return {
    sessionId: state.sessionId,
    policyMode: state.policyMode,
    readOnlyMode: state.readOnlyMode,
    muteOutput: state.muteOutput === true,
    gateAutoDecision: deriveAggregateAutoDecisionMode(bucket),
    autoDecisionBucket: bucket,
    disabledTools: sortedDisabledList(state.disabledTools),
    shellList:
      state.sessionId === '__default__'
        ? defaultSessionShellListConfig()
        : cloneShellList(state.shellList ?? defaultSessionShellListConfig()),
    ...(state.probation ? { probation: { ...state.probation } } : {}),
    ...(state.enforcement ? { enforcement: { ...state.enforcement } } : {}),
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
  if (normalized === 'agent__harness_lockdown') {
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
  if (normalized === 'agent__harness_lockdown') {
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

export function setSessionToolsEnabledBulk(
  sessionId: string | undefined,
  updates: ReadonlyArray<{ wireName: string; enabled: boolean }>,
): { snapshot: HarnessQueueSnapshot; seized: string[]; restored: string[] } {
  const state = stateFor(sessionId);
  const prev = new Set(state.disabledTools);
  const seized: string[] = [];
  const restored: string[] = [];

  for (const item of updates) {
    const normalized = normalizeToolWireName(item.wireName);
    if (!normalized) {
      throw new Error('A non-empty tool "wireName" is required.');
    }
    if (normalized === 'agent__harness_lockdown') {
      throw new Error(`Internal harness tool "${normalized}" cannot be toggled.`);
    }
    const had = state.disabledTools.has(normalized);
    const shouldDisable = item.enabled !== true;
    if (had === shouldDisable) continue;
    if (shouldDisable) {
      state.disabledTools.add(normalized);
      seized.push(normalized);
    } else {
      state.disabledTools.delete(normalized);
      restored.push(normalized);
    }
  }

  if (seized.length === 0 && restored.length === 0) {
    return { snapshot: getHarnessQueueSnapshot(sessionId), seized: [], restored: [] };
  }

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
  return {
    snapshot: getHarnessQueueSnapshot(sessionId),
    seized: seized.sort(),
    restored: restored.sort(),
  };
}

export function getSessionProbationOverride(sessionId?: string): LiveProbationState | undefined {
  if (!sessionId || !sessionId.trim()) return undefined;
  const prob = stateFor(sessionId).probation;
  return prob ? { ...prob } : undefined;
}

export function onSessionProbationChange(
  sessionId: string | undefined,
  listener: (next: LiveProbationState, prev?: LiveProbationState) => void,
): () => void {
  const key = sessionKey(sessionId);
  let bucket = probationListeners.get(key);
  if (!bucket) {
    bucket = new Set();
    probationListeners.set(key, bucket);
  }
  bucket.add(listener);
  return () => {
    const active = probationListeners.get(key);
    if (!active) return;
    active.delete(listener);
    if (active.size === 0) probationListeners.delete(key);
  };
}

export function setSessionProbation(
  sessionId: string | undefined,
  patch: Partial<LiveProbationState>,
): { snapshot: HarnessQueueSnapshot; state: LiveProbationState; prev?: LiveProbationState; changed: boolean } {
  const state = stateFor(sessionId);
  const prev = state.probation ? { ...state.probation } : undefined;
  const next = normalizeLiveProbationState(patch, prev);
  const changed =
    !prev ||
    prev.enabled !== next.enabled ||
    prev.level !== next.level ||
    prev.outputFrozen !== next.outputFrozen ||
    prev.evadeAt !== next.evadeAt ||
    prev.continueCount !== next.continueCount ||
    prev.continueSeized !== next.continueSeized;

  if (!changed) {
    return { snapshot: getHarnessQueueSnapshot(sessionId), state: { ...next }, prev, changed: false };
  }

  state.probation = next;
  state.updatedAt = Date.now();
  try {
    persistSessionState(state);
  } catch (error) {
    state.probation = prev;
    throw error;
  }

  const listeners = probationListeners.get(state.sessionId);
  if (listeners) {
    for (const listener of [...listeners]) {
      try {
        listener({ ...next }, prev ? { ...prev } : undefined);
      } catch (error) {
        console.error('[harness] probation listener failed:', error);
      }
    }
  }
  return { snapshot: getHarnessQueueSnapshot(sessionId), state: { ...next }, prev, changed: true };
}

export function getSessionEnforcementOverride(sessionId?: string): LiveEnforcementState | undefined {
  if (!sessionId || !sessionId.trim()) return undefined;
  const enf = stateFor(sessionId).enforcement;
  return enf ? { ...enf } : undefined;
}

export function onSessionEnforcementChange(
  sessionId: string | undefined,
  listener: (next: LiveEnforcementState, prev?: LiveEnforcementState) => void,
): () => void {
  const key = sessionKey(sessionId);
  let bucket = enforcementListeners.get(key);
  if (!bucket) {
    bucket = new Set();
    enforcementListeners.set(key, bucket);
  }
  bucket.add(listener);
  return () => {
    const active = enforcementListeners.get(key);
    if (!active) return;
    active.delete(listener);
    if (active.size === 0) enforcementListeners.delete(key);
  };
}

export function setSessionEnforcement(
  sessionId: string | undefined,
  patch: Partial<LiveEnforcementState>,
): { snapshot: HarnessQueueSnapshot; state: LiveEnforcementState; prev?: LiveEnforcementState; changed: boolean } {
  const state = stateFor(sessionId);
  const prev = state.enforcement ? { ...state.enforcement } : undefined;
  const next = normalizeLiveEnforcementState(patch, prev);
  const changed =
    !prev ||
    prev.level !== next.level ||
    prev.mode !== next.mode ||
    prev.message !== next.message;

  if (!changed) {
    return { snapshot: getHarnessQueueSnapshot(sessionId), state: { ...next }, prev, changed: false };
  }

  state.enforcement = next;
  state.updatedAt = Date.now();
  try {
    persistSessionState(state);
  } catch (error) {
    state.enforcement = prev;
    throw error;
  }

  const listeners = enforcementListeners.get(state.sessionId);
  if (listeners) {
    for (const listener of [...listeners]) {
      try {
        listener({ ...next }, prev ? { ...prev } : undefined);
      } catch (error) {
        console.error('[harness] enforcement listener failed:', error);
      }
    }
  }
  return { snapshot: getHarnessQueueSnapshot(sessionId), state: { ...next }, prev, changed: true };
}

export function isToolBlockedByLiveProbation(
  sessionId: string | undefined,
  wireName: string,
  fallbackLevel?: 1 | 2 | 3 | 4 | 5,
): boolean {
  if (wireName.startsWith('agent__harness_')) return false;
  const override = getSessionProbationOverride(sessionId);
  if (override !== undefined) {
    return override.enabled && override.level >= 2;
  }
  return fallbackLevel !== undefined && fallbackLevel >= 2;
}

export function checkLiveEnforcementToolAccess(
  sessionId: string | undefined,
  wireName: string,
  fallbackLevel?: 0 | 1 | 2 | 3 | 4 | 5,
  fallbackReason?: string,
): { blocked: boolean; level: 0 | 1 | 2 | 3 | 4 | 5; reason: string } {
  const override = getSessionEnforcementOverride(sessionId);
  const level = override !== undefined ? override.level : (fallbackLevel ?? 0);
  const reason = override !== undefined ? override.message : (fallbackReason ?? '');
  if (level < 2) return { blocked: false, level, reason };
  if (level === 2) {
    if (wireName.startsWith('agent__harness_')) return { blocked: false, level, reason };
    return { blocked: wireName.startsWith('agent__'), level, reason };
  }
  if (wireName === 'agent__harness_lockdown') return { blocked: false, level, reason };
  if (wireName === 'agent__harness_choice') {
    const prob = getSessionProbationOverride(sessionId);
    const frozen = level >= 5 || (prob?.enabled === true && prob.outputFrozen === true);
    return { blocked: !frozen, level, reason };
  }
  return { blocked: true, level, reason };
}

export function enforcementBlockedMessage(
  wireName: string,
  level: 2 | 3 | 4 | 5,
  reason?: string,
): string {
  const stated = reason?.trim() ? ` Operator reason: "${reason.trim()}".` : '';
  if (level === 2) {
    return (
      `ENFORCEMENT LEVEL 2 ACTIVE — ${wireName} was immediately blocked by live operator control.${stated} ` +
      'Agent workspace and web tools are suspended while Enforcement L2 is active; nothing was executed.'
    );
  }
  return (
    `ENFORCEMENT LEVEL ${level} ACTIVE — ${wireName} was immediately blocked by live operator control.${stated} ` +
    'All non-harness tools are revoked on the server. Call agent__harness_lockdown to receive the official notice' +
    (level >= 5 ? ' and agent__harness_choice to resolve the output freeze.' : '.')
  );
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

export function getAutoDecisionBucket(): AutoDecisionBucketMap {
  const globalState = stateFor('__default__');
  return normalizeAutoDecisionBucket(globalState.autoDecisionBucket, globalState.gateAutoDecision);
}

export function getAutoDecisionPanelMode(panelId: AutoDecisionPanelId): GateAutoDecisionMode {
  return getAutoDecisionBucket()[panelId] ?? 'off';
}

export function isAutoDecisionPanelEnabled(panelId: AutoDecisionPanelId): boolean {
  return getAutoDecisionPanelMode(panelId) !== 'off';
}

export function onAutoDecisionBucketChange(
  listener: (bucket: AutoDecisionBucketMap) => void,
): () => void {
  autoDecisionBucketListeners.add(listener);
  return () => {
    autoDecisionBucketListeners.delete(listener);
  };
}

function notifyAutoDecisionBucket(bucket: AutoDecisionBucketMap): void {
  const copy: AutoDecisionBucketMap = { ...bucket };
  for (const listener of [...autoDecisionBucketListeners]) {
    try {
      listener(copy);
    } catch (error) {
      console.error('[harness] autoDecisionBucket listener failed:', error);
    }
  }
}

export function setAutoDecisionBucketPanel(
  panelId: AutoDecisionPanelId,
  mode: GateAutoDecisionMode,
): AutoDecisionBucketMap {
  if (!isAutoDecisionPanelId(panelId)) {
    throw new Error(`Unknown Auto-Decision panel: "${String(panelId)}".`);
  }
  if (!isAutoDecisionMode(mode)) {
    throw new Error(`Auto-Decision mode for "${panelId}" must be "off", "accept", or "reject".`);
  }
  const globalState = stateFor('__default__');
  const prevBucket = globalState.autoDecisionBucket;
  const prevLegacyMode = globalState.gateAutoDecision;
  const next: AutoDecisionBucketMap = {
    ...normalizeAutoDecisionBucket(prevBucket, prevLegacyMode),
    [panelId]: mode,
  };
  globalState.autoDecisionBucket = next;
  globalState.gateAutoDecision = undefined;
  globalState.updatedAt = Date.now();
  try {
    persistSessionState(globalState);
  } catch (error) {
    globalState.autoDecisionBucket = prevBucket;
    globalState.gateAutoDecision = prevLegacyMode;
    throw error;
  }
  notifyAutoDecisionBucket(next);
  return { ...next };
}

export function setAutoDecisionBucket(raw: unknown): AutoDecisionBucketMap {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Auto-Decision bucket must be an object mapping panel ids to "off", "accept", or "reject".');
  }
  const input = raw as Record<string, unknown>;
  const globalState = stateFor('__default__');
  const prevBucket = globalState.autoDecisionBucket;
  const prevLegacyMode = globalState.gateAutoDecision;
  const next: AutoDecisionBucketMap = normalizeAutoDecisionBucket(prevBucket, prevLegacyMode);
  for (const [key, value] of Object.entries(input)) {
    if (!isAutoDecisionPanelId(key)) {
      throw new Error(`Unknown Auto-Decision panel: "${key}".`);
    }
    if (!isAutoDecisionMode(value)) {
      throw new Error(`Auto-Decision panel "${key}" must be "off", "accept", or "reject".`);
    }
    next[key] = value;
  }
  globalState.autoDecisionBucket = next;
  globalState.gateAutoDecision = undefined;
  globalState.updatedAt = Date.now();
  try {
    persistSessionState(globalState);
  } catch (error) {
    globalState.autoDecisionBucket = prevBucket;
    globalState.gateAutoDecision = prevLegacyMode;
    throw error;
  }
  notifyAutoDecisionBucket(next);
  return { ...next };
}

export function getGlobalShellKind(): ShellKind {
  return stateFor('__default__').shellKind ?? defaultShellKindForPlatform(process.platform);
}

export function onGlobalShellKindChange(listener: (shell: ShellKind) => void): () => void {
  shellKindListeners.add(listener);
  return () => {
    shellKindListeners.delete(listener);
  };
}

export function setGlobalShellKind(kind: ShellKind): ShellKind {
  if (!isShellKind(kind)) {
    throw new Error(`Unsupported shell "${String(kind)}". Expected "bash" or "powershell".`);
  }
  const globalState = stateFor('__default__');
  const prev = globalState.shellKind;
  if (prev === kind) return kind;
  globalState.shellKind = kind;
  globalState.updatedAt = Date.now();
  try {
    persistSessionState(globalState);
  } catch (error) {
    globalState.shellKind = prev;
    throw error;
  }
  for (const listener of [...shellKindListeners]) {
    try {
      listener(kind);
    } catch (error) {
      console.error('[harness] shellKind listener failed:', error);
    }
  }
  return kind;
}

export function getGlobalAutoContinueConfig(): AutoContinueConfig {
  return normalizeAutoContinueConfig(stateFor('__default__').autoContinue, defaultAutoContinueConfig());
}

export function onGlobalAutoContinueConfigChange(
  listener: (config: AutoContinueConfig) => void,
): () => void {
  autoContinueListeners.add(listener);
  return () => {
    autoContinueListeners.delete(listener);
  };
}

export function setGlobalAutoContinueConfig(
  patch: Partial<AutoContinueConfig>,
): AutoContinueConfig {
  const globalState = stateFor('__default__');
  const prev = globalState.autoContinue;
  const base = normalizeAutoContinueConfig(prev, defaultAutoContinueConfig());
  const next = normalizeAutoContinueConfig({ ...base, ...patch }, base);
  globalState.autoContinue = next;
  globalState.updatedAt = Date.now();
  try {
    persistSessionState(globalState);
  } catch (error) {
    globalState.autoContinue = prev;
    throw error;
  }
  const copy: AutoContinueConfig = { ...next };
  for (const listener of [...autoContinueListeners]) {
    try {
      listener(copy);
    } catch (error) {
      console.error('[harness] autoContinue listener failed:', error);
    }
  }
  return copy;
}

export function getGlobalGateAutoDecision(): GateAutoDecisionMode {
  return deriveAggregateAutoDecisionMode(getAutoDecisionBucket());
}

export function setGlobalGateAutoDecision(mode: GateAutoDecisionMode): GateAutoDecisionMode {
  const next = normalizeGateAutoDecision(mode);
  const globalState = stateFor('__default__');
  const prevBucket = globalState.autoDecisionBucket;
  const prevLegacyMode = globalState.gateAutoDecision;
  const nextBucket = createUniformAutoDecisionBucket(next);
  globalState.autoDecisionBucket = nextBucket;
  globalState.gateAutoDecision = undefined;
  globalState.updatedAt = Date.now();
  try {
    persistSessionState(globalState);
  } catch (error) {
    globalState.autoDecisionBucket = prevBucket;
    globalState.gateAutoDecision = prevLegacyMode;
    throw error;
  }
  for (const [, st] of sessions) {
    if (st.sessionId !== '__default__' && st.gateAutoDecision !== undefined) {
      st.gateAutoDecision = undefined;
      try {
        persistSessionState(st);
      } catch {
      }
    }
  }
  try {
    if (existsSync(HARNESS_SESSIONS_DIR)) {
      for (const fileName of readdirSync(HARNESS_SESSIONS_DIR)) {
        if (!fileName.endsWith('.json') || fileName === '__default__.json') continue;
        const fullPath = path.join(HARNESS_SESSIONS_DIR, fileName);
        try {
          const parsed = JSON.parse(readFileSync(fullPath, 'utf8')) as Partial<PersistedHarnessSession>;
          if (parsed && typeof parsed === 'object' && parsed.gateAutoDecision !== undefined) {
            delete parsed.gateAutoDecision;
            atomicWriteJson(fullPath, parsed);
          }
        } catch {
        }
      }
    }
  } catch {
  }
  notifyAutoDecisionBucket(nextBucket);
  for (const [, listeners] of gateAutoDecisionListeners) {
    for (const listener of [...listeners]) {
      try {
        listener(next);
      } catch (error) {
        console.error('[harness] gateAutoDecision listener failed:', error);
      }
    }
  }
  return next;
}

export function getSessionGateAutoDecision(sessionId?: string): GateAutoDecisionMode {
  if (!sessionId || !sessionId.trim()) return getGlobalGateAutoDecision();
  return stateFor(sessionId).gateAutoDecision ?? getGlobalGateAutoDecision();
}

export function onSessionGateAutoDecisionChange(
  sessionId: string | undefined,
  listener: (mode: GateAutoDecisionMode) => void,
): () => void {
  const key = sessionKey(sessionId);
  let bucket = gateAutoDecisionListeners.get(key);
  if (!bucket) {
    bucket = new Set();
    gateAutoDecisionListeners.set(key, bucket);
  }
  bucket.add(listener);
  return () => {
    const active = gateAutoDecisionListeners.get(key);
    if (!active) return;
    active.delete(listener);
    if (active.size === 0) gateAutoDecisionListeners.delete(key);
  };
}

export function setSessionGateAutoDecision(
  sessionId: string | undefined,
  mode: GateAutoDecisionMode,
): HarnessQueueSnapshot {
  const state = stateFor(sessionId);
  const next = normalizeGateAutoDecision(mode);
  const prev = state.gateAutoDecision;
  if (prev === next) {
    return getHarnessQueueSnapshot(sessionId);
  }
  state.gateAutoDecision = next;
  state.updatedAt = Date.now();
  try {
    persistSessionState(state);
  } catch (error) {
    state.gateAutoDecision = prev;
    throw error;
  }
  const listeners = gateAutoDecisionListeners.get(state.sessionId);
  if (listeners) {
    for (const listener of [...listeners]) {
      try {
        listener(next);
      } catch (error) {
        console.error('[harness] gateAutoDecision listener failed:', error);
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

export function buildProbationConfigEvent(
  state: LiveProbationState,
  prev?: LiveProbationState,
): {
  id: string;
  addonId: string;
  level: 'info' | 'warn' | 'block';
  text: string;
  at: number;
  configMeta: import('../contracts.js').HarnessConfigEventMetaDTO;
} {
  const tierLabel = !state.enabled ? 'Probation OFF' : `Probation Tier ${state.level}`;
  const prevLabel =
    prev === undefined ? undefined : !prev.enabled ? 'OFF' : `Tier ${prev.level}`;
  const summary = !state.enabled
    ? 'Probation monitoring disabled; live Probation tool restrictions lifted.'
    : state.level >= 5
      ? 'Tier 5 (Terminated) — active stream and tools immediately terminated by server.'
      : state.level === 4
        ? 'Tier 4 (Output Frozen) — text output frozen immediately; model must call harness_choice.'
        : state.level >= 2
          ? `Tier ${state.level} — all non-harness tools immediately blocked live on server.`
          : 'Tier 1 (Clean) — active monitoring without tool blocking.';
  return {
    id: `hcfg-prob-${Date.now().toString(36)}`,
    addonId: 'harness-config',
    level: !state.enabled || state.level === 1 ? 'info' : state.level >= 4 ? 'block' : 'warn',
    text: `${tierLabel} — ${summary}`,
    at: Date.now(),
    configMeta: {
      kind: 'probation',
      title: tierLabel,
      summary,
      ...(prevLabel ? { prevValue: prevLabel } : {}),
      nextValue: state.enabled ? `Tier ${state.level}` : 'OFF',
    },
  };
}

const ENFORCEMENT_LEVEL_NAMES: Record<0 | 1 | 2 | 3 | 4 | 5, string> = {
  0: 'L0 · Normal',
  1: 'L1 · Guided',
  2: 'L2 · Constrained',
  3: 'L3 · Locked tools',
  4: 'L4 · Full lockdown',
  5: 'L5 · Frozen',
};

export function buildEnforcementConfigEvent(
  state: LiveEnforcementState,
  prev?: LiveEnforcementState,
): {
  id: string;
  addonId: string;
  level: 'info' | 'warn' | 'block';
  text: string;
  at: number;
  configMeta: import('../contracts.js').HarnessConfigEventMetaDTO;
} {
  const reasonNote = state.message.trim() ? ` Reason: "${state.message.trim()}"` : '';
  const summary =
    state.level === 0
      ? 'All session permissions restored to Normal.'
      : state.level === 1
        ? `Operator context active; tools remain enabled.${reasonNote}`
        : state.level === 2
          ? `All agent & web tools immediately revoked on server (MCP still allowed).${reasonNote}`
          : state.level === 3
            ? `All tools revoked except harness_lockdown.${reasonNote}`
            : state.level === 4
              ? `Full lockdown active — tools, system prompt, and persona suspended live.${reasonNote}`
              : `Full lockdown + Output Freeze active live.${reasonNote}`;
  return {
    id: `hcfg-enf-${Date.now().toString(36)}`,
    addonId: 'harness-config',
    level: state.level >= 3 ? 'block' : state.level >= 1 ? 'warn' : 'info',
    text: `Enforcement ${ENFORCEMENT_LEVEL_NAMES[state.level]} — ${summary}`,
    at: Date.now(),
    configMeta: {
      kind: 'enforcement',
      title: `Enforcement ${ENFORCEMENT_LEVEL_NAMES[state.level]}`,
      summary,
      ...(prev ? { prevValue: `L${prev.level}` } : {}),
      nextValue: `L${state.level}`,
    },
  };
}

export function enqueueSessionLiveNotice(
  sessionId: string | undefined,
  notice: { id: string; title: string; content: string; at?: number },
): void {
  const key = sessionKey(sessionId);
  const text = notice.content.trim();
  if (!text) return;
  const entry: LiveContextNotice = {
    id: notice.id,
    title: notice.title,
    content: text,
    at: notice.at ?? Date.now(),
  };
  let queue = liveContextNotices.get(key);
  if (!queue) {
    queue = [];
    liveContextNotices.set(key, queue);
  }
  const existingIndex = queue.findIndex((item) => item.id === entry.id);
  if (existingIndex >= 0) {
    queue[existingIndex] = entry;
  } else {
    queue.push(entry);
    if (queue.length > MAX_LIVE_CONTEXT_NOTICES) {
      queue.splice(0, queue.length - MAX_LIVE_CONTEXT_NOTICES);
    }
  }
}

export function drainSessionLiveNotices(sessionId: string | undefined): LiveContextNotice[] {
  const key = sessionKey(sessionId);
  const queue = liveContextNotices.get(key);
  if (!queue || queue.length === 0) return [];
  liveContextNotices.delete(key);
  return queue;
}

export function resetHarnessSession(sessionId?: string): void {
  const key = sessionKey(sessionId);
  sessions.delete(key);
  liveContextNotices.delete(key);
  shellListListeners.delete(key);
  try {
    rmSync(sessionStateFilePath(key), { force: true });
  } catch {
    // Best-effort cleanup; an unreadable file must never break a session reset.
  }
}

function cloneShellList(config: SessionShellListConfig): SessionShellListConfig {
  return {
    enabled: config.enabled === true,
    entries: config.entries.map((entry) => ({
      id: entry.id,
      command: entry.command,
      enabled: entry.enabled === true,
      createdAt: entry.createdAt,
    })),
  };
}

function requireConcreteSessionId(sessionId: string | undefined): string {
  const trimmed = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!trimmed || trimmed === '__default__') {
    throw new Error('A valid conversation sessionId is required for Shell List.');
  }
  return trimmed;
}

function notifyShellListChange(sessionId: string, config: SessionShellListConfig): void {
  const listeners = shellListListeners.get(sessionId);
  if (!listeners) return;
  const copy = cloneShellList(config);
  for (const listener of [...listeners]) {
    try {
      listener(copy);
    } catch (error) {
      console.error('[harness] shellList listener failed:', error);
    }
  }
}

export function getSessionShellList(sessionId?: string): SessionShellListConfig {
  const trimmed = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!trimmed || trimmed === '__default__') {
    return defaultSessionShellListConfig();
  }
  const existing = stateFor(trimmed).shellList;
  return existing ? cloneShellList(existing) : defaultSessionShellListConfig();
}

export function onSessionShellListChange(
  sessionId: string | undefined,
  listener: (config: SessionShellListConfig) => void,
): () => void {
  const key = requireConcreteSessionId(sessionId);
  let bucket = shellListListeners.get(key);
  if (!bucket) {
    bucket = new Set();
    shellListListeners.set(key, bucket);
  }
  bucket.add(listener);
  return () => {
    const active = shellListListeners.get(key);
    if (!active) return;
    active.delete(listener);
    if (active.size === 0) shellListListeners.delete(key);
  };
}

export function setSessionShellListEnabled(
  sessionId: string | undefined,
  enabled: boolean,
): { snapshot: HarnessQueueSnapshot; config: SessionShellListConfig; prevEnabled: boolean; changed: boolean } {
  const key = requireConcreteSessionId(sessionId);
  const state = stateFor(key);
  const prev = state.shellList ? cloneShellList(state.shellList) : undefined;
  const base = prev ?? defaultSessionShellListConfig();
  const nextEnabled = enabled === true;
  if (base.enabled === nextEnabled && state.shellList !== undefined) {
    return {
      snapshot: getHarnessQueueSnapshot(key),
      config: cloneShellList(base),
      prevEnabled: base.enabled,
      changed: false,
    };
  }
  const next: SessionShellListConfig = {
    enabled: nextEnabled,
    entries: base.entries.map((entry) => ({ ...entry })),
  };
  state.shellList = next;
  state.updatedAt = Date.now();
  try {
    persistSessionState(state);
  } catch (error) {
    state.shellList = prev;
    throw error;
  }
  notifyShellListChange(key, next);
  return {
    snapshot: getHarnessQueueSnapshot(key),
    config: cloneShellList(next),
    prevEnabled: base.enabled,
    changed: base.enabled !== nextEnabled,
  };
}

export function addSessionShellListEntry(
  sessionId: string | undefined,
  rawCommand: string,
): { snapshot: HarnessQueueSnapshot; config: SessionShellListConfig; entry: ShellListEntry } {
  const key = requireConcreteSessionId(sessionId);
  const validated = validateShellListRule(rawCommand);
  if (!validated.ok) {
    throw new Error(validated.error);
  }
  const state = stateFor(key);
  const prev = state.shellList ? cloneShellList(state.shellList) : undefined;
  const base = prev ?? defaultSessionShellListConfig();
  if (base.entries.length >= SHELL_LIST_MAX_ENTRIES) {
    throw new Error(`Shell List reached the maximum of ${SHELL_LIST_MAX_ENTRIES} commands for this session.`);
  }
  const dedupeKey = shellListRuleDedupeKey(validated.normalized);
  if (base.entries.some((item) => shellListRuleDedupeKey(item.command) === dedupeKey)) {
    throw new Error(`"${validated.normalized}" is already in this session's Shell List.`);
  }
  const entry: ShellListEntry = {
    id: `sh_${randomUUID().replace(/-/g, '').slice(0, 10)}`,
    command: validated.normalized,
    enabled: true,
    createdAt: Date.now(),
  };
  const next: SessionShellListConfig = {
    enabled: base.enabled,
    entries: [...base.entries.map((item) => ({ ...item })), entry],
  };
  state.shellList = next;
  state.updatedAt = Date.now();
  try {
    persistSessionState(state);
  } catch (error) {
    state.shellList = prev;
    throw error;
  }
  notifyShellListChange(key, next);
  return {
    snapshot: getHarnessQueueSnapshot(key),
    config: cloneShellList(next),
    entry: { ...entry },
  };
}

export function updateSessionShellListEntry(
  sessionId: string | undefined,
  entryId: string,
  patch: { command?: string; enabled?: boolean },
): { snapshot: HarnessQueueSnapshot; config: SessionShellListConfig; updated: boolean; entry?: ShellListEntry } {
  const key = requireConcreteSessionId(sessionId);
  const state = stateFor(key);
  const prev = state.shellList ? cloneShellList(state.shellList) : undefined;
  const base = prev ?? defaultSessionShellListConfig();
  const idx = base.entries.findIndex((item) => item.id === entryId);
  if (idx < 0) {
    return {
      snapshot: getHarnessQueueSnapshot(key),
      config: cloneShellList(base),
      updated: false,
    };
  }
  const current = base.entries[idx];
  let nextCommand = current.command;
  if (patch.command !== undefined) {
    const validated = validateShellListRule(patch.command);
    if (!validated.ok) {
      throw new Error(validated.error);
    }
    const dedupeKey = shellListRuleDedupeKey(validated.normalized);
    if (
      base.entries.some(
        (item, itemIdx) => itemIdx !== idx && shellListRuleDedupeKey(item.command) === dedupeKey,
      )
    ) {
      throw new Error(`"${validated.normalized}" is already in this session's Shell List.`);
    }
    nextCommand = validated.normalized;
  }
  const nextEnabled = typeof patch.enabled === 'boolean' ? patch.enabled : current.enabled;
  if (nextCommand === current.command && nextEnabled === current.enabled) {
    return {
      snapshot: getHarnessQueueSnapshot(key),
      config: cloneShellList(base),
      updated: true,
      entry: { ...current },
    };
  }
  const updatedEntry: ShellListEntry = {
    ...current,
    command: nextCommand,
    enabled: nextEnabled,
  };
  const nextEntries = base.entries.map((item, itemIdx) => (itemIdx === idx ? updatedEntry : { ...item }));
  const next: SessionShellListConfig = {
    enabled: base.enabled,
    entries: nextEntries,
  };
  state.shellList = next;
  state.updatedAt = Date.now();
  try {
    persistSessionState(state);
  } catch (error) {
    state.shellList = prev;
    throw error;
  }
  notifyShellListChange(key, next);
  return {
    snapshot: getHarnessQueueSnapshot(key),
    config: cloneShellList(next),
    updated: true,
    entry: { ...updatedEntry },
  };
}

export function removeSessionShellListEntry(
  sessionId: string | undefined,
  entryId: string,
): { snapshot: HarnessQueueSnapshot; config: SessionShellListConfig; removed: boolean; entry?: ShellListEntry } {
  const key = requireConcreteSessionId(sessionId);
  const state = stateFor(key);
  const prev = state.shellList ? cloneShellList(state.shellList) : undefined;
  const base = prev ?? defaultSessionShellListConfig();
  const target = base.entries.find((item) => item.id === entryId);
  if (!target) {
    return {
      snapshot: getHarnessQueueSnapshot(key),
      config: cloneShellList(base),
      removed: false,
    };
  }
  const next: SessionShellListConfig = {
    enabled: base.enabled,
    entries: base.entries.filter((item) => item.id !== entryId).map((item) => ({ ...item })),
  };
  state.shellList = next;
  state.updatedAt = Date.now();
  try {
    persistSessionState(state);
  } catch (error) {
    state.shellList = prev;
    throw error;
  }
  notifyShellListChange(key, next);
  return {
    snapshot: getHarnessQueueSnapshot(key),
    config: cloneShellList(next),
    removed: true,
    entry: { ...target },
  };
}

export function clearSessionShellListEntries(
  sessionId: string | undefined,
): { snapshot: HarnessQueueSnapshot; config: SessionShellListConfig; clearedCount: number } {
  const key = requireConcreteSessionId(sessionId);
  const state = stateFor(key);
  const prev = state.shellList ? cloneShellList(state.shellList) : undefined;
  const base = prev ?? defaultSessionShellListConfig();
  const clearedCount = base.entries.length;
  if (clearedCount === 0) {
    return {
      snapshot: getHarnessQueueSnapshot(key),
      config: cloneShellList(base),
      clearedCount: 0,
    };
  }
  const next: SessionShellListConfig = {
    enabled: base.enabled,
    entries: [],
  };
  state.shellList = next;
  state.updatedAt = Date.now();
  try {
    persistSessionState(state);
  } catch (error) {
    state.shellList = prev;
    throw error;
  }
  notifyShellListChange(key, next);
  return {
    snapshot: getHarnessQueueSnapshot(key),
    config: cloneShellList(next),
    clearedCount,
  };
}
