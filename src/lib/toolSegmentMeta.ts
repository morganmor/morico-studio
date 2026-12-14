/**
 * Parse-once metadata cache for tool segments.
 *
 * Because completed segments keep a frozen object identity via structural
 * sharing in `useChatController`, keying a `WeakMap` by segment object ensures
 * `JSON.parse(segment.args)`, `TextEncoder.encode(segment.args)`, and
 * `diffStat` run AT MOST ONCE per tool call instead of hundreds of times per
 * animation frame.
 */

import type { TurnSegment } from '../types';
import { diffStat, statFromEditArgs } from './diffStat';
import { camelToSnake, snakeToCamel } from './toolDisplay';

export type ToolSegment = Extract<TurnSegment, { type: 'tool' }>;

export interface ToolSegmentMeta {
  parsedArgs: Record<string, unknown> | null;
  runTarget: string;
  lineStat: { added: number; removed: number } | null;
  payloadBytes: number;
}

const PAYLOAD_ENCODER = new TextEncoder();
const metaCache = new WeakMap<ToolSegment, ToolSegmentMeta>();

function parseToolArgs(raw: string | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function argStr(args: Record<string, unknown> | null, key: string): string {
  if (!args) return '';
  const direct = args[key];
  if (typeof direct === 'string' && direct.trim()) return direct.trim();
  const snake = camelToSnake(key);
  if (snake !== key && typeof args[snake] === 'string' && (args[snake] as string).trim()) {
    return (args[snake] as string).trim();
  }
  const camel = snakeToCamel(key);
  if (camel !== key && typeof args[camel] === 'string' && (args[camel] as string).trim()) {
    return (args[camel] as string).trim();
  }
  return '';
}

export function getToolSegmentMeta(segment: ToolSegment): ToolSegmentMeta {
  const cached = metaCache.get(segment);
  if (cached) return cached;

  const parsedArgs = parseToolArgs(segment.args);
  const runTarget =
    argStr(parsedArgs, 'path') ||
    argStr(parsedArgs, 'target') ||
    argStr(parsedArgs, 'command') ||
    argStr(parsedArgs, 'pattern') ||
    argStr(parsedArgs, 'query') ||
    argStr(parsedArgs, 'url') ||
    argStr(parsedArgs, 'title') ||
    argStr(parsedArgs, 'from') ||
    argStr(parsedArgs, 'to') ||
    argStr(parsedArgs, 'prompt').slice(0, 60) ||
    '';

  let lineStat: { added: number; removed: number } | null = null;
  if (segment.ok !== false) {
    const fromDiff = segment.diffstat ?? (segment.diff ? diffStat(segment.diff) : null);
    if (fromDiff && (fromDiff.added > 0 || fromDiff.removed > 0)) {
      lineStat = fromDiff;
    } else {
      lineStat = statFromEditArgs(segment.toolName, segment.args) ?? fromDiff;
    }
  }

  const payloadBytes =
    segment.payloadBytes !== undefined
      ? segment.payloadBytes
      : segment.args
        ? PAYLOAD_ENCODER.encode(segment.args).length
        : 0;

  const meta: ToolSegmentMeta = { parsedArgs, runTarget, lineStat, payloadBytes };
  metaCache.set(segment, meta);
  return meta;
}

export function resolveToolDisplayTarget(
  segment: ToolSegment,
  workspaceName: string | null,
): string | null {
  const args = getToolSegmentMeta(segment).parsedArgs;
  if (!args) return null;
  const pathVal = argStr(args, 'path');
  switch (segment.toolName) {
    case 'read_full':
    case 'read_all':
    case 'read_file':
    case 'edit_file':
    case 'write':
    case 'overwrite':
    case 'multi_edit':
    case 'edit_lines':
    case 'edit_between':
    case 'insert_at_line':
    case 'delete':
    case 'download':
    case 'vault_restore':
      return pathVal || null;
    case 'rename':
    case 'move':
    case 'copy':
      return argStr(args, 'to') || pathVal || null;
    case 'review_user':
      return argStr(args, 'summary').slice(0, 72) || 'User review';
    case 'mute_eos_blocked':
      return argStr(args, 'target').slice(0, 88) || 'EOS kicked by Mute gate';
    case 'list':
    case 'glob':
      if (!pathVal || pathVal === '.' || pathVal === './') return workspaceName ?? 'workspace root';
      return pathVal;
    case 'grep':
      return argStr(args, 'pattern') || null;
    case 'run':
    case 'git':
      return argStr(args, 'command').split('\n')[0] || null;
    case 'fetch':
      return argStr(args, 'url') || null;
    case 'websearch':
      return argStr(args, 'query') || null;
    case 'goal_create':
      return argStr(args, 'title') || null;
    case 'goal_update':
      return argStr(args, 'goalId') ? `goal ${argStr(args, 'goalId')}` : null;
    case 'todo_delivery': {
      const files = Array.isArray(args.files)
        ? args.files.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
        : [];
      const single = argStr(args, 'file');
      const count = files.length + (single && !files.includes(single) ? 1 : 0);
      const todoId = argStr(args, 'todoId');
      if (count > 1) return `${count} files${todoId ? ` → ${todoId}` : ''}`;
      const first = single || files[0] || '';
      return first ? `${first}${todoId ? ` → ${todoId}` : ''}` : todoId || null;
    }
    default: {
      for (const value of Object.values(args)) {
        if (typeof value === 'string' && value.trim()) return value.slice(0, 60);
      }
      return null;
    }
  }
}
