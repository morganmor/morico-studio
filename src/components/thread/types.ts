import type { Turn, TurnHarnessEvent, TurnSegment } from '../../types';
import { MESSAGE_CATALOG } from '../../lib/messageCatalog';

export const ACTIVITY_WORDS = [
  'Doing Work',
  'Stand Still',
  'Be Calm',
  'Stay Focused',
  'On Track',
  'In Motion',
] as const;

export const FINISH_NOTES: Record<string, string> = {
  context_budget: MESSAGE_CATALOG['finish.contextBudget'].text,
  stalled: MESSAGE_CATALOG['finish.stalled'].text,
  tool_errors: MESSAGE_CATALOG['finish.toolErrors'].text,
  length: MESSAGE_CATALOG['finish.length'].text,
  max_tokens: MESSAGE_CATALOG['finish.length'].text,
  MAX_TOKENS: MESSAGE_CATALOG['finish.length'].text,
  user_stop: MESSAGE_CATALOG['finish.userStop'].text,
  probation_terminated:
    'Generation was immediately terminated by the Harness (Probation Tier 5 — Terminated).',
  harness_stream_intercept: MESSAGE_CATALOG['finish.harnessIntercept'].text,
};

export const WINDOW_INITIAL = 40;
export const WINDOW_CHUNK = 30;

export const RUN_TOOL_VERB: Record<string, string> = {
  read_file: 'Reading',
  read_all: 'Reading',
  read_full: 'Reading',
  list: 'Reading',
  glob: 'Searching',
  grep: 'Searching',
  search: 'Searching',
  write: 'Writing',
  run: 'Running',
  test_run: 'Running tests',
  git: 'Using git',
  render_visual: 'Rendering',
  vision: 'Viewing',
  image: 'Generating image',
  image_models: 'Listing image models',
};

export const RUN_WRITE_TOOLS = new Set([
  'write',
  'overwrite',
  'edit_file',
  'multi_edit',
  'edit_lines',
  'edit_between',
  'insert_at_line',
  'rename',
  'move',
  'copy',
  'delete',
  'apply_patch',
  'undo',
]);

export const RUN_EXEC_TOOLS = new Set([
  'run',
  'git',
  'test_run',
  'typecheck',
  'exec',
  'bash',
  'shell',
  'terminal',
]);

export const RF_PEEK_TOP = 96;
export const RUN_TAIL_STEP_LIMIT = 25;
export const RUN_RIBBON_MAX_ROWS = 2;

export interface ThreadNavigation {
  toFirstTurn: () => void;
  toLatest: () => void;
  toTurn: (turnNumber: number) => void;
}

export interface ThreadProps {
  turns: Turn[];
  streaming: boolean;
  bottomPad?: number;
  onRegenerate: () => void;
  onEditTurn: (turnId: string, content: string) => void;
  onRegenerateFrom: (turnId: string) => void;
  onBranchTurn: (turnId: string) => void;
  onDeleteTurn: (turnId: string) => void;
  onNavigationReady?: (navigation: ThreadNavigation | null) => void;
}

export type PillRowish =
  | { kind: 'activity'; segment: Extract<TurnSegment, { type: 'tool' | 'reasoning' }> }
  | { kind: 'interm'; segment: Extract<TurnSegment, { type: 'text' }> }
  | { kind: 'steer'; segment: Extract<TurnSegment, { type: 'steer' }> }
  | { kind: 'compaction'; segment: Extract<TurnSegment, { type: 'compaction' }> }
  | { kind: 'harness-notif'; id: string; events: TurnHarnessEvent[] };

export type PillPhase =
  | {
      kind: 'step';
      key: string;
      say: { kind: 'text' | 'reasoning'; segment: TurnSegment } | null;
      items: PillRowish[];
    }
  | {
      kind: 'steer';
      key: string;
      segment: Extract<TurnSegment, { type: 'steer' }>;
    }
  | {
      kind: 'harness-notif';
      key: string;
      events: TurnHarnessEvent[];
    };
