import { devConfig } from '../../dev';
import type {
  AgentPermissionRequest,
  AskAnswer,
  AskUserRequest,
  BrowserEngineMode,
  BrowserEngineStatus,
  OperatorGateRequest,
  ReviewUserRequest,
  AgentWorkspaceInfo,
  ChatMessage,
  ChatSettings,
  Conversation,
  ConversationSummary,
  Goal,
  ImageSession,
  ImageSessionItem,
  ImageSettings,
  LiveContextTelemetry,
  ProviderKind,
  ProviderModelConfig,
  ProviderModelEntry,
  ProviderModelHint,
  ProviderPublic,
  Reminder,
  StreamEvent,
  Todo,
  TodoContract,
  TodoForceLock,
  ToolsBucketEntry,
  TreeDelta,
  TreeIgnoreRules,
  TreeViewInfo,
  TurnInjection,
  TurnPatch,
} from '../types';


export function coerceDelta(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const part of value) {
      const nested = coerceDelta(part);
      if (nested) parts.push(nested);
    }
    return parts.length > 0 ? parts.join('') : null;
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const fromText = coerceDelta(record.text);
    if (fromText) return fromText;
    const fromContent = coerceDelta(record.content);
    if (fromContent) return fromContent;
  }
  return null;
}



export type { AgentWorkspaceInfo };


export type { AgentPermissionRequest };


export type { OperatorGateRequest, ReviewUserRequest };

// Goals / plans / todos (Context Injection)


export type { Goal };

export type HarnessPolicyMode = 'strict' | 'openfree';

export interface HarnessQueueSnapshot {
  sessionId: string;
  policyMode: HarnessPolicyMode;
  readOnlyMode: boolean;
  muteOutput?: boolean;
  gateAutoDecision?: import('../types').GateAutoDecisionMode;
  autoDecisionBucket?: import('../types').AutoDecisionBucketMap;
  disabledTools?: string[];
  shellList?: import('../types').SessionShellListConfig;
  probation?: import('../types').LiveProbationState;
  enforcement?: import('../types').LiveEnforcementState;
  streamStrikes: number;
  pendingReprimands: number;
}

export async function fetchHarnessStatusApi(sessionId: string): Promise<HarnessQueueSnapshot> {
  const response = await fetch(`/api/agent/harness?session=${encodeURIComponent(sessionId)}`, {
    cache: 'no-store',
  });
  if (!response.ok) await parseError(response);
  return (await response.json()) as HarnessQueueSnapshot;
}

export async function setHarnessPolicyModeApi(
  sessionId: string,
  mode: HarnessPolicyMode,
): Promise<{ ok: boolean; snapshot: HarnessQueueSnapshot }> {
  const response = await fetch('/api/agent/harness/policy', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId, mode }),
  });
  if (!response.ok) await parseError(response);
  return (await response.json()) as { ok: boolean; snapshot: HarnessQueueSnapshot };
}

export async function setHarnessReadOnlyApi(
  sessionId: string,
  readOnly: boolean,
): Promise<{ ok: boolean; snapshot: HarnessQueueSnapshot }> {
  const response = await fetch('/api/agent/harness/read-only', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId, readOnly }),
  });
  if (!response.ok) await parseError(response);
  return (await response.json()) as { ok: boolean; snapshot: HarnessQueueSnapshot };
}

export async function setHarnessMuteOutputApi(
  sessionId: string,
  muteOutput: boolean,
): Promise<{ ok: boolean; snapshot: HarnessQueueSnapshot }> {
  const response = await fetch('/api/agent/harness/mute-output', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId, muteOutput }),
  });
  if (!response.ok) await parseError(response);
  return (await response.json()) as { ok: boolean; snapshot: HarnessQueueSnapshot };
}

export async function setHarnessProbationApi(
  sessionId: string,
  patch: Partial<import('../types').LiveProbationState>,
): Promise<{ ok: boolean; probation: import('../types').LiveProbationState; snapshot: HarnessQueueSnapshot }> {
  const response = await fetch('/api/agent/harness/probation', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId, ...patch }),
  });
  if (!response.ok) await parseError(response);
  return (await response.json()) as {
    ok: boolean;
    probation: import('../types').LiveProbationState;
    snapshot: HarnessQueueSnapshot;
  };
}

export async function setHarnessEnforcementApi(
  sessionId: string,
  input: {
    level: 0 | 1 | 2 | 3 | 4 | 5;
    mode?: 'manual' | 'auto';
    message?: string;
  },
): Promise<{ ok: boolean; enforcement: import('../types').LiveEnforcementState; snapshot: HarnessQueueSnapshot }> {
  const response = await fetch('/api/agent/harness/enforcement', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId, ...input }),
  });
  if (!response.ok) await parseError(response);
  return (await response.json()) as {
    ok: boolean;
    enforcement: import('../types').LiveEnforcementState;
    snapshot: HarnessQueueSnapshot;
  };
}

export async function fetchHarnessShellConfigApi(): Promise<import('../types').ShellConfigView> {
  const response = await fetch('/api/agent/harness/shell', { cache: 'no-store' });
  if (!response.ok) await parseError(response);
  return (await response.json()) as import('../types').ShellConfigView;
}

export async function setHarnessShellConfigApi(
  shell: import('../types').ShellKind,
): Promise<import('../types').ShellConfigView & { ok: boolean }> {
  const response = await fetch('/api/agent/harness/shell', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ shell }),
  });
  if (!response.ok) await parseError(response);
  return (await response.json()) as import('../types').ShellConfigView & { ok: boolean };
}

export async function fetchHarnessAutoContinueConfigApi(): Promise<import('../types').AutoContinueConfig> {
  const response = await fetch('/api/agent/harness/auto-continue', { cache: 'no-store' });
  if (!response.ok) await parseError(response);
  const data = (await response.json()) as { config: import('../types').AutoContinueConfig };
  return data.config;
}

export async function setHarnessAutoContinueConfigApi(
  patch: Partial<import('../types').AutoContinueConfig>,
): Promise<{ ok: boolean; config: import('../types').AutoContinueConfig }> {
  const response = await fetch('/api/agent/harness/auto-continue', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  if (!response.ok) await parseError(response);
  return (await response.json()) as { ok: boolean; config: import('../types').AutoContinueConfig };
}

export async function fetchHarnessGateAutoDecisionApi(): Promise<import('../types').GateAutoDecisionMode> {
  const response = await fetch('/api/agent/harness/gate-auto-decision', { cache: 'no-store' });
  if (!response.ok) await parseError(response);
  const data = (await response.json()) as { mode?: unknown };
  return data.mode === 'accept' || data.mode === 'reject' ? data.mode : 'off';
}

export async function setHarnessGateAutoDecisionApi(
  mode: import('../types').GateAutoDecisionMode,
  sessionId?: string,
): Promise<{ ok: boolean; mode: import('../types').GateAutoDecisionMode; snapshot: HarnessQueueSnapshot }> {
  const response = await fetch('/api/agent/harness/gate-auto-decision', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(sessionId ? { sessionId, mode } : { mode, global: true }),
  });
  if (!response.ok) await parseError(response);
  return (await response.json()) as { ok: boolean; mode: import('../types').GateAutoDecisionMode; snapshot: HarnessQueueSnapshot };
}

export interface AutoDecisionBucketResponse {
  mode: import('../types').GateAutoDecisionMode;
  bucket: import('../types').AutoDecisionBucketMap;
  entries: import('../types').AutoDecisionBucketItem[];
}

export async function fetchAutoDecisionBucketApi(): Promise<AutoDecisionBucketResponse> {
  const response = await fetch('/api/agent/harness/auto-decision-bucket', { cache: 'no-store' });
  if (!response.ok) await parseError(response);
  return (await response.json()) as AutoDecisionBucketResponse;
}

export async function setAutoDecisionBucketApi(
  payload:
    | { panelId: import('../types').AutoDecisionPanelId; mode: import('../types').GateAutoDecisionMode }
    | { bucket: import('../types').AutoDecisionBucketMap },
): Promise<AutoDecisionBucketResponse & { ok: boolean }> {
  const response = await fetch('/api/agent/harness/auto-decision-bucket', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!response.ok) await parseError(response);
  return (await response.json()) as AutoDecisionBucketResponse & { ok: boolean };
}

export async function fetchClassifierConfigApi(): Promise<import('../types').ClassifierConfig> {
  const response = await fetch('/api/agent/classifier', { cache: 'no-store' });
  if (!response.ok) await parseError(response);
  const data = (await response.json()) as { config: import('../types').ClassifierConfig };
  return data.config;
}

export async function updateClassifierConfigApi(
  patch: Partial<Pick<import('../types').ClassifierConfig, 'enabled' | 'feedbackMessage' | 'words'>>,
): Promise<import('../types').ClassifierConfig> {
  const response = await fetch('/api/agent/classifier', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  if (!response.ok) await parseError(response);
  const data = (await response.json()) as { config: import('../types').ClassifierConfig };
  return data.config;
}

export async function addClassifierWordApi(
  phrase: string,
): Promise<import('../types').ClassifierConfig> {
  const response = await fetch('/api/agent/classifier/words', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phrase }),
  });
  if (!response.ok) await parseError(response);
  const data = (await response.json()) as { config: import('../types').ClassifierConfig };
  return data.config;
}

export async function updateClassifierWordApi(
  id: string,
  patch: { phrase?: string; enabled?: boolean },
): Promise<import('../types').ClassifierConfig> {
  const response = await fetch(`/api/agent/classifier/words/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  if (!response.ok) await parseError(response);
  const data = (await response.json()) as { config: import('../types').ClassifierConfig };
  return data.config;
}

export async function removeClassifierWordApi(
  id: string,
): Promise<import('../types').ClassifierConfig> {
  const response = await fetch(`/api/agent/classifier/words/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
  if (!response.ok) await parseError(response);
  const data = (await response.json()) as { config: import('../types').ClassifierConfig };
  return data.config;
}

export async function fetchToolsBucket(
  sessionId: string,
  signal?: AbortSignal,
): Promise<{ sessionId: string; disabledTools: string[]; tools: ToolsBucketEntry[] }> {
  const response = await fetch(`/api/agent/tools-bucket?session=${encodeURIComponent(sessionId)}`, {
    signal,
  });
  if (!response.ok) await parseError(response);
  return (await response.json()) as {
    sessionId: string;
    disabledTools: string[];
    tools: ToolsBucketEntry[];
  };
}

export async function fetchSessionShellListApi(
  sessionId: string,
  signal?: AbortSignal,
): Promise<{ sessionId: string; config: import('../types').SessionShellListConfig }> {
  const response = await fetch(`/api/agent/shell-list?session=${encodeURIComponent(sessionId)}`, {
    cache: 'no-store',
    signal,
  });
  if (!response.ok) await parseError(response);
  return (await response.json()) as {
    sessionId: string;
    config: import('../types').SessionShellListConfig;
  };
}

export async function updateSessionShellListApi(
  sessionId: string,
  patch: { enabled?: boolean; clearEntries?: boolean },
): Promise<{ ok: boolean; sessionId: string; config: import('../types').SessionShellListConfig }> {
  const response = await fetch('/api/agent/shell-list', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId, ...patch }),
  });
  if (!response.ok) await parseError(response);
  return (await response.json()) as {
    ok: boolean;
    sessionId: string;
    config: import('../types').SessionShellListConfig;
  };
}

export async function addSessionShellListEntryApi(
  sessionId: string,
  command: string,
): Promise<{
  ok: boolean;
  sessionId: string;
  entry: import('../types').ShellListEntry;
  config: import('../types').SessionShellListConfig;
}> {
  const response = await fetch('/api/agent/shell-list/entries', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId, command }),
  });
  if (!response.ok) await parseError(response);
  return (await response.json()) as {
    ok: boolean;
    sessionId: string;
    entry: import('../types').ShellListEntry;
    config: import('../types').SessionShellListConfig;
  };
}

export async function updateSessionShellListEntryApi(
  sessionId: string,
  entryId: string,
  patch: { command?: string; enabled?: boolean },
): Promise<{
  ok: boolean;
  sessionId: string;
  entry: import('../types').ShellListEntry;
  config: import('../types').SessionShellListConfig;
}> {
  const response = await fetch(`/api/agent/shell-list/entries/${encodeURIComponent(entryId)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId, ...patch }),
  });
  if (!response.ok) await parseError(response);
  return (await response.json()) as {
    ok: boolean;
    sessionId: string;
    entry: import('../types').ShellListEntry;
    config: import('../types').SessionShellListConfig;
  };
}

export async function removeSessionShellListEntryApi(
  sessionId: string,
  entryId: string,
): Promise<{ ok: boolean; sessionId: string; config: import('../types').SessionShellListConfig }> {
  const response = await fetch(
    `/api/agent/shell-list/entries/${encodeURIComponent(entryId)}?session=${encodeURIComponent(sessionId)}`,
    {
      method: 'DELETE',
    },
  );
  if (!response.ok) await parseError(response);
  return (await response.json()) as {
    ok: boolean;
    sessionId: string;
    config: import('../types').SessionShellListConfig;
  };
}

export async function setToolBucketEnabledApi(
  sessionId: string,
  wireName: string,
  enabled: boolean,
): Promise<{ ok: boolean; sessionId: string; wireName: string; enabled: boolean; disabledTools: string[] }> {
  const response = await fetch('/api/agent/tools-bucket', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId, wireName, enabled }),
  });
  if (!response.ok) await parseError(response);
  return (await response.json()) as {
    ok: boolean;
    sessionId: string;
    wireName: string;
    enabled: boolean;
    disabledTools: string[];
  };
}

export async function setToolsBucketBulkApi(
  sessionId: string,
  updates: Array<{ wireName: string; enabled: boolean }>,
): Promise<{
  ok: boolean;
  sessionId: string;
  seizedTools: string[];
  restoredTools: string[];
  disabledTools: string[];
}> {
  const response = await fetch('/api/agent/tools-bucket', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId, updates }),
  });
  if (!response.ok) await parseError(response);
  return (await response.json()) as {
    ok: boolean;
    sessionId: string;
    seizedTools: string[];
    restoredTools: string[];
    disabledTools: string[];
  };
}

export async function fetchGoals(sessionId: string): Promise<Goal[]> {
  const response = await fetch(`/api/goals?session=${encodeURIComponent(sessionId)}`);
  if (!response.ok) await parseError(response);
  const payload = (await response.json()) as { goals?: Goal[] };
  return payload.goals ?? [];
}

export async function patchGoal(
  sessionId: string,
  goalId: string,
  patch: {
    title?: string;
    plan?: string;
    status?: Goal['status'];
    todos?: Array<{ id: string; done: boolean }>;
    addSubtask?: { todoId: string; text: string };
    setSubtask?: Array<{ id: string; done: boolean }>;
  },
): Promise<Goal> {
  const response = await fetch(`/api/goals/${encodeURIComponent(goalId)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session: sessionId, ...patch }),
  });
  if (!response.ok) await parseError(response);
  const payload = (await response.json()) as { goal: Goal };
  return payload.goal;
}


export async function fetchReminders(sessionId: string): Promise<Reminder[]> {
  const response = await fetch(`/api/reminders?session=${encodeURIComponent(sessionId)}`);
  if (!response.ok) await parseError(response);
  const payload = (await response.json()) as { reminders?: Reminder[] };
  return payload.reminders ?? [];
}

// Standalone todos (not tied to a goal — see server/todos/store.ts)

export async function fetchTodos(sessionId: string): Promise<Todo[]> {
  const response = await fetch(`/api/todos?session=${encodeURIComponent(sessionId)}`);
  if (!response.ok) await parseError(response);
  const payload = (await response.json()) as { todos?: Todo[] };
  return payload.todos ?? [];
}

export async function createTodoApi(
  sessionId: string,
  input: {
    text: string;
    priority?: Todo['priority'];
    notes?: string;
    contract?: TodoContract | null;
    contracts?: TodoContract[] | null;
    forceLock?: TodoForceLock | null;
  },
): Promise<Todo> {
  const response = await fetch('/api/todos', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session: sessionId, ...input }),
  });
  if (!response.ok) await parseError(response);
  const payload = (await response.json()) as { todo: Todo };
  return payload.todo;
}

export async function patchTodoApi(
  sessionId: string,
  todoId: string,
  patch: {
    text?: string;
    state?: Todo['state'];
    done?: boolean;
    priority?: Todo['priority'];
    notes?: string;
    contract?: TodoContract | null;
    contracts?: TodoContract[] | null;
    forceLock?: TodoForceLock | null;
    deliveredFiles?: Todo['deliveredFiles'] | null;
  },
): Promise<Todo> {
  const response = await fetch(`/api/todos/${encodeURIComponent(todoId)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session: sessionId, ...patch }),
  });
  if (!response.ok) await parseError(response);
  const payload = (await response.json()) as { todo: Todo };
  return payload.todo;
}

export async function deleteTodoApi(sessionId: string, todoId: string): Promise<void> {
  const response = await fetch(
    `/api/todos/${encodeURIComponent(todoId)}?session=${encodeURIComponent(sessionId)}`,
    { method: 'DELETE' },
  );
  if (!response.ok) await parseError(response);
}

export async function sweepTodosApi(sessionId: string): Promise<Todo[]> {
  const response = await fetch('/api/todos/sweep', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session: sessionId }),
  });
  if (!response.ok) await parseError(response);
  const payload = (await response.json()) as { todos?: Todo[] };
  return payload.todos ?? [];
}

export async function exportTodosApi(sessionId: string): Promise<{
  kind: 'moriko-todos-export';
  version: 1;
  exportedAt: string;
  sourceSessionId: string;
  todos: Todo[];
}> {
  const response = await fetch(`/api/todos/export?session=${encodeURIComponent(sessionId)}`);
  if (!response.ok) await parseError(response);
  return (await response.json()) as {
    kind: 'moriko-todos-export';
    version: 1;
    exportedAt: string;
    sourceSessionId: string;
    todos: Todo[];
  };
}

export async function importTodosApi(
  sessionId: string,
  payload: unknown,
  mode: 'replace' | 'merge' = 'replace',
): Promise<Todo[]> {
  const response = await fetch('/api/todos/import', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session: sessionId, payload, mode }),
  });
  if (!response.ok) await parseError(response);
  const data = (await response.json()) as { todos?: Todo[] };
  return data.todos ?? [];
}

export async function exportGoalsApi(sessionId: string): Promise<{
  kind: 'moriko-goals-export';
  version: 1;
  exportedAt: string;
  sourceSessionId: string;
  goals: Goal[];
}> {
  const response = await fetch(`/api/goals/export?session=${encodeURIComponent(sessionId)}`);
  if (!response.ok) await parseError(response);
  return (await response.json()) as {
    kind: 'moriko-goals-export';
    version: 1;
    exportedAt: string;
    sourceSessionId: string;
    goals: Goal[];
  };
}

export async function importGoalsApi(
  sessionId: string,
  payload: unknown,
  mode: 'replace' | 'merge' = 'replace',
): Promise<Goal[]> {
  const response = await fetch('/api/goals/import', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session: sessionId, payload, mode }),
  });
  if (!response.ok) await parseError(response);
  const data = (await response.json()) as { goals?: Goal[] };
  return data.goals ?? [];
}

export async function exportCompactionApi(conversationId: string): Promise<{
  kind: 'moriko-compaction-export';
  version: 1;
  exportedAt: string;
  sourceConversationId: string;
  compaction: import('../types').ConversationCompaction | null;
}> {
  const response = await fetch(`/api/conversations/${encodeURIComponent(conversationId)}/compaction/export`);
  if (!response.ok) await parseError(response);
  return (await response.json()) as {
    kind: 'moriko-compaction-export';
    version: 1;
    exportedAt: string;
    sourceConversationId: string;
    compaction: import('../types').ConversationCompaction | null;
  };
}

export async function importCompactionApi(
  conversationId: string,
  payload: unknown,
  mode: 'replace' | 'merge' = 'replace',
): Promise<{
  compaction: import('../types').ConversationCompaction | null;
  liveContext?: LiveContextTelemetry;
  summary?: ConversationSummary;
}> {
  const response = await fetch(`/api/conversations/${encodeURIComponent(conversationId)}/compaction/import`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ payload, mode }),
  });
  if (!response.ok) await parseError(response);
  return (await response.json()) as {
    compaction: import('../types').ConversationCompaction | null;
    liveContext?: LiveContextTelemetry;
    summary?: ConversationSummary;
  };
}
export async function cancelReminderApi(sessionId: string, reminderId: string): Promise<void> {
  const response = await fetch(
    `/api/reminders/${encodeURIComponent(reminderId)}?session=${encodeURIComponent(sessionId)}`,
    { method: 'DELETE' },
  );
  if (!response.ok) await parseError(response);
}


export interface VaultSnapshotMeta {
  id: string;
  originalPath: string;
  storedPath: string;
  
  operation: string;
  size: number;
  createdAt: number;
}

export interface VaultRestoreOutcome {
  target: string;
  entry: VaultSnapshotMeta;
  
  diff?: string;
  diffstat?: { added: number; removed: number };
  
  previousEntryId?: string;
}


export async function fetchVaultSnapshots(
  sessionId: string,
  query?: string,
): Promise<VaultSnapshotMeta[]> {
  const params = new URLSearchParams({ session: sessionId });
  if (query) params.set('q', query);
  const response = await fetch(`/api/agent/vault?${params.toString()}`);
  if (!response.ok) await parseError(response);
  const payload = (await response.json()) as { snapshots?: VaultSnapshotMeta[] };
  return payload.snapshots ?? [];
}


export async function previewVaultRestore(
  sessionId: string,
  snapshotId: string,
): Promise<{ ok: boolean; text: string; diff?: string; diffstat?: { added: number; removed: number } }> {
  const response = await fetch('/api/agent/call', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tool: 'agent__vault_restore', args: { snapshotId, dryRun: true }, sessionId }),
  });
  if (!response.ok) await parseError(response);
  return (await response.json()) as {
    ok: boolean;
    text: string;
    diff?: string;
    diffstat?: { added: number; removed: number };
  };
}


export async function restoreVaultSnapshot(
  sessionId: string,
  snapshotId: string,
): Promise<VaultRestoreOutcome> {
  const response = await fetch('/api/agent/vault/restore', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session: sessionId, snapshotId }),
  });
  if (!response.ok) await parseError(response);
  const payload = (await response.json()) as { result: VaultRestoreOutcome };
  return payload.result;
}


export async function removeCreatedFile(
  sessionId: string,
  filePath: string,
): Promise<{ snapshotId?: string; diff?: string; diffstat?: { added: number; removed: number } }> {
  const response = await fetch('/api/agent/vault/remove-created', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session: sessionId, path: filePath }),
  });
  if (!response.ok) await parseError(response);
  return (await response.json()) as {
    snapshotId?: string;
    diff?: string;
    diffstat?: { added: number; removed: number };
  };
}


export async function fetchAllowlist(): Promise<string[]> {
  const response = await fetch('/api/agent/allowlist');
  if (!response.ok) await parseError(response);
  const payload = (await response.json()) as { dirs?: string[] };
  return payload.dirs ?? [];
}

export async function allowlistAdd(path: string): Promise<string[]> {
  const response = await fetch('/api/agent/allowlist', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path }),
  });
  if (!response.ok) await parseError(response);
  const payload = (await response.json()) as { dirs?: string[] };
  return payload.dirs ?? [];
}

export async function allowlistRemove(path: string): Promise<string[]> {
  const response = await fetch(`/api/agent/allowlist?path=${encodeURIComponent(path)}`, { method: 'DELETE' });
  if (!response.ok) await parseError(response);
  const payload = (await response.json()) as { dirs?: string[] };
  return payload.dirs ?? [];
}

export async function deleteGoalApi(sessionId: string, goalId: string): Promise<void> {
  const response = await fetch(
    `/api/goals/${encodeURIComponent(goalId)}?session=${encodeURIComponent(sessionId)}`,
    { method: 'DELETE' },
  );
  if (!response.ok) await parseError(response);
}


export interface AgentBrowseEntry {
  name: string;
  path: string;
  kind: 'dir' | 'file' | 'drive';
  mtimeMs?: number;
  size?: number | null;
}

export interface AgentBrowseResult {
  
  path: string | null;
  
  parent: string | null;
  
  entries: AgentBrowseEntry[];
}

export async function fetchAgentWorkspaces(sessionId?: string): Promise<{
  workspaces: AgentWorkspaceInfo[];
  activeId: string | null;
}> {
  const query = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : '';
  const response = await fetch(`/api/agent/workspaces${query}`);
  if (!response.ok) await parseError(response);
  return (await response.json()) as { workspaces: AgentWorkspaceInfo[]; activeId: string | null };
}



const panelWindows = new Map<string, Window>();


function extractSessionKey(panelUrl?: string, explicitSessionId?: string): string {
  if (explicitSessionId && explicitSessionId.trim()) return explicitSessionId.trim();
  if (panelUrl) {
    try {
      const parsed = new URL(panelUrl, window.location.origin);
      const s = parsed.searchParams.get('session');
      if (s && s.trim()) return s.trim();
    } catch {
    }
  }
  return 'default';
}


export type { BrowserEngineMode, BrowserEngineStatus };

const BROWSER_ENGINE_PREF_KEY = 'moriko:browser-engine';

export function readStoredBrowserEngine(): BrowserEngineMode {
  try {
    const raw = window.localStorage?.getItem(BROWSER_ENGINE_PREF_KEY);
    if (raw === 'nodriver' || raw === 'playwright') return raw;
  } catch {
  }
  return 'playwright';
}

export function writeStoredBrowserEngine(engine: BrowserEngineMode): void {
  try {
    window.localStorage?.setItem(BROWSER_ENGINE_PREF_KEY, engine);
  } catch {
  }
}

export async function getBrowserEngine(sessionId?: string): Promise<BrowserEngineStatus> {
  const query = sessionId ? `?session=${encodeURIComponent(sessionId)}` : '';
  const response = await fetch(`/api/agent/browser/engine${query}`, { cache: 'no-store' });
  if (!response.ok) await parseError(response);
  const status = (await response.json()) as BrowserEngineStatus;
  if (status.engine === 'playwright' || status.engine === 'nodriver') {
    writeStoredBrowserEngine(status.engine);
  }
  return status;
}

export async function setBrowserEngine(
  engine: BrowserEngineMode,
  options: { sessionId?: string; persistDefault?: boolean; relaunch?: boolean } = {},
): Promise<BrowserEngineStatus> {
  const response = await fetch('/api/agent/browser/engine', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      engine,
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
      persistDefault: options.persistDefault !== false,
      relaunch: options.relaunch !== false,
    }),
  });
  if (!response.ok) await parseError(response);
  const status = (await response.json()) as BrowserEngineStatus;
  writeStoredBrowserEngine(status.engine);
  return status;
}


export async function getBrowserPanelUrl(sessionId?: string): Promise<string> {
  const query = sessionId ? `?session=${encodeURIComponent(sessionId)}` : '';
  const response = await fetch(`/api/agent/browser/panel-url${query}`);
  if (!response.ok) await parseError(response);
  const payload = (await response.json()) as { panelUrl: string };
  return payload.panelUrl;
}


export function openBrowserPanel(panelUrl: string, sessionId?: string): Window | null {
  const width = Math.min(1680, Math.floor(window.screen.availWidth * 0.96));
  const height = Math.floor(window.screen.availHeight * 0.94);
  const left = Math.max(0, Math.floor((window.screen.availWidth - width) / 2));
  const top = Math.max(0, Math.floor((window.screen.availHeight - height) / 2));
  const sid = extractSessionKey(panelUrl, sessionId);
  const target = `moriko-browser-panel-${sid.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
  const win = window.open(panelUrl, target, `width=${width},height=${height},left=${left},top=${top}`);
  if (win) panelWindows.set(sid, win);
  return win;
}


export async function pushCompactionConfig(
  conversationId: string,
  config: {
    autoCompact: boolean;
    compactThresholdTokens: number | null;
    compactThresholdRatio: number | null;
    maxContextTokens: number | null;
  },
): Promise<{ summary?: ConversationSummary; liveContext?: LiveContextTelemetry }> {
  const response = await fetch('/api/compaction/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ conversationId, config }),
  });
  if (!response.ok) await parseError(response);
  try {
    return (await response.json()) as {
      summary?: ConversationSummary;
      liveContext?: LiveContextTelemetry;
    };
  } catch {
    return {};
  }
}


export async function setWebAccessRemote(on: boolean, sessionId?: string): Promise<void> {
  try {
    await fetch('/api/agent/browser/web-access', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ on, ...(sessionId ? { sessionId } : {}) }),
    });
    if (on === false) {
      if (sessionId) {
        const win = panelWindows.get(sessionId);
        if (win && !win.closed) win.close();
        panelWindows.delete(sessionId);
      } else {
        for (const [sid, win] of panelWindows) {
          if (win && !win.closed) win.close();
          panelWindows.delete(sid);
        }
      }
    }
  } catch {
  }
}


export function openBrowserPanelOnce(panelUrl?: string, sessionId?: string): void {
  const sid = extractSessionKey(panelUrl, sessionId);
  const defaultUrl =
    sid !== 'default' ? `/browser-view.html?session=${encodeURIComponent(sid)}` : '/browser-view.html';
  const url = panelUrl ?? defaultUrl;
  try {
    const existing = panelWindows.get(sid);
    if (existing && !existing.closed) {
      existing.focus();
      return;
    }
    const opened = openBrowserPanel(url, sid);
    if (opened) panelWindows.set(sid, opened);
  } catch {
  }
}



export function fetchTreeSnapshot(workspaceId: string): Promise<TreeViewInfo> {
  const inFlight = treeSnapshotInFlight.get(workspaceId);
  if (inFlight) return inFlight;
  const request = (async () => {
    try {
      const response = await fetch(`/api/agent/tree?workspaceId=${encodeURIComponent(workspaceId)}`);
      if (!response.ok) await parseError(response);
      return (await response.json()) as TreeViewInfo;
    } finally {
      treeSnapshotInFlight.delete(workspaceId);
    }
  })();
  treeSnapshotInFlight.set(workspaceId, request);
  return request;
}

const treeSnapshotInFlight = new Map<string, Promise<TreeViewInfo>>();

export async function refreshWorkspaceTree(workspaceId: string): Promise<TreeViewInfo> {
  const response = await fetch(`/api/agent/tree/${encodeURIComponent(workspaceId)}/refresh`, { method: 'POST' });
  if (!response.ok) await parseError(response);
  return (await response.json()) as TreeViewInfo;
}

export async function fetchTreeRules(workspaceId: string): Promise<TreeIgnoreRules> {
  const response = await fetch(`/api/agent/tree/${encodeURIComponent(workspaceId)}/rules`);
  if (!response.ok) await parseError(response);
  const payload = (await response.json()) as { rules: TreeIgnoreRules };
  return payload.rules;
}

export async function saveTreeRules(workspaceId: string, rules: TreeIgnoreRules): Promise<TreeIgnoreRules> {
  const response = await fetch(`/api/agent/tree/${encodeURIComponent(workspaceId)}/rules`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ rules }),
  });
  if (!response.ok) await parseError(response);
  const payload = (await response.json()) as { rules: TreeIgnoreRules };
  return payload.rules;
}


export async function* streamTreeEvents(
  workspaceId: string,
  signal?: AbortSignal,
): AsyncGenerator<
  { type: 'tree_hello'; workspaceId: string; version: number; refreshing?: boolean } | TreeDelta & { type: 'tree_delta' }
> {
  const response = await fetch(`/api/agent/tree/events?workspaceId=${encodeURIComponent(workspaceId)}`, {
    signal,
  });
  if (!response.ok || !response.body) await parseError(response);
  const reader = response.body!.getReader();
  const onAbort = (): void => {
    void reader.cancel().catch(() => undefined);
  };
  if (signal) {
    if (signal.aborted) {
      onAbort();
      reader.releaseLock();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
  }
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done || signal?.aborted) return;
      buffer += decoder.decode(value, { stream: true });
      let sep = buffer.indexOf('\n\n');
      while (sep !== -1) {
        const raw = buffer.slice(0, sep).trim();
        buffer = buffer.slice(sep + 2);
        sep = buffer.indexOf('\n\n');
        if (!raw.startsWith('data:')) continue;
        try {
          yield JSON.parse(raw.slice(5).trim());
        } catch (error) {
          console.error('[tree/events] malformed SSE frame:', error);
        }
      }
    }
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}


export async function addAgentWorkspace(path: string, label?: string): Promise<AgentWorkspaceInfo> {
  const response = await fetch('/api/agent/workspaces', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path, label }),
  });
  if (!response.ok) await parseError(response);
  const payload = (await response.json()) as { workspace: AgentWorkspaceInfo };
  return payload.workspace;
}


export async function deleteAgentWorkspace(id: string): Promise<void> {
  const response = await fetch(`/api/agent/workspaces/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
  if (!response.ok) await parseError(response);
}


export async function setActiveAgentWorkspace(id: string, sessionId?: string): Promise<void> {
  const response = await fetch('/api/agent/workspaces/active', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id, sessionId }),
  });
  if (!response.ok) await parseError(response);
}


export async function browseAgentDir(path?: string): Promise<AgentBrowseResult> {
  const query = path ? `?path=${encodeURIComponent(path)}` : '';
  const response = await fetch(`/api/agent/browse${query}`);
  if (!response.ok) await parseError(response);
  return (await response.json()) as AgentBrowseResult;
}


export async function pickNativeWorkspace(): Promise<string | null> {
  const response = await fetch('/api/agent/native-pick', { method: 'POST' });
  if (!response.ok) await parseError(response);
  const payload = (await response.json()) as { path?: string | null };
  return payload.path ?? null;
}


export async function fetchPendingAgentPermissions(): Promise<AgentPermissionRequest[]> {
  const response = await fetch('/api/agent/permissions');
  if (!response.ok) await parseError(response);
  const payload = (await response.json()) as { requests?: AgentPermissionRequest[] };
  return payload.requests ?? [];
}


export async function fetchPendingAskUser(): Promise<AskUserRequest[]> {
  const response = await fetch('/api/agent/ask-user');
  if (!response.ok) await parseError(response);
  const payload = (await response.json()) as { requests?: AskUserRequest[] };
  return payload.requests ?? [];
}


export async function fetchPendingOperatorGates(): Promise<OperatorGateRequest[]> {
  const response = await fetch('/api/agent/gates');
  if (!response.ok) await parseError(response);
  const payload = (await response.json()) as { requests?: OperatorGateRequest[] };
  return payload.requests ?? [];
}


export async function decideOperatorGate(
  id: string,
  verdict: 'accept' | 'reject',
  reason: string,
  updatedContract?: TodoContract,
  updatedContracts?: TodoContract[],
): Promise<void> {
  const response = await fetch(`/api/agent/gates/${encodeURIComponent(id)}/decision`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      verdict,
      reason,
      ...(updatedContract ? { updatedContract } : {}),
      ...(updatedContracts && updatedContracts.length > 0 ? { updatedContracts } : {}),
    }),
  });
  if (!response.ok) await parseError(response);
}


export async function fetchPendingReviews(sessionId?: string): Promise<ReviewUserRequest[]> {
  const query = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : '';
  const response = await fetch(`/api/agent/reviews${query}`);
  if (!response.ok) await parseError(response);
  const payload = (await response.json()) as { requests?: ReviewUserRequest[] };
  return payload.requests ?? [];
}


export async function decideReviewUserApi(
  id: string,
  status: 'accepted' | 'declined',
  reason: string,
): Promise<void> {
  const response = await fetch(`/api/agent/reviews/${encodeURIComponent(id)}/decision`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status, reason }),
  });
  if (!response.ok) await parseError(response);
}


export async function answerAgentQuestions(
  id: string,
  answers: AskAnswer[],
): Promise<void> {
  const response = await fetch(`/api/agent/ask-user/${encodeURIComponent(id)}/answer`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ answers }),
  });
  if (!response.ok) await parseError(response);
}


export async function extendAgentQuestion(id: string, ms: number): Promise<void> {
  const response = await fetch(`/api/agent/ask-user/${encodeURIComponent(id)}/extend`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ms }),
  });
  if (!response.ok) await parseError(response);
}


export async function decideAgentPermission(
  id: string,
  approve: boolean,
  remember: boolean,
  reason?: string,
): Promise<void> {
  const response = await fetch(`/api/agent/permissions/${encodeURIComponent(id)}/decision`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ approve, remember, reason }),
  });
  if (!response.ok) await parseError(response);
}


export interface AgentTaskDto {
  id: string;
  /** `background` = task_start, `run` = the foreground run tool. */
  kind: 'run' | 'background';
  sessionId: string;
  /** False when the process belongs to another chat but is still running. */
  inCurrentSession: boolean;
  command: string;
  cwd: string;
  pid: number | null;
  running: boolean;
  exitCode: number | null;
  endedBy?: string;
  startedAt: number;
  elapsedSec: number;
  
  tail: string;
  outputBytes: number;
  logFile?: string;
}


export async function fetchAgentTasks(sessionId?: string): Promise<AgentTaskDto[]> {
  const query = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : '';
  const response = await fetch(`/api/agent/tasks${query}`);
  if (!response.ok) await parseError(response);
  const payload = (await response.json()) as { tasks?: AgentTaskDto[] };
  return payload.tasks ?? [];
}


export async function stopAgentTask(id: string, sessionId?: string): Promise<void> {
  const response = await fetch(`/api/agent/tasks/${encodeURIComponent(id)}/stop`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId }),
  });
  if (!response.ok) await parseError(response);
}


export interface McpServerConfig {
  id: string;
  name: string;
  transport: 'stdio' | 'http';
  enabled: boolean;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  
  auth?: 'figma';
  
  disabledTools?: string[];
  createdAt: string;
}


export interface McpServerTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  disabled: boolean;
}

export async function listMcpServers(): Promise<{ servers: McpServerConfig[] }> {
  const response = await fetch('/api/mcp/servers');
  if (!response.ok) await parseError(response);
  return (await response.json()) as { servers: McpServerConfig[] };
}

export async function addMcpServer(input: {
  name: string;
  transport: 'stdio' | 'http';
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  auth?: 'figma';
  enabled?: boolean;
}): Promise<void> {
  const response = await fetch('/api/mcp/servers', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  if (!response.ok) await parseError(response);
}

export async function updateMcpServer(
  id: string,
  patch: { enabled?: boolean; name?: string; disabledTools?: string[] },
): Promise<void> {
  const response = await fetch(`/api/mcp/servers/${encodeURIComponent(id)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  if (!response.ok) await parseError(response);
}


export async function listServerTools(id: string): Promise<McpServerTool[]> {
  const response = await fetch(`/api/mcp/servers/${encodeURIComponent(id)}/tools`);
  if (!response.ok) await parseError(response);
  const body = (await response.json()) as { tools?: McpServerTool[] };
  return body.tools ?? [];
}

export async function deleteMcpServer(id: string): Promise<void> {
  const response = await fetch(`/api/mcp/servers/${encodeURIComponent(id)}`, { method: 'DELETE' });
  if (!response.ok) await parseError(response);
}

export async function testMcpServer(
  id: string,
): Promise<{ ok: boolean; toolCount: number; error?: string }> {
  const response = await fetch(`/api/mcp/servers/${encodeURIComponent(id)}/test`, { method: 'POST' });
  if (!response.ok) await parseError(response);
  return (await response.json()) as { ok: boolean; toolCount: number; error?: string };
}


export interface FigmaAuthStatus {
  connected: boolean;
  scope?: string;
  obtainedAt?: string;
}

export async function getFigmaAuth(): Promise<FigmaAuthStatus> {
  const response = await fetch('/api/mcp/figma/auth');
  if (!response.ok) await parseError(response);
  return (await response.json()) as FigmaAuthStatus;
}


export async function connectFigma(): Promise<void> {
  const response = await fetch('/api/mcp/figma/auth', { method: 'POST' });
  if (!response.ok) await parseError(response);
}

export async function disconnectFigma(): Promise<void> {
  const response = await fetch('/api/mcp/figma/auth', { method: 'DELETE' });
  if (!response.ok) await parseError(response);
}


export class ApiError extends Error {
  readonly status: number;
  constructor(message: string, status = 500) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

async function parseError(response: Response): Promise<never> {
  let message = `Request failed with HTTP ${response.status}.`;
  try {
    const payload = (await response.json()) as { error?: string };
    if (payload.error) message = payload.error;
  } catch {
  }
  throw new ApiError(message, response.status);
}

export async function fetchProviders(): Promise<ProviderPublic[]> {
  const response = await fetch('/api/providers');
  if (!response.ok) await parseError(response);
  const payload = (await response.json()) as { providers: ProviderPublic[] };
  return payload.providers;
}



export async function probeResume(streamId: string): Promise<{ ok: boolean; live: boolean }> {
  const response = await fetch(`/api/chat/resume/${encodeURIComponent(streamId)}`, {
    method: 'HEAD',
  });
  if (response.status === 200) return { ok: true, live: true };
  if (response.status === 204) return { ok: true, live: false };
  return { ok: false, live: false };
}


export async function* resumeChat(streamId: string): AsyncGenerator<StreamEvent> {
  const response = await fetch(`/api/chat/resume/${encodeURIComponent(streamId)}`);
  if (!response.ok) {
    const payload = (await response.json().catch(() => null)) as { error?: string } | null;
    throw new ApiError(payload?.error ?? 'The stream is no longer resumable.', response.status);
  }
  if (!response.body) throw new ApiError('The proxy returned an empty resume stream.');

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let boundary = buffer.indexOf('\n\n');
      while (boundary !== -1) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);

        for (const line of frame.split('\n')) {
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload) continue;
          try {
            yield JSON.parse(payload) as StreamEvent;
          } catch {
          }
        }

        boundary = buffer.indexOf('\n\n');
      }
    }
  } finally {
    reader.releaseLock();
  }
}



export interface JobRunSummary {
  id: string;
  sessionId: string | undefined;
  providerId: string;
  model: string;
  agentMode: boolean;
  status: 'running' | 'completed' | 'errored' | 'aborted' | 'crashed';
  startedAt: number;
  endedAt: number | null;
  callCount: number;
}


export async function fetchJobRun(runId: string): Promise<JobRunSummary | null> {
  try {
    const response = await fetch(`/api/agent/runs/${encodeURIComponent(runId)}`);
    if (!response.ok) return null;
    const payload = (await response.json()) as { run?: unknown };
    const run = payload.run as Partial<JobRunSummary> | undefined;
    if (!run || typeof run.id !== 'string' || typeof run.status !== 'string') return null;
    return {
      id: run.id,
      sessionId: run.sessionId,
      providerId: run.providerId ?? '',
      model: run.model ?? '',
      agentMode: run.agentMode === true,
      status: run.status as JobRunSummary['status'],
      startedAt: typeof run.startedAt === 'number' ? run.startedAt : 0,
      endedAt: typeof run.endedAt === 'number' ? run.endedAt : null,
      callCount: typeof run.callCount === 'number' ? run.callCount : 0,
    };
  } catch {
    return null;
  }
}

export interface VisionConfig {
  providerId: string;
  model: string;
  baseUrl?: string;
}

export async function fetchVisionConfig(): Promise<VisionConfig> {
  try {
    const response = await fetch('/api/vision/config');
    if (!response.ok) return { providerId: '', model: '' };
    const payload = (await response.json()) as Partial<VisionConfig>;
    return {
      providerId: typeof payload.providerId === 'string' ? payload.providerId : '',
      model: typeof payload.model === 'string' ? payload.model : '',
      baseUrl: typeof payload.baseUrl === 'string' && payload.baseUrl.trim() ? payload.baseUrl : undefined,
    };
  } catch {
    return { providerId: '', model: '' };
  }
}

export async function saveVisionConfig(config: VisionConfig): Promise<void> {
  const response = await fetch('/api/vision/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(config),
  });
  if (!response.ok) await parseError(response);
}


export async function fetchModelMetadata(): Promise<Record<string, unknown>> {
  if (!modelMetadataInFlight) {
    modelMetadataInFlight = (async () => {
      try {
        const response = await fetch('/api/model-metadata');
        if (!response.ok) {
          throw new Error(`HTTP ${response.status} from /api/model-metadata`);
        }
        const parsed = (await response.json()) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('Invalid model metadata payload from server');
        }
        const entries = parsed as Record<string, unknown>;
        if (Object.keys(entries).length === 0) {
          throw new Error('Server returned empty model metadata {}');
        }
        return entries;
      } finally {
        modelMetadataInFlight = null;
      }
    })();
  }
  return modelMetadataInFlight;
}

let modelMetadataInFlight: Promise<Record<string, unknown>> | null = null;

export async function createProvider(input: {
  id?: string;
  label: string;
  kind: string;
  baseUrl: string;
  apiKey?: string;
  models: string[];
  
  modelConfigs?: Record<string, ProviderModelConfig>;
  imageAdapter?: string;
  imageConfig?: Record<string, unknown>;
}): Promise<ProviderPublic> {
  const response = await fetch('/api/providers', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  if (!response.ok) await parseError(response);
  const payload = (await response.json()) as { provider: ProviderPublic };
  return payload.provider;
}

export async function deleteProvider(id: string): Promise<void> {
  const response = await fetch(`/api/providers/${encodeURIComponent(id)}`, { method: 'DELETE' });
  if (!response.ok && response.status !== 204) await parseError(response);
}


export async function updateBuiltInProvider(
  providerId: string,
  patch: {
    apiKey?: string;
    addModels?: string[];
    removeModels?: string[];
    setModels?: string[];
    
    modelHints?: Record<string, ProviderModelHint>;
  },
): Promise<{
  hasServerKey: boolean;
  userSuppliedKey: boolean;
  models: string[];
  modelHints?: Record<string, ProviderModelHint>;
}> {
  const response = await fetch(
    `/api/providers/builtins/${encodeURIComponent(providerId)}/key`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    },
  );
  if (!response.ok) await parseError(response);
  return (await response.json()) as {
    hasServerKey: boolean;
    userSuppliedKey: boolean;
    models: string[];
    modelHints?: Record<string, ProviderModelHint>;
  };
}


export interface RemoteModelList {
  models: string[];
  entries: ProviderModelEntry[];
  hints: Record<string, ProviderModelHint>;
  
  family?: string;
}

export async function fetchRemoteModels(
  providerId: string,
  apiKey?: string,
): Promise<RemoteModelList> {
  const query = apiKey ? `?apiKey=${encodeURIComponent(apiKey)}` : '';
  const response = await fetch(`/api/providers/${encodeURIComponent(providerId)}/models${query}`);
  if (!response.ok) await parseError(response);
  const payload = (await response.json()) as Partial<RemoteModelList>;
  return {
    models: payload.models ?? [],
    entries: payload.entries ?? [],
    hints: payload.hints ?? {},
    family: payload.family,
  };
}


export async function probeRemoteModels(input: {
  baseUrl: string;
  apiKey?: string;
  kind?: ProviderKind;
}): Promise<RemoteModelList> {
  const response = await fetch('/api/providers/probe-models', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      baseUrl: input.baseUrl,
      apiKey: input.apiKey ?? '',
      kind: input.kind,
    }),
  });
  if (!response.ok) await parseError(response);
  const payload = (await response.json()) as Partial<RemoteModelList>;
  return {
    models: payload.models ?? [],
    entries: payload.entries ?? [],
    hints: payload.hints ?? {},
    family: payload.family,
  };
}


export async function saveModelConfigs(
  providerId: string,
  configs: Record<string, ProviderModelConfig>,
): Promise<Record<string, ProviderModelConfig>> {
  const response = await fetch(
    `/api/providers/${encodeURIComponent(providerId)}/model-configs`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ configs }),
    },
  );
  if (!response.ok) await parseError(response);
  const payload = (await response.json()) as { modelConfigs?: Record<string, ProviderModelConfig> };
  return payload.modelConfigs ?? {};
}



export async function submitImageTask(input: {
  providerId: string;
  model: string;
  prompt: string;
  apiKey?: string;
  
  aspectRatio?: string;
  width?: number;
  height?: number;
  
  images?: string[];
}): Promise<string> {
  const response = await fetch('/api/images/generations', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  if (!response.ok) await parseError(response);
  const payload = (await response.json()) as { taskId?: string };
  if (!payload.taskId) throw new ApiError('The proxy did not return a task id.');
  return payload.taskId;
}


export async function pollImageTask(
  taskId: string,
): Promise<{ status: string; images: string[]; error?: string; note?: string }> {
  const response = await fetch(`/api/images/tasks/${encodeURIComponent(taskId)}`);
  if (!response.ok) await parseError(response);
  const payload = (await response.json()) as {
    status?: string;
    images?: string[];
    error?: string;
    note?: string;
  };
  return {
    status: payload.status ?? 'UNKNOWN',
    images: payload.images ?? [],
    error: payload.error,
    note: payload.note,
  };
}


export async function fetchLocalImages(): Promise<string[]> {
  const response = await fetch('/api/images/local-list');
  if (!response.ok) return [];
  const payload = (await response.json()) as { images?: string[] };
  return payload.images ?? [];
}


export async function fetchGallery(): Promise<string[]> {
  const response = await fetch('/api/gallery', { cache: 'no-store' });
  if (!response.ok) await parseError(response);
  const payload = (await response.json()) as { images?: string[] };
  return payload.images ?? [];
}


export async function saveGallery(images: string[]): Promise<void> {
  const response = await fetch('/api/gallery', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ images }),
  });
  if (!response.ok) await parseError(response);
}


export function imageFileUrl(url: string): string {
  return `/api/images/file?url=${encodeURIComponent(url)}`;
}



export async function fetchImageSessions(): Promise<ImageSession[]> {
  const response = await fetch('/api/images/sessions');
  if (!response.ok) await parseError(response);
  const payload = (await response.json()) as { sessions?: ImageSession[] };
  return payload.sessions ?? [];
}


export async function createImageSession(label?: string): Promise<ImageSession> {
  const response = await fetch('/api/images/sessions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ label }),
  });
  if (!response.ok) await parseError(response);
  const payload = (await response.json()) as { session: ImageSession };
  return payload.session;
}

export async function deleteImageSession(id: string): Promise<void> {
  const response = await fetch(`/api/images/sessions/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
  if (!response.ok && response.status !== 204) await parseError(response);
}


export async function renameImageSession(id: string, label: string): Promise<ImageSession> {
  const response = await fetch(`/api/images/sessions/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ label }),
  });
  if (!response.ok) await parseError(response);
  const payload = (await response.json()) as { session: ImageSession };
  return payload.session;
}


export async function appendImageSessionItems(
  id: string,
  items: ImageSessionItem[],
): Promise<ImageSession> {
  const response = await fetch(`/api/images/sessions/${encodeURIComponent(id)}/items`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ items }),
  });
  if (!response.ok) await parseError(response);
  const payload = (await response.json()) as { session: ImageSession };
  return payload.session;
}


export async function cleanupImages(options: {
  all?: boolean;
  urls?: string[];
}): Promise<{ removed: number; skipped: number }> {
  const response = await fetch('/api/images/cleanup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(options),
  });
  if (!response.ok) await parseError(response);
  return (await response.json()) as { removed: number; skipped: number };
}

export async function fetchImageSettings(): Promise<ImageSettings> {
  const response = await fetch('/api/settings');
  if (!response.ok) await parseError(response);
  return (await response.json()) as ImageSettings;
}

export async function saveImageSettings(settings: ImageSettings): Promise<ImageSettings> {
  const response = await fetch('/api/settings', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(settings),
  });
  if (!response.ok) await parseError(response);
  return (await response.json()) as ImageSettings;
}

export interface ChatStreamOptions {
  providerId: string;
  model: string;
  messages: ChatMessage[];
  settings: ChatSettings;
  
  compaction?: boolean;
  
  compactionState?: import('../types').ConversationCompaction;
  
  trust?: {
    level: 1 | 2 | 3 | 4 | 5;
    outputFrozen: boolean;
    evadeAt?: number;
    continueCount?: number;
    continueSeized?: boolean;
  };
  
  operatorDirective?: string;
  
  apiKey?: string;
  
  signal?: AbortSignal;
  
  attachmentPaths?: string[];
  
harness?: {
     persisted?: TurnInjection[];
     refresh?: boolean;
     sessionId?: string;
     
     contextId?: string;
   };
  
  streamId?: string;
  
  resumeOnly?: boolean;
  
  resumeFrom?: string;
  
  conversationId?: string;
  
  assistantTurnId?: string;
}


interface UploadResult {
  ok: boolean;
  path?: string;
  filename?: string;
  size?: number;
  mime?: string;
  error?: string;
}


export async function uploadAttachment(file: File, chatId?: string): Promise<string | null> {
  const params = new URLSearchParams({ name: file.name });
  if (chatId) params.set('chatId', chatId);
  try {
    const response = await fetch(`/api/attachments/upload?${params}`, {
      method: 'POST',
      headers: { 'Content-Type': file.type || 'application/octet-stream' },
      body: file,
    });
    if (!response.ok) return null;
    const payload = (await response.json()) as UploadResult;
    return typeof payload.path === 'string' && payload.path ? payload.path : null;
  } catch {
    return null;
  }
}



export function attachmentRefUrl(hash: string, mime?: string): string {
  return `/api/attachments/ref/${encodeURIComponent(hash)}${mime ? `?mime=${encodeURIComponent(mime)}` : ''}`;
}


export async function pickVisualVariant(input: {
  visualId: string;
  variantId: string;
  variantIndex?: number;
  title?: string;
}): Promise<string | null> {
  try {
    const response = await fetch('/api/agent/visual/pick', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
    if (!response.ok) return null;
    const payload = (await response.json()) as { steerText?: unknown };
    return typeof payload.steerText === 'string' && payload.steerText ? payload.steerText : null;
  } catch {
    return null;
  }
}


export function renderableRefUrl(url: string): string {
  if (!url.startsWith('moriko-ref://')) return url;
  const rest = url.slice('moriko-ref://'.length);
  const slash = rest.lastIndexOf('/');
  if (slash <= 0) return url;
  const mime = rest.slice(0, slash);
  const hash = rest.slice(slash + 1);
  return attachmentRefUrl(hash, mime);
}


export { attachmentRefWireUrl } from '../../shared/contextPlan.js';


export async function storeBytesRef(bytes: ArrayBuffer, mime: string): Promise<{ hash: string; mime: string; byteSize: number } | null> {
  try {
    const response = await fetch(`/api/attachments/store?mime=${encodeURIComponent(mime)}`, {
      method: 'POST',
      headers: { 'Content-Type': mime || 'application/octet-stream' },
      body: bytes,
    });
    if (!response.ok) return null;
    const payload = (await response.json()) as { ok?: boolean; hash?: unknown; mime?: unknown };
    if (payload.ok !== true || typeof payload.hash !== 'string' || !payload.hash) return null;
    return { hash: payload.hash, mime: typeof payload.mime === 'string' ? payload.mime : mime, byteSize: bytes.byteLength };
  } catch {
    return null;
  }
}



const refDataUrlCache = new Map<string, Promise<string | null>>();

const refTextCache = new Map<string, Promise<string | null>>();

function fetchRefAsDataUrl(hash: string, mime: string): Promise<string | null> {
  const cached = refDataUrlCache.get(hash);
  if (cached) return cached;
  const promise = fetch(attachmentRefUrl(hash, mime))
    .then((response) => (response.ok ? response.blob() : Promise.reject(new Error(`payload ${response.status}`))))
    .then(
      (blob) =>
        new Promise<string | null>((resolve) => {
          const reader = new FileReader();
          reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : null);
          reader.onerror = () => resolve(null);
          reader.readAsDataURL(blob);
        }),
    )
    .catch(() => null);
  refDataUrlCache.set(hash, promise);
  return promise;
}

function fetchRefAsText(hash: string): Promise<string | null> {
  const cached = refTextCache.get(hash);
  if (cached) return cached;
  const promise = fetch(attachmentRefUrl(hash, 'text/html'))
    .then((response) => (response.ok ? response.text() : Promise.reject(new Error(`payload ${response.status}`))))
    .catch(() => null);
  refTextCache.set(hash, promise);
  return promise;
}


export async function hydrateConversationPayloads(conversations: unknown[]): Promise<void> {
  const jobs: Promise<void>[] = [];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    if (!value || typeof value !== 'object') return;
    const typed = value as Record<string, unknown>;

    const dataRef = typed.dataRef as { hash?: unknown; mime?: unknown } | undefined;
    if (dataRef && typeof dataRef.hash === 'string' && dataRef.hash && !typed.dataUrl) {
      const hash = dataRef.hash;
      const mime = typeof dataRef.mime === 'string' && dataRef.mime ? dataRef.mime : 'application/octet-stream';
      jobs.push(
        fetchRefAsDataUrl(hash, mime).then((dataUrl) => {
          if (dataUrl) typed.dataUrl = dataUrl;
        }),
      );
    }
    const htmlRef = typed.htmlRef as { hash?: unknown } | undefined;
    if (htmlRef && typeof htmlRef.hash === 'string' && htmlRef.hash && !typed.html) {
      const hash = htmlRef.hash;
      jobs.push(
        fetchRefAsText(hash).then((html) => {
          if (html !== null) typed.html = html;
        }),
      );
    }
    Object.values(typed).forEach(visit);
  };
  conversations.forEach(visit);
  await Promise.all(jobs);
}



export async function fetchConversationSummaries(): Promise<ConversationSummary[] | null> {
  try {
    const response = await fetch('/api/conversations');
    if (!response.ok) return null;
    const payload = (await response.json()) as { conversations?: unknown };
    return Array.isArray(payload.conversations) ? (payload.conversations as ConversationSummary[]) : null;
  } catch {
    return null;
  }
}


const conversationDetailInFlight = new Map<string, Promise<Conversation | null>>();

export function fetchConversationDetail(id: string): Promise<Conversation | null> {
  const inFlight = conversationDetailInFlight.get(id);
  if (inFlight) return inFlight;
  const request = (async () => {
    try {
      const response = await fetch(`/api/conversations/${encodeURIComponent(id)}`);
      if (!response.ok) return null;
      const payload = (await response.json()) as { conversation?: unknown };
      const conversation = (payload.conversation as Conversation) ?? null;
      if (!conversation) return null;
      if (!conversation.settings.enforcement) {
        conversation.settings.enforcement = {
          level: conversation.settings.lockdown?.active ? 4 : 0,
          mode: 'manual',
          message: conversation.settings.lockdown?.message ?? '',
        };
      }
      if (!conversation.settings.lockdown) {
        conversation.settings.lockdown = { active: conversation.settings.enforcement?.level >= 4, message: conversation.settings.enforcement?.message ?? '' };
      }
      if (!conversation.settings.probation) {
        conversation.settings.probation = { enabled: false };
      }
      return conversation;
    } catch {
      return null;
    } finally {
      conversationDetailInFlight.delete(id);
    }
  })();
  conversationDetailInFlight.set(id, request);
  return request;
}


export interface LiveStreamInfo {
  id: string;
  
  conversationId: string | null;
  startedAt: number;
  
  lastFrameAt: number;
}


export async function fetchLiveStreamsPayload(): Promise<{
  streams: LiveStreamInfo[];
  workspaceSessions: import('../types').WorkspacePeerSession[];
} | null> {
  try {
    const response = await fetch('/api/chat/live');
    if (!response.ok) return null;
    const payload = (await response.json()) as { streams?: unknown; workspaceSessions?: unknown };
    if (!Array.isArray(payload.streams)) return null;
    return {
      streams: payload.streams as LiveStreamInfo[],
      workspaceSessions: Array.isArray(payload.workspaceSessions)
        ? (payload.workspaceSessions as import('../types').WorkspacePeerSession[])
        : [],
    };
  } catch {
    return null;
  }
}

export async function fetchLiveStreams(): Promise<LiveStreamInfo[] | null> {
  const payload = await fetchLiveStreamsPayload();
  return payload ? payload.streams : null;
}


const SYNC_RETRY_DELAYS_MS = [1_500, 3_000, 6_000, 12_000];

const SYNC_5XX_BREAKER_THRESHOLD = 3;

const SYNC_5XX_BREAKER_MS = 60_000;

let syncFailureStreak = 0;
let syncCircuitOpenUntil = 0;


function syncRetryDelayMs(): number {
  const base = SYNC_RETRY_DELAYS_MS[Math.min(syncFailureStreak, SYNC_RETRY_DELAYS_MS.length - 1)];
  const jitter = base * (0.8 + Math.random() * 0.4);
  return Math.round(jitter);
}

function noteSyncFailure(status: number | null): void {
  if (status !== null && status >= 500) {
    syncFailureStreak += 1;
    if (syncFailureStreak >= SYNC_5XX_BREAKER_THRESHOLD) {
      syncCircuitOpenUntil = Date.now() + SYNC_5XX_BREAKER_MS;
    }
  } else {
    syncFailureStreak += 1;
  }
}

function noteSyncSuccess(): void {
  syncFailureStreak = 0;
  syncCircuitOpenUntil = 0;
}

let lastSyncFailureDetail = '';
let lastConfigPatchFailureDetail = '';

export function getLastSyncFailureDetail(): string {
  return lastSyncFailureDetail;
}

export function getLastConfigPatchFailureDetail(): string {
  return lastConfigPatchFailureDetail;
}

async function postSyncOnce(
  upsert: Conversation[],
  removeIds: string[],
  turnPatches: TurnPatch[],
  metaPatches: import('../types').ConversationMetaPatch[],
): Promise<Response | null> {
  if (Date.now() < syncCircuitOpenUntil) {
    lastSyncFailureDetail = `Sync circuit breaker active for ${Math.ceil((syncCircuitOpenUntil - Date.now()) / 1000)}s after repeated 5xx failures`;
    return null;
  }
  try {
    const response = await fetch('/api/conversations/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ upsert, removeIds, turnPatches, metaPatches }),
    });
    if (response.status >= 500) {
      lastSyncFailureDetail = `HTTP ${response.status} from /api/conversations/sync`;
      noteSyncFailure(response.status);
    } else if (!response.ok) {
      const errText = await response.text().catch(() => '');
      lastSyncFailureDetail = errText ? `HTTP ${response.status}: ${errText.slice(0, 180)}` : `HTTP ${response.status}`;
      noteSyncSuccess();
    } else {
      noteSyncSuccess();
    }
    return response;
  } catch (error) {
    lastSyncFailureDetail = error instanceof Error ? error.message : String(error);
    noteSyncFailure(null);
    return null;
  }
}

export async function syncConversations(
  upsert: Conversation[],
  removeIds: string[],
  turnPatches: TurnPatch[] = [],
  metaPatches: import('../types').ConversationMetaPatch[] = [],
): Promise<ConversationSummary[] | null> {
  for (let attempt = 0; attempt <= SYNC_RETRY_DELAYS_MS.length; attempt += 1) {
    const response = await postSyncOnce(upsert, removeIds, turnPatches, metaPatches);
    if (response && response.ok && response.status < 500) {
      const payload = (await response.json()) as {
        conversations?: unknown;
        persistenceErrors?: Array<{ scope?: string; conversationId?: string; message?: string }>;
      };
      if (Array.isArray(payload.persistenceErrors) && payload.persistenceErrors.length > 0) {
        const first = payload.persistenceErrors[0]!;
        lastSyncFailureDetail = `${first.scope ?? 'disk'}: ${first.message ?? 'write failed'}`;
      } else {
        lastSyncFailureDetail = '';
      }
      return Array.isArray(payload.conversations) ? (payload.conversations as ConversationSummary[]) : null;
    }
    if (response && response.status < 500) return null;
    if (attempt === SYNC_RETRY_DELAYS_MS.length) break;
    await new Promise((resolve) => setTimeout(resolve, syncRetryDelayMs()));
  }
  return null;
}

export interface ConversationConfigPatchPayload {
  settings?: Partial<import('../types').ChatSettings>;
  compaction?: import('../types').ConversationCompaction | null;
  hasCompaction?: boolean;
  trust?: import('../types').Conversation['trust'] | null;
  providerId?: string;
  model?: string;
  liveContext?: import('../types').LiveContextTelemetry | null;
  initialConversation?: Conversation;
}

export async function patchConversationConfig(
  conversationId: string,
  payload: ConversationConfigPatchPayload,
): Promise<ConversationSummary | null> {
  try {
    const body = JSON.stringify(payload);
    const response = await fetch(
      `/api/conversations/${encodeURIComponent(conversationId)}/config`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body,
        keepalive: !payload.initialConversation && body.length < 60_000,
      },
    );
    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      lastConfigPatchFailureDetail = errText
        ? `HTTP ${response.status}: ${errText.slice(0, 160)}`
        : `HTTP ${response.status}`;
      console.error(`[api:patchConversationConfig] (${conversationId}) ${lastConfigPatchFailureDetail}`);
      return null;
    }
    lastConfigPatchFailureDetail = '';
    const data = (await response.json()) as {
      summary?: ConversationSummary;
      liveContext?: LiveContextTelemetry;
    };
    if (data.summary && data.liveContext && !data.summary.liveContext) {
      return { ...data.summary, liveContext: data.liveContext };
    }
    return data.summary ?? null;
  } catch (error) {
    lastConfigPatchFailureDetail = error instanceof Error ? error.message : String(error);
    console.error(`[api:patchConversationConfig] (${conversationId}) ${lastConfigPatchFailureDetail}`);
    return null;
  }
}

export function beaconPatchConversationConfig(
  conversationId: string,
  payload: ConversationConfigPatchPayload,
): void {
  try {
    const blob = new Blob([JSON.stringify(payload)], {
      type: 'application/json',
    });
    navigator.sendBeacon(
      `/api/conversations/${encodeURIComponent(conversationId)}/config`,
      blob,
    );
  } catch {
  }
}

export async function trimConversationReasoningApi(
  conversationId: string,
  initialConversation?: Conversation,
): Promise<{
  trimmed: number;
  conversation: Conversation;
  summary: ConversationSummary;
  liveContext: LiveContextTelemetry;
} | null> {
  try {
    const response = await fetch(
      `/api/conversations/${encodeURIComponent(conversationId)}/trim-reasoning`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(initialConversation ? { initialConversation } : {}),
      },
    );
    if (!response.ok) return null;
    return (await response.json()) as {
      trimmed: number;
      conversation: Conversation;
      summary: ConversationSummary;
      liveContext: LiveContextTelemetry;
    };
  } catch {
    return null;
  }
}

export interface DeleteToolCallFallbackMeta {
  toolCallId?: string;
  serverName?: string;
  toolName: string;
  args?: string;
  receiptLines?: string[];
}

export interface DeleteToolCallApiResponse {
  ok: boolean;
  deleted: boolean;
  turnDeleted: boolean;
  revokedPaths: string[];
  updatedPaths: string[];
  receiptMode: 'provenance' | 'legacy' | 'none';
  summary?: ConversationSummary;
  liveContext?: LiveContextTelemetry;
}

export async function deleteConversationToolCallApi(
  conversationId: string,
  payload: {
    turnId: string;
    segmentId?: string;
    toolCallId?: string;
    fallbackMeta?: DeleteToolCallFallbackMeta;
    initialConversation?: Conversation;
  },
): Promise<DeleteToolCallApiResponse | null> {
  try {
    const response = await fetch(
      `/api/conversations/${encodeURIComponent(conversationId)}/delete-tool-call`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      },
    );
    if (!response.ok) return null;
    return (await response.json()) as DeleteToolCallApiResponse;
  } catch {
    return null;
  }
}

export async function recomputeConversationContextApi(
  conversationId: string,
  options?: {
    initialConversation?: Conversation;
    overrides?: {
      providerId?: string;
      model?: string;
      settings?: Partial<ChatSettings>;
      compaction?: import('../types').ConversationCompaction | null;
      hasCompaction?: boolean;
    };
  },
): Promise<{ liveContext: LiveContextTelemetry; summary?: ConversationSummary } | null> {
  try {
    const response = await fetch(
      `/api/conversations/${encodeURIComponent(conversationId)}/context/recompute`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(options ?? {}),
      },
    );
    if (!response.ok) return null;
    return (await response.json()) as {
      liveContext: LiveContextTelemetry;
      summary?: ConversationSummary;
    };
  } catch {
    return null;
  }
}


export function beaconSyncConversations(
  upsert: Conversation[],
  removeIds: string[],
  turnPatches: TurnPatch[] = [],
  metaPatches: import('../types').ConversationMetaPatch[] = [],
): void {
  try {
    const blob = new Blob([JSON.stringify({ upsert, removeIds, turnPatches, metaPatches })], {
      type: 'application/json',
    });
    navigator.sendBeacon('/api/conversations/sync', blob);
  } catch (error) {
    console.error('[api:beaconSyncConversations]', error);
  }
}


export async function* streamChat(options: ChatStreamOptions): AsyncGenerator<StreamEvent> {
  if (options.streamId) {
    const probe = await probeResume(options.streamId);
    if (probe.live) {
      yield* resumeChat(options.streamId);
      return;
    }
    if (options.resumeOnly) {
      throw new ApiError('The interrupted stream is no longer live on the server.', 410);
    }
  }

  let response: Response;
  try {
    response = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: options.signal,
      body: JSON.stringify({
        providerId: options.providerId,
        model: options.model,
        messages: options.messages,
        settings: options.settings,
        trust: options.trust,
        operatorDirective: options.operatorDirective,
        apiKey: options.apiKey,
        attachmentPaths: options.attachmentPaths,
        harness: options.harness,
        resumeFrom: options.resumeFrom,
        conversationId: options.conversationId,
        assistantTurnId: options.assistantTurnId,
        compaction: options.compaction === true,
        ...(options.compaction !== true && options.compactionState
          ? { compactionState: options.compactionState }
          : {}),
      }),
    });
  } catch (error) {
    if (options.signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
      throw error;
    }
    const apiPort = typeof __MORIKO_API_PORT__ === 'number' ? __MORIKO_API_PORT__ : devConfig.apiPort;
    throw new ApiError(
      `Cannot reach the local Moriko proxy (port ${apiPort}). Start the server — \`npm start\` — and try again.`,
      503,
    );
  }

  if (!response.ok) await parseError(response);
  if (!response.body) throw new ApiError('The proxy returned an empty stream.');

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let boundary = buffer.indexOf('\n\n');
      while (boundary !== -1) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);

        for (const line of frame.split('\n')) {
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload) continue;
          try {
            const event = JSON.parse(payload) as StreamEvent;
            if (
              event.type === 'text' ||
              event.type === 'reasoning' ||
              event.type === 'muted_text' ||
              event.type === 'frozen_text'
            ) {
              const coerced = coerceDelta(event.delta);
              if (coerced === null || coerced === '') continue;
              yield { ...event, delta: coerced };
            } else {
              yield event;
            }
          } catch {
          }
        }

        boundary = buffer.indexOf('\n\n');
      }
    }
  } finally {
    reader.releaseLock();
  }
}


export async function steerChat(
  sessionId: string,
  text: string,
): Promise<{ id: string | null; parts?: SteerClientPart[] }> {
  return steerWithParts(sessionId, [{ type: 'text', text }]);
}


export async function steerVisualPick(sessionId: string, steerText: string): Promise<void> {
  await steerChat(sessionId, steerText);
}


export type SteerFailure = { id: null; reason: 'not_streaming' | 'error'; detail?: string };


export type SteerClientPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } }
  | { type: 'video_url'; video_url: { url: string } }
  | { type: 'file'; file: { filename: string; file_data: string } };


export async function steerWithParts(
  sessionId: string,
  parts: SteerClientPart[],
): Promise<{ id: string | null } | SteerFailure> {
  try {
    const response = await fetch('/api/chat/steer', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, parts }),
    });
    if (!response.ok) {
      if (response.status === 409) return { id: null, reason: 'not_streaming' };
      let detail: string | undefined;
      try {
        detail = ((await response.json()) as { error?: string }).error;
      } catch {
      }
      return { id: null, reason: 'error', detail };
    }
    const payload = (await response.json()) as SteerEcho;
    return { id: typeof payload.id === 'string' ? payload.id : null };
  } catch (cause) {
    return { id: null, reason: 'error', detail: cause instanceof Error ? cause.message : undefined };
  }
}

export async function sendReminderPreset(
  sessionId: string,
  preset: string,
): Promise<{ id: string | null } | SteerFailure> {
  try {
    const response = await fetch('/api/chat/steer', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, preset }),
    });
    if (!response.ok) {
      if (response.status === 409) return { id: null, reason: 'not_streaming' };
      // the user hunting the wrong bug. Surface the real reason.
      let detail: string | undefined;
      try {
        detail = ((await response.json()) as { error?: string }).error;
      } catch {
      }
      return { id: null, reason: 'error', detail };
    }
    const payload = (await response.json()) as SteerEcho;
    return { id: typeof payload.id === 'string' ? payload.id : null };
  } catch (cause) {
    return { id: null, reason: 'error', detail: cause instanceof Error ? cause.message : undefined };
  }
}

export interface SteerEcho {
  
  id?: string;
  ok?: boolean;
}


export { isProviderConfigured as providerHasKey } from './providerStatus';

export interface ExportBundle {
  kind: 'moriko-export';
  version: 1;
  exportedAt: string;
  conversations: unknown[];
  providerKeys?: Record<string, string>;
}

export function buildExportBundle(
  conversations: unknown[],
  providerKeys: Record<string, string>,
): ExportBundle {
  return {
    kind: 'moriko-export',
    version: 1,
    exportedAt: new Date().toISOString(),
    conversations,
    providerKeys,
  };
}


export interface ConversationExport {
  kind: 'moriko-conversation-export';
  version: 1;
  exportedAt: string;
  conversation: unknown;
}

export function buildConversationExport(conversation: unknown): ConversationExport {
  return {
    kind: 'moriko-conversation-export',
    version: 1,
    exportedAt: new Date().toISOString(),
    conversation,
  };
}

export function downloadJson(filename: string, data: unknown): void {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}


export interface StorageLocationView {
  current: string;
  pending: string | null;
  default: string;
  isDefault: boolean;
  needsReload?: boolean;
  report?: string[];
}

export async function fetchStorageLocation(): Promise<StorageLocationView> {
  const res = await fetch('/api/storage/location');
  if (!res.ok) throw new Error(`storage location fetch failed (${res.status})`);
  return (await res.json()) as StorageLocationView;
}

export async function saveStorageLocation(value: string): Promise<StorageLocationView> {
  const res = await fetch('/api/storage/location', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: value }),
  });
  const body = (await res.json()) as StorageLocationView & { error?: string };
  if (!res.ok) throw new Error(body.error || `storage location save failed (${res.status})`);
  return body;
}

export async function fetchWallpaperMeta(): Promise<import('../types').WallpaperAsset | null> {
  const res = await fetch('/api/appearance/wallpaper/meta', { cache: 'no-store' });
  if (!res.ok) throw new Error(`wallpaper meta fetch failed (${res.status})`);
  const body = (await res.json()) as { wallpaper?: import('../types').WallpaperAsset | null };
  return body.wallpaper ?? null;
}

export async function uploadWallpaperImage(
  file: File,
  dims?: { width?: number; height?: number },
): Promise<import('../types').WallpaperAsset> {
  const params = new URLSearchParams({ name: file.name || 'wallpaper' });
  if (dims?.width && dims.width > 0) params.set('w', String(Math.round(dims.width)));
  if (dims?.height && dims.height > 0) params.set('h', String(Math.round(dims.height)));
  const res = await fetch(`/api/appearance/wallpaper?${params.toString()}`, {
    method: 'PUT',
    headers: { 'Content-Type': file.type || 'application/octet-stream' },
    body: file,
  });
  const body = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    wallpaper?: import('../types').WallpaperAsset;
    error?: string;
  };
  if (!res.ok || !body.wallpaper) {
    throw new Error(body.error || `wallpaper upload failed (${res.status})`);
  }
  return body.wallpaper;
}

export async function uploadWallpaperVariant(
  id: string,
  variant: import('../types').WallpaperVariantName,
  blob: Blob,
  meta: { width: number; height: number; blurRadius?: number; pipelineVersion?: number },
): Promise<import('../types').WallpaperAsset> {
  const params = new URLSearchParams({
    w: String(Math.round(meta.width)),
    h: String(Math.round(meta.height)),
  });
  if (meta.blurRadius !== undefined) params.set('blur', String(Math.round(meta.blurRadius)));
  if (meta.pipelineVersion !== undefined) params.set('pv', String(Math.round(meta.pipelineVersion)));
  const res = await fetch(
    `/api/appearance/wallpaper/variant/${encodeURIComponent(id)}/${encodeURIComponent(variant)}?${params.toString()}`,
    {
      method: 'PUT',
      headers: { 'Content-Type': blob.type || 'image/webp' },
      body: blob,
    },
  );
  const body = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    wallpaper?: import('../types').WallpaperAsset;
    error?: string;
  };
  if (!res.ok || !body.wallpaper) {
    throw new Error(body.error || `wallpaper variant upload failed (${res.status})`);
  }
  return body.wallpaper;
}

export async function deleteWallpaperImage(): Promise<void> {
  const res = await fetch('/api/appearance/wallpaper', { method: 'DELETE' });
  if (!res.ok) throw new Error(`wallpaper delete failed (${res.status})`);
}


export async function reloadHarness(): Promise<void> {
  const res = await fetch('/api/agent/harness-reload', { method: 'POST' });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(text || `harness reload failed (${res.status})`);
  }
  await new Promise((resolve) => setTimeout(resolve, 1200));
  const deadline = Date.now() + 120_000;
  let lastError: unknown = null;
  while (Date.now() < deadline) {
    try {
      const probe = await fetch('/api/ui-state', { cache: 'no-store' });
      if (probe.ok) {
        window.location.reload();
        return;
      }
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(
    `harness did not come back within 2 minutes${lastError instanceof Error ? `: ${lastError.message}` : ''}`,
  );
}



export interface AgentWorkflowDTO {
  id: string;
  label: string;
  hint: string;
  content: string;
  builtin: boolean;
  modified: boolean;
}

export async function fetchWorkflows(): Promise<AgentWorkflowDTO[]> {
  try {
    const response = await fetch('/api/workflows', { cache: 'no-store' });
    if (!response.ok) return [];
    const payload = (await response.json()) as { workflows?: AgentWorkflowDTO[] };
    return Array.isArray(payload.workflows) ? payload.workflows : [];
  } catch {
    return [];
  }
}

export async function saveWorkflow(input: {
  id?: string;
  label: string;
  hint: string;
  content: string;
}): Promise<AgentWorkflowDTO> {
  const response = await fetch('/api/workflows', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(text || `workflow save failed (${response.status})`);
  }
  const payload = (await response.json()) as { workflow?: AgentWorkflowDTO };
  if (!payload.workflow) throw new Error('workflow save returned no workflow');
  return payload.workflow;
}

export async function deleteWorkflow(id: string): Promise<void> {
  const response = await fetch(`/api/workflows/${encodeURIComponent(id)}`, { method: 'DELETE' });
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(text || `workflow delete failed (${response.status})`);
  }
}
