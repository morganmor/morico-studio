import path from 'node:path';

import { matchesExpectedFile, normalizeFilePathForMatch } from '../../shared/todoContract.js';
import { isInsideRoot } from './workspace.js';
import { normalizeHarnessPath } from './harness-state.js';
import { resolveAddonsSrcTarget, str } from './tools/shared.js';
import { parsePatch } from './tools/patch.js';

export const FILE_MUTATION_TOOLS = new Set([
  'edit_file',
  'multi_edit',
  'edit_lines',
  'edit_between',
  'insert_at_line',
  'write',
  'overwrite',
  'apply_patch',
  'rename',
  'move',
  'copy',
  'delete',
  'download',
  'vault_restore',
  'undo',
  'browser_save_page',
  'browser_save_images',
  'browser_download',
]);

export const EXECUTION_TOOLS = new Set([
  'shell_run',
  'shell_background',
]);

export const READONLY_ADDON_ACTIONS = new Set(['list', 'read', 'get']);

export interface MutationTarget {
  raw: string;
  relative: string;
  absolute: string;
}

export interface ToolMutationDescriptor {
  isMutation: boolean;
  reason?: string;
  targets: MutationTarget[];
  /** True when the tool mutates files without verifiable explicit target path(s). */
  opaqueMutation: boolean;
}

function toPosix(value: string): string {
  return value.split('\\').join('/');
}

function samePath(left: string, right: string): boolean {
  const a = normalizeHarnessPath(left);
  const b = normalizeHarnessPath(right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function resolveMutationTarget(root: string | null, raw: string): MutationTarget | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const addons = resolveAddonsSrcTarget(trimmed);
  if (addons) {
    return { raw: trimmed, relative: toPosix(addons.relative), absolute: addons.absolute };
  }
  if (!root) {
    const normalized = normalizeFilePathForMatch(trimmed);
    return { raw: trimmed, relative: normalized, absolute: trimmed };
  }
  const absolute = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(root, trimmed);
  const relative = isInsideRoot(absolute, root)
    ? toPosix(path.relative(root, absolute))
    : toPosix(trimmed);
  return { raw: trimmed, relative, absolute };
}

function pushUniqueTarget(out: MutationTarget[], root: string | null, raw: string): void {
  const resolved = resolveMutationTarget(root, raw);
  if (!resolved) return;
  if (out.some((entry) => samePath(entry.relative, resolved.relative))) return;
  out.push(resolved);
}

function stripPatchPath(raw: string): string {
  const withoutTab = raw.split('\t')[0]?.trim() ?? '';
  if (!withoutTab || withoutTab === '/dev/null') return '';
  return withoutTab.replace(/^[ab]\//, '');
}

// Shell tools are NOT hard-blocked under a Force-Todo lock; instead, pipeline.ts
// routes them through a mandatory user Accept/Decline operator gate.
export const FORCE_GATED_SHELL_TOOLS = new Set(['shell_run', 'shell_background', 'shell_wait']);

export function isForceGatedShellTool(name: string): boolean {
  return FORCE_GATED_SHELL_TOOLS.has(name);
}

const FORCE_BLOCKED_EXECUTION_TOOLS = new Set<string>();

function isMutatingToolAction(name: string, args: Record<string, unknown>, includeReadOnlyTaskTools = true): string | null {
  if (FILE_MUTATION_TOOLS.has(name)) return 'it writes or modifies files';
  if (includeReadOnlyTaskTools ? EXECUTION_TOOLS.has(name) : FORCE_BLOCKED_EXECUTION_TOOLS.has(name)) {
    return 'it runs commands or mutates runtime state';
  }

  if (name === 'addon_manage' || name === 'moriko_customize') {
    const action = str(args, 'action').trim().toLowerCase();
    if (!READONLY_ADDON_ACTIONS.has(action)) {
      return `it writes addon files (${action || 'unknown'})`;
    }
    return null;
  }

  return null;
}

/**
 * Canonical mutation classifier + target-path extractor shared across plan-mode,
 * pipeline gates, harness supervision, and real-time Force-Todo enforcement.
 */
export function describeToolMutation(
  name: string,
  args: Record<string, unknown>,
  root: string | null,
  options: { includeReadOnlyTaskTools?: boolean } = {},
): ToolMutationDescriptor {
  const reason = isMutatingToolAction(name, args, options.includeReadOnlyTaskTools ?? true);
  if (!reason) {
    return { isMutation: false, targets: [], opaqueMutation: false };
  }

  const targets: MutationTarget[] = [];

  if (name === 'apply_patch') {
    const patch = str(args, 'patch');
    const parsed = parsePatch(patch);
    for (const file of parsed.files) {
      const nextPath = stripPatchPath(file.newPath);
      const prevPath = stripPatchPath(file.oldPath);
      if (nextPath) pushUniqueTarget(targets, root, nextPath);
      if (prevPath && prevPath !== nextPath) {
        pushUniqueTarget(targets, root, prevPath);
      }
    }
    return {
      isMutation: true,
      reason,
      targets,
      opaqueMutation: parsed.errors.length > 0 || targets.length === 0,
    };
  }

  if (name === 'move') {
    pushUniqueTarget(targets, root, str(args, 'from'));
    pushUniqueTarget(targets, root, str(args, 'to'));
    return { isMutation: true, reason, targets, opaqueMutation: targets.length === 0 };
  }

  if (name === 'copy') {
    // Only the destination is written; the source file is read-only.
    pushUniqueTarget(targets, root, str(args, 'to'));
    return { isMutation: true, reason, targets, opaqueMutation: targets.length === 0 };
  }

  if (name === 'rename') {
    const rawPath = str(args, 'path');
    pushUniqueTarget(targets, root, rawPath);
    const newName = str(args, 'name').trim();
    if (rawPath && newName) {
      const normalized = rawPath.replace(/\\/g, '/');
      const parent = normalized.includes('/') ? normalized.slice(0, normalized.lastIndexOf('/')) : '';
      pushUniqueTarget(targets, root, parent ? `${parent}/${newName}` : newName);
    }
    return { isMutation: true, reason, targets, opaqueMutation: targets.length === 0 };
  }

  if (name === 'vault_restore') {
    const to = str(args, 'to').trim();
    if (to) pushUniqueTarget(targets, root, to);
    return { isMutation: true, reason, targets, opaqueMutation: targets.length === 0 };
  }

  if (
    name === 'undo' ||
    name === 'addon_manage' ||
    name === 'moriko_customize' ||
    EXECUTION_TOOLS.has(name)
  ) {
    return { isMutation: true, reason, targets, opaqueMutation: true };
  }

  if (name === 'browser_save_page' || name === 'browser_save_images' || name === 'browser_download') {
    const p = str(args, 'path') || str(args, 'outDir') || str(args, 'dest');
    if (p) pushUniqueTarget(targets, root, p);
    return { isMutation: true, reason, targets, opaqueMutation: targets.length === 0 };
  }

  const rawPath = str(args, 'path');
  if (rawPath) pushUniqueTarget(targets, root, rawPath);
  return { isMutation: true, reason, targets, opaqueMutation: targets.length === 0 };
}

export function mutationReasonForPlanMode(name: string, args: Record<string, unknown>): string | null {
  return isMutatingToolAction(name, args);
}

/**
 * Evaluate real-time Force-Todo file write/edit lock.
 * Read tools pass unconditionally; every file edit/write/mutation tool must target
 * an active forced file name (exact match via matchesExpectedFile).
 */
export function evaluateForceTodoLock(
  name: string,
  args: Record<string, unknown>,
  root: string | null,
  forcedEntries: Array<{ todoId: string; todoText: string; expectedFile: string; scopeFiles?: string[] }>,
): string | null {
  if (forcedEntries.length === 0) return null;

  const descriptor = describeToolMutation(name, args, root, { includeReadOnlyTaskTools: false });
  if (!descriptor.isMutation) return null;

  // Each lock allows its locked file plus the user-approved scope files.
  const allowedFiles = forcedEntries.flatMap((entry) => [entry.expectedFile, ...(entry.scopeFiles ?? [])]);
  const forcedList = forcedEntries
    .map((entry) => {
      const scope = entry.scopeFiles ?? [];
      return scope.length > 0
        ? `- "${entry.expectedFile}" (todo ${entry.todoId}: ${entry.todoText})\n  approved scope: ${scope.join(', ')}`
        : `- "${entry.expectedFile}" (todo ${entry.todoId}: ${entry.todoText})`;
    })
    .join('\n');

  if (descriptor.opaqueMutation) {
    return [
      `FORCE TODO LOCK ACTIVE — agent__${name} was rejected (${descriptor.reason}).`,
      'A "Force this Todo" write lock is active on this session. All write/edit/mutation tools are restricted strictly to:',
      forcedList,
      'Read tools remain available as normal. Use direct file edit/write tools targeting only the files above.',
      'If the todo genuinely needs another file, request it with agent__todo_scope_add { "todo_id", "file" } — the user must Accept/Decline.',
    ].join('\n');
  }

  const disallowed = descriptor.targets.filter(
    (target) =>
      !allowedFiles.some(
        (expected) =>
          matchesExpectedFile(target.relative, expected) ||
          matchesExpectedFile(target.raw, expected),
      ),
  );

  if (disallowed.length === 0) return null;

  const badList = disallowed.map((target) => `"${target.relative || target.raw}"`).join(', ');
  return [
    `FORCE TODO LOCK ACTIVE — agent__${name} rejected target file(s): ${badList}.`,
    'This session has "Force this Todo" enabled. All edit and write tools ONLY accept the forced file(s) and their approved scope:',
    forcedList,
    'Read tools remain usable as normal. Nothing was written or modified.',
    'If the todo genuinely needs another file, request it with agent__todo_scope_add { "todo_id", "file" } — the user must Accept/Decline.',
  ].join('\n');
}
