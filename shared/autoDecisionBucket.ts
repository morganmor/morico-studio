export type AutoDecisionMode = 'off' | 'accept' | 'reject';

export const AUTO_DECISION_MODES: readonly AutoDecisionMode[] = ['off', 'accept', 'reject'] as const;

export type AutoDecisionPanelId =
  | 'force_shell_review'
  | 'todo_scope_add_review'
  | 'todo_delivery_review'
  | 'todo_contract_review'
  | 'review_user'
  | 'lockdown_ack'
  | 'apology'
  | 'seize_choice';

export type AutoDecisionBucketCategory = 'Force Lock' | 'Todos & Review' | 'Harness Enforcement';

export interface AutoDecisionBucketEntry {
  id: AutoDecisionPanelId;
  label: string;
  category: AutoDecisionBucketCategory;
  tools: readonly string[];
  description: string;
  defaultMode: AutoDecisionMode;
  /** Legacy participation default, used solely when migrating pre-per-bucket boolean configs. */
  legacyDefaultEnabled: boolean;
}

export type AutoDecisionBucketMap = Record<AutoDecisionPanelId, AutoDecisionMode>;

export interface AutoDecisionBucketItem extends AutoDecisionBucketEntry {
  mode: AutoDecisionMode;
}

export interface AutoDecisionBucketSummary {
  total: number;
  activeCount: number;
  acceptCount: number;
  rejectCount: number;
  offCount: number;
}

export const AUTO_DECISION_BUCKET_CATALOG: readonly AutoDecisionBucketEntry[] = [
  {
    id: 'force_shell_review',
    label: 'Force Lock Shell Approval',
    category: 'Force Lock',
    tools: ['agent__shell_run', 'agent__shell_background', 'agent__shell_wait'],
    description: 'Accept/Decline gate for shell_run, shell_background, and shell_wait when a Force Lock is active.',
    defaultMode: 'off',
    legacyDefaultEnabled: true,
  },
  {
    id: 'todo_scope_add_review',
    label: 'Todo Scope File Request',
    category: 'Force Lock',
    tools: ['agent__todo_scope_add'],
    description: 'Accept/Decline gate when the model requests extra writable files for a Force-locked todo.',
    defaultMode: 'off',
    legacyDefaultEnabled: true,
  },
  {
    id: 'todo_delivery_review',
    label: 'Todo Batch File Delivery',
    category: 'Todos & Review',
    tools: ['agent__todo_delivery'],
    description: 'Accept/Decline batch review (1–50 files) for Force-locked or contracted todos (still declines on timeout if checks fail).',
    defaultMode: 'off',
    legacyDefaultEnabled: true,
  },
  {
    id: 'todo_contract_review',
    label: 'Contracted Todo Delivery Review',
    category: 'Todos & Review',
    tools: ['agent__todo_update'],
    description: 'Accept/Decline delivery review for contracted todos (still declines on timeout if contract checks fail).',
    defaultMode: 'off',
    legacyDefaultEnabled: true,
  },
  {
    id: 'review_user',
    label: 'User Review Panel',
    category: 'Todos & Review',
    tools: ['agent__review_user'],
    description: 'Final Accept/Decline work review panel before releasing the turn completion lock.',
    defaultMode: 'off',
    legacyDefaultEnabled: false,
  },
  {
    id: 'lockdown_ack',
    label: 'Lockdown Acknowledgement',
    category: 'Harness Enforcement',
    tools: ['agent__harness_lockdown'],
    description: 'Accept/Reject gate for enforcement lockdown notice acknowledgement.',
    defaultMode: 'off',
    legacyDefaultEnabled: true,
  },
  {
    id: 'apology',
    label: 'Apology Review',
    category: 'Harness Enforcement',
    tools: ['agent__harness_choice'],
    description: 'Accept/Reject gate for reviewing the model apology to lift output freeze.',
    defaultMode: 'off',
    legacyDefaultEnabled: true,
  },
  {
    id: 'seize_choice',
    label: 'Continue Streak Intercept',
    category: 'Harness Enforcement',
    tools: ['agent__harness_choice'],
    description: 'SEIZE Choice / Get Lost intercept when the model repeatedly chooses continue under freeze.',
    defaultMode: 'off',
    legacyDefaultEnabled: true,
  },
] as const;

export const AUTO_DECISION_PANEL_IDS: readonly AutoDecisionPanelId[] = AUTO_DECISION_BUCKET_CATALOG.map(
  (entry) => entry.id,
);

const PANEL_ID_SET = new Set<string>(AUTO_DECISION_PANEL_IDS);

export function isAutoDecisionMode(raw: unknown): raw is AutoDecisionMode {
  return raw === 'off' || raw === 'accept' || raw === 'reject';
}

export function normalizeAutoDecisionMode(raw: unknown): AutoDecisionMode {
  return raw === 'accept' || raw === 'reject' ? raw : 'off';
}

export function isAutoDecisionPanelId(raw: unknown): raw is AutoDecisionPanelId {
  return typeof raw === 'string' && PANEL_ID_SET.has(raw);
}

export function defaultAutoDecisionBucket(): AutoDecisionBucketMap {
  const out = {} as AutoDecisionBucketMap;
  for (const entry of AUTO_DECISION_BUCKET_CATALOG) {
    out[entry.id] = entry.defaultMode;
  }
  return out;
}

export function createUniformAutoDecisionBucket(mode: AutoDecisionMode): AutoDecisionBucketMap {
  const normalized = normalizeAutoDecisionMode(mode);
  const out = {} as AutoDecisionBucketMap;
  for (const entry of AUTO_DECISION_BUCKET_CATALOG) {
    out[entry.id] = normalized;
  }
  return out;
}

/**
 * Normalizes a persisted or incoming per-panel Auto-Decision map.
 * Seamlessly migrates legacy boolean bucket entries (combined with the former
 * global `gateAutoDecision` mode) into per-panel `'off' | 'accept' | 'reject'` values.
 */
export function normalizeAutoDecisionBucket(
  raw: unknown,
  legacyGlobalMode?: AutoDecisionMode,
): AutoDecisionBucketMap {
  const fallbackLegacy = normalizeAutoDecisionMode(legacyGlobalMode);
  const out = defaultAutoDecisionBucket();

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    if (fallbackLegacy !== 'off') {
      for (const entry of AUTO_DECISION_BUCKET_CATALOG) {
        out[entry.id] = entry.legacyDefaultEnabled ? fallbackLegacy : 'off';
      }
    }
    return out;
  }

  const record = raw as Record<string, unknown>;
  for (const entry of AUTO_DECISION_BUCKET_CATALOG) {
    const value = record[entry.id];
    if (isAutoDecisionMode(value)) {
      out[entry.id] = value;
    } else if (typeof value === 'boolean') {
      out[entry.id] = value ? fallbackLegacy : 'off';
    } else if (value === undefined && fallbackLegacy !== 'off' && entry.legacyDefaultEnabled) {
      out[entry.id] = fallbackLegacy;
    } else {
      out[entry.id] = entry.defaultMode;
    }
  }
  return out;
}

export function resolveAutoDecisionBucketEntries(bucket: AutoDecisionBucketMap): AutoDecisionBucketItem[] {
  return AUTO_DECISION_BUCKET_CATALOG.map((entry) => ({
    ...entry,
    mode: normalizeAutoDecisionMode(bucket[entry.id]),
  }));
}

export function summarizeAutoDecisionBucket(bucket: AutoDecisionBucketMap): AutoDecisionBucketSummary {
  let acceptCount = 0;
  let rejectCount = 0;
  let offCount = 0;
  for (const entry of AUTO_DECISION_BUCKET_CATALOG) {
    const mode = normalizeAutoDecisionMode(bucket[entry.id]);
    if (mode === 'accept') acceptCount += 1;
    else if (mode === 'reject') rejectCount += 1;
    else offCount += 1;
  }
  return {
    total: AUTO_DECISION_BUCKET_CATALOG.length,
    activeCount: acceptCount + rejectCount,
    acceptCount,
    rejectCount,
    offCount,
  };
}

/**
 * Derives a legacy aggregate mode for backward-compatible snapshot/API consumers.
 * Returns `'accept'` or `'reject'` only when all active panels share that mode;
 * otherwise `'off'`.
 */
export function deriveAggregateAutoDecisionMode(bucket: AutoDecisionBucketMap): AutoDecisionMode {
  const { acceptCount, rejectCount } = summarizeAutoDecisionBucket(bucket);
  if (acceptCount > 0 && rejectCount === 0) return 'accept';
  if (rejectCount > 0 && acceptCount === 0) return 'reject';
  return 'off';
}
