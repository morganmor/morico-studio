

import type { StreamEvent, WorkspacePeerSessionDTO } from '../contracts.js';

export type PeerActivityPhase = WorkspacePeerSessionDTO['phase'];

export interface SessionInfo {
  sessionId: string;
  conversationId?: string;
  title?: string;
  workspaceId?: string;
  workspacePath?: string;
  workspaceLabel?: string;
  providerId?: string;
  model?: string;
  phase: PeerActivityPhase;
  activeTool?: string;
  activeTarget?: string;
  activeTodo?: string;
  stepCount: number;
  diffAdded: number;
  diffRemoved: number;
  recentActions: string[];
  startedAt: number;
  lastActive: number;
}

export type SessionChange =
  | { kind: 'open'; session: SessionInfo }
  | { kind: 'close'; sessionId: string; snapshot?: WorkspacePeerSessionDTO }
  | { kind: 'heartbeat'; sessionId: string; at: number }
  | { kind: 'activity'; session: SessionInfo; immediate: boolean };

type Listener = (change: SessionChange) => void;

const RECENT_CLOSED_GRACE_MS = 4500;

const sessions = new Map<string, SessionInfo>();
const recentlyClosed = new Map<string, { dto: WorkspacePeerSessionDTO; closedAt: number }>();
const listeners = new Set<Listener>();

function pruneRecentlyClosed(now = Date.now(), graceMs = RECENT_CLOSED_GRACE_MS): void {
  for (const [key, entry] of recentlyClosed) {
    if (now - entry.closedAt > graceMs) {
      recentlyClosed.delete(key);
    }
  }
}

export function normalizeWorkspacePeerKey(
  workspaceId?: string,
  workspacePath?: string,
): string | null {
  if (typeof workspacePath === 'string' && workspacePath.trim()) {
    const norm = workspacePath.trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    if (norm) return `path:${norm}`;
  }
  if (typeof workspaceId === 'string' && workspaceId.trim()) {
    return `id:${workspaceId.trim()}`;
  }
  return null;
}

export function toWorkspacePeerDTO(session: SessionInfo, running = true): WorkspacePeerSessionDTO {
  return {
    sessionId: session.sessionId,
    conversationId: session.conversationId ?? session.sessionId,
    title: session.title?.trim() || 'Untitled chat',
    ...(session.workspaceId ? { workspaceId: session.workspaceId } : {}),
    ...(session.workspacePath ? { workspacePath: session.workspacePath } : {}),
    ...(session.workspaceLabel ? { workspaceLabel: session.workspaceLabel } : {}),
    ...(session.providerId ? { providerId: session.providerId } : {}),
    ...(session.model ? { model: session.model } : {}),
    phase: running ? session.phase : 'idle',
    ...(running && session.activeTool ? { activeTool: session.activeTool } : {}),
    ...(running && session.activeTarget ? { activeTarget: session.activeTarget } : {}),
    ...(session.activeTodo ? { activeTodo: session.activeTodo } : {}),
    stepCount: session.stepCount,
    diffAdded: session.diffAdded,
    diffRemoved: session.diffRemoved,
    recentActions: [...session.recentActions],
    startedAt: session.startedAt,
    lastActive: session.lastActive,
    running,
  };
}

function shortenTargetValue(raw: string, workspacePath?: string): string {
  let clean = raw.trim();
  if (!clean) return '';
  if (workspacePath) {
    const wsNorm = workspacePath.replace(/\\/g, '/').replace(/\/+$/, '');
    const cleanNorm = clean.replace(/\\/g, '/');
    if (wsNorm && cleanNorm.toLowerCase().startsWith(`${wsNorm.toLowerCase()}/`)) {
      clean = cleanNorm.slice(wsNorm.length + 1);
    }
  }
  clean = clean.replace(/\s+/g, ' ');
  return clean.length > 72 ? `${clean.slice(0, 69)}...` : clean;
}

function extractToolTargetHint(rawArgs: string, workspacePath?: string): string | undefined {
  const trimmed = rawArgs.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (parsed && typeof parsed === 'object') {
      const candidateKeys = [
        'path',
        'file',
        'to',
        'from',
        'command',
        'query',
        'pattern',
        'url',
        'name',
        'target',
        'summary',
      ];
      for (const key of candidateKeys) {
        const val = parsed[key];
        if (typeof val === 'string' && val.trim()) {
          return shortenTargetValue(val, workspacePath);
        }
      }
      if (Array.isArray(parsed.paths) && typeof parsed.paths[0] === 'string') {
        const first = shortenTargetValue(parsed.paths[0], workspacePath);
        return parsed.paths.length > 1 ? `${first} (+${parsed.paths.length - 1})` : first;
      }
    }
  } catch {
    const match = /"(?:path|command|query|pattern|url|name)"\s*:\s*"([^"\\]{1,120})/.exec(trimmed);
    if (match?.[1]) return shortenTargetValue(match[1], workspacePath);
  }
  return undefined;
}

function pushRecentAction(session: SessionInfo, label: string): void {
  const clean = label.trim();
  if (!clean) return;
  const deduped = session.recentActions.filter((item) => item !== clean);
  deduped.push(clean);
  session.recentActions = deduped.slice(-4);
}

function notify(change: SessionChange): void {
  for (const listener of [...listeners]) {
    try {
      listener(change);
    } catch (error) {
      console.error('[sessionRegistry] listener error:', error);
    }
  }
}

export function markSessionOpen(info: {
  sessionId: string;
  conversationId?: string;
  title?: string;
  workspaceId?: string;
  workspacePath?: string;
  workspaceLabel?: string;
  providerId?: string;
  model?: string;
}): SessionInfo {
  const now = Date.now();
  recentlyClosed.delete(info.sessionId);
  if (info.conversationId) recentlyClosed.delete(info.conversationId);
  const session: SessionInfo = {
    sessionId: info.sessionId,
    conversationId: info.conversationId ?? info.sessionId,
    title: info.title,
    workspaceId: info.workspaceId,
    workspacePath: info.workspacePath,
    workspaceLabel: info.workspaceLabel,
    providerId: info.providerId,
    model: info.model,
    phase: 'thinking',
    stepCount: 0,
    diffAdded: 0,
    diffRemoved: 0,
    recentActions: [],
    startedAt: now,
    lastActive: now,
  };
  sessions.set(info.sessionId, session);
  notify({ kind: 'open', session });
  return session;
}

export function markSessionClose(sessionId: string): WorkspacePeerSessionDTO | null {
  const existing = sessions.get(sessionId);
  if (!existing) return null;
  sessions.delete(sessionId);
  existing.lastActive = Date.now();
  const dto = toWorkspacePeerDTO(existing, false);
  if (normalizeWorkspacePeerKey(existing.workspaceId, existing.workspacePath)) {
    pruneRecentlyClosed();
    recentlyClosed.set(existing.conversationId ?? existing.sessionId, {
      dto,
      closedAt: Date.now(),
    });
  }
  notify({ kind: 'close', sessionId, snapshot: dto });
  return dto;
}

export function updateSessionActivityFromEvent(
  sessionId: string,
  event: StreamEvent,
): { changed: boolean; immediate: boolean; peer?: WorkspacePeerSessionDTO } {
  const session = sessions.get(sessionId);
  if (!session) return { changed: false, immediate: false };

  let changed = false;
  let immediate = false;
  const now = Date.now();

  switch (event.type) {
    case 'meta': {
      if (event.model && event.model !== session.model) {
        session.model = event.model;
        changed = true;
      }
      if (event.providerId && event.providerId !== session.providerId) {
        session.providerId = event.providerId;
        changed = true;
      }
      break;
    }
    case 'reasoning_start':
    case 'reasoning': {
      if (session.phase !== 'thinking' && session.phase !== 'tool') {
        session.phase = 'thinking';
        changed = true;
        immediate = event.type === 'reasoning_start';
      }
      break;
    }
    case 'tool_building': {
      const first = event.tools[0];
      const nextTool = first?.name ? first.name.replace(/^agent__/, '') : undefined;
      const nextTarget = first?.target
        ? shortenTargetValue(first.target, session.workspacePath)
        : undefined;
      if (
        session.phase !== 'tool' ||
        (nextTool && nextTool !== session.activeTool) ||
        (nextTarget && nextTarget !== session.activeTarget)
      ) {
        session.phase = 'tool';
        if (nextTool) session.activeTool = nextTool;
        if (nextTarget) session.activeTarget = nextTarget;
        changed = true;
      }
      break;
    }
    case 'tool_call': {
      if (event.toolName === 'mute_eos_blocked') break;
      const shortTool = event.toolName.replace(/^agent__/, '');
      const target = extractToolTargetHint(event.args, session.workspacePath);
      session.phase = 'tool';
      session.activeTool = shortTool;
      session.activeTarget = target;
      session.stepCount += 1;
      pushRecentAction(session, target ? `${shortTool} · ${target}` : shortTool);
      changed = true;
      immediate = true;
      break;
    }
    case 'tool_progress': {
      const shortTool = event.toolName.replace(/^agent__/, '');
      session.phase = 'tool';
      session.activeTool = shortTool;
      if (event.message.trim()) {
        session.activeTarget = shortenTargetValue(event.message, session.workspacePath);
      }
      changed = true;
      break;
    }
    case 'tool_result': {
      if (event.toolName === 'mute_eos_blocked') break;
      if (event.diffstat) {
        session.diffAdded += event.diffstat.added ?? 0;
        session.diffRemoved += event.diffstat.removed ?? 0;
      }
      session.activeTool = undefined;
      session.activeTarget = undefined;
      session.phase = 'thinking';
      changed = true;
      immediate = true;
      break;
    }
    case 'permission_request':
    case 'ask_user_request':
    case 'review_user_request':
    case 'operator_gate_request': {
      session.phase = 'waiting_user';
      changed = true;
      immediate = true;
      break;
    }
    case 'permission_result':
    case 'ask_user_result':
    case 'review_user_result':
    case 'operator_gate_result': {
      session.phase = 'thinking';
      changed = true;
      immediate = true;
      break;
    }
    case 'todos_state': {
      const openTodo = event.todos.find((todo) => !todo.done && !todo.sweptAt);
      const label = openTodo ? (openTodo.activeForm?.trim() || openTodo.text.trim()) : undefined;
      const nextTodo = label ? shortenTargetValue(label) : undefined;
      if (nextTodo !== session.activeTodo) {
        session.activeTodo = nextTodo;
        changed = true;
        immediate = true;
      }
      break;
    }
    case 'context_compaction_request': {
      session.phase = 'compacting';
      changed = true;
      immediate = true;
      break;
    }
    case 'text': {
      if (session.phase !== 'responding') {
        session.phase = 'responding';
        session.activeTool = undefined;
        session.activeTarget = undefined;
        changed = true;
        immediate = true;
      }
      break;
    }
    default:
      break;
  }

  if (!changed) return { changed: false, immediate: false };
  session.lastActive = now;
  notify({ kind: 'activity', session, immediate });
  return { changed: true, immediate, peer: toWorkspacePeerDTO(session, true) };
}

export function listWorkspacePeerSessions(filter?: {
  workspaceId?: string;
  workspacePath?: string;
  excludeConversationId?: string;
  graceMs?: number;
}): WorkspacePeerSessionDTO[] {
  const now = Date.now();
  const graceMs = filter?.graceMs ?? RECENT_CLOSED_GRACE_MS;
  pruneRecentlyClosed(now, graceMs);

  const filterKey = filter
    ? normalizeWorkspacePeerKey(filter.workspaceId, filter.workspacePath)
    : null;
  const hasWorkspaceFilter = Boolean(filter?.workspaceId || filter?.workspacePath);
  if (hasWorkspaceFilter && !filterKey) return [];

  const result = new Map<string, WorkspacePeerSessionDTO>();

  for (const session of sessions.values()) {
    const wsKey = normalizeWorkspacePeerKey(session.workspaceId, session.workspacePath);
    if (!wsKey) continue;
    if (filterKey && wsKey !== filterKey) continue;
    const convId = session.conversationId ?? session.sessionId;
    if (filter?.excludeConversationId && convId === filter.excludeConversationId) continue;
    result.set(convId, toWorkspacePeerDTO(session, true));
  }

  for (const [convId, closed] of recentlyClosed) {
    if (result.has(convId)) continue;
    if (now - closed.closedAt > graceMs) continue;
    const wsKey = normalizeWorkspacePeerKey(closed.dto.workspaceId, closed.dto.workspacePath);
    if (!wsKey) continue;
    if (filterKey && wsKey !== filterKey) continue;
    if (filter?.excludeConversationId && convId === filter.excludeConversationId) continue;
    result.set(convId, closed.dto);
  }

  return [...result.values()].sort((a, b) => {
    if (a.running !== b.running) return a.running ? -1 : 1;
    return b.lastActive - a.lastActive;
  });
}

export function markSessionHeartbeat(sessionId: string): void {
  const session = sessions.get(sessionId);
  if (!session) return;
  session.lastActive = Date.now();
  notify({ kind: 'heartbeat', sessionId, at: session.lastActive });
}

export function listSessions(): SessionInfo[] {
  return [...sessions.values()];
}

export function getSession(sessionId: string): SessionInfo | null {
  return sessions.get(sessionId) ?? null;
}

export function isSessionRunning(sessionId: string): boolean {
  return sessions.has(sessionId);
}

export function onSessionChange(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
