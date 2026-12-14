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
  defaultEnabled: boolean;
}

export type AutoDecisionBucketMap = Record<AutoDecisionPanelId, boolean>;

export interface AutoDecisionBucketItem extends AutoDecisionBucketEntry {
  enabled: boolean;
}

export const AUTO_DECISION_BUCKET_CATALOG: readonly AutoDecisionBucketEntry[] = [
  {
    id: 'force_shell_review',
    label: 'Force Lock Shell Approval',
    category: 'Force Lock',
    tools: ['agent__shell_run', 'agent__shell_background', 'agent__shell_wait'],
    description: 'Accept/Decline gate for shell_run, shell_background, and shell_wait when a Force Lock is active.',
    defaultEnabled: true,
  },
  {
    id: 'todo_scope_add_review',
    label: 'Todo Scope File Request',
    category: 'Force Lock',
    tools: ['agent__todo_scope_add'],
    description: 'Accept/Decline gate when the model requests extra writable files for a Force-locked todo.',
    defaultEnabled: true,
  },
  {
    id: 'todo_delivery_review',
    label: 'Todo Batch File Delivery',
    category: 'Todos & Review',
    tools: ['agent__todo_delivery'],
    description: 'Accept/Decline batch review (1–50 files) for Force-locked or contracted todos (still declines if checks fail).',
    defaultEnabled: true,
  },
  {
    id: 'todo_contract_review',
    label: 'Contracted Todo Delivery Review',
    category: 'Todos & Review',
    tools: ['agent__todo_update'],
    description: 'Accept/Decline delivery review for contracted todos (still declines if contract checks fail).',
    defaultEnabled: true,
  },
  {
    id: 'review_user',
    label: 'User Review Panel',
    category: 'Todos & Review',
    tools: ['agent__review_user'],
    description: 'Final Accept/Decline work review panel before releasing the turn completion lock.',
    defaultEnabled: false,
  },
  {
    id: 'lockdown_ack',
    label: 'Lockdown Acknowledgement',
    category: 'Harness Enforcement',
    tools: ['agent__harness_lockdown'],
    description: 'Accept/Reject gate for enforcement lockdown notice acknowledgement.',
    defaultEnabled: true,
  },
  {
    id: 'apology',
    label: 'Apology Review',
    category: 'Harness Enforcement',
    tools: ['agent__harness_choice'],
    description: 'Accept/Reject gate for reviewing the model apology to lift output freeze.',
    defaultEnabled: true,
  },
  {
    id: 'seize_choice',
    label: 'Continue Streak Intercept',
    category: 'Harness Enforcement',
    tools: ['agent__harness_choice'],
    description: 'SEIZE Choice / Get Lost intercept when the model repeatedly chooses continue under freeze.',
    defaultEnabled: true,
  },
] as const;

export const AUTO_DECISION_PANEL_IDS: readonly AutoDecisionPanelId[] = AUTO_DECISION_BUCKET_CATALOG.map(
  (entry) => entry.id,
);

const PANEL_ID_SET = new Set<string>(AUTO_DECISION_PANEL_IDS);

export function isAutoDecisionPanelId(raw: unknown): raw is AutoDecisionPanelId {
  return typeof raw === 'string' && PANEL_ID_SET.has(raw);
}

export function defaultAutoDecisionBucket(): AutoDecisionBucketMap {
  const out = {} as AutoDecisionBucketMap;
  for (const entry of AUTO_DECISION_BUCKET_CATALOG) {
    out[entry.id] = entry.defaultEnabled;
  }
  return out;
}

export function normalizeAutoDecisionBucket(raw: unknown): AutoDecisionBucketMap {
  const out = defaultAutoDecisionBucket();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const record = raw as Record<string, unknown>;
  for (const id of AUTO_DECISION_PANEL_IDS) {
    if (typeof record[id] === 'boolean') {
      out[id] = record[id] as boolean;
    }
  }
  return out;
}

export function resolveAutoDecisionBucketEntries(bucket: AutoDecisionBucketMap): AutoDecisionBucketItem[] {
  return AUTO_DECISION_BUCKET_CATALOG.map((entry) => ({
    ...entry,
    enabled: bucket[entry.id] === true,
  }));
}
