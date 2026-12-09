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
  'run',
  'exec',
  'task_start',
  'task_stop',
  'task_output',
]);

export const READONLY_GIT = new Set([
  'status',
  'diff',
  'log',
  'show',
  'blame',
  'rev-parse',
  'ls-files',
  'describe',
  'shortlog',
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

function gitSubcommand(args: Record<string, unknown>): string {
  const rawSub = typeof args.subcommand === 'string' ? args.subcommand : '';
  const rawCmd = typeof args.command === 'string' ? args.command : '';
  const raw = rawSub || rawCmd;
  return raw.trim().toLowerCase().split(/\s+/)[0] ?? '';
}

function stripPatchPath(raw: string): string {
  const withoutTab = raw.split('\t')[0]?.trim() ?? '';
  if (!withoutTab || withoutTab === '/dev/null') return '';
  return withoutTab.replace(/^[ab]\//, '');
}

const FORCE_BLOCKED_EXECUTION_TOOLS = new Set(['run', 'exec', 'task_start']);

function isMutatingToolAction(name: string, args: Record<string, unknown>, includeReadOnlyTaskTools = true): string | null {
  if (FILE_MUTATION_TOOLS.has(name)) return 'it writes or modifies files';
  if (includeReadOnlyTaskTools ? EXECUTION_TOOLS.has(name) : FORCE_BLOCKED_EXECUTION_TOOLS.has(name)) {
    return 'it runs commands or mutates runtime state';
  }

  if (name === 'git') {
    const sub = gitSubcommand(args);
    if (!READONLY_GIT.has(sub)) {
      return `it runs a mutating git command (${sub || 'unknown'})`;
    }
    return null;
  }

  if (name === 'lint') {
    if (args.fix === true || args.fix === 'true') {
      return 'it rewrites files via lint --fix';
    }
    return null;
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

  if (name === 'lint') {
    const rawPaths = Array.isArray(args.paths)
      ? args.paths.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
      : [];
    const cwd = str(args, 'cwd').trim();
    for (const entry of rawPaths) {
      const combined = cwd && !path.isAbsolute(entry) ? path.join(cwd, entry) : entry;
      pushUniqueTarget(targets, root, combined);
    }
    return {
      isMutation: true,
      reason,
      targets,
      opaqueMutation: rawPaths.length === 0 || targets.some((t) => t.relative === '.' || t.relative === ''),
    };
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
    name === 'git' ||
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
  forcedEntries: Array<{ todoId: string; todoText: string; expectedFile: string }>,
): string | null {
  if (forcedEntries.length === 0) return null;

  const descriptor = describeToolMutation(name, args, root, { includeReadOnlyTaskTools: false });
  if (!descriptor.isMutation) return null;

  // Read-only / inspection dry runs never write to disk, except still reject if user wants strict write gate:
  // wait: dry_run=true does not write, but checking target paths on write tools keeps behavior predictable.
  const allowedFiles = forcedEntries.map((entry) => entry.expectedFile);
  const forcedList = forcedEntries
    .map((entry) => `- "${entry.expectedFile}" (todo ${entry.todoId}: ${entry.todoText})`)
    .join('\n');

  if (descriptor.opaqueMutation) {
    return [
      `FORCE TODO LOCK ACTIVE — agent__${name} was rejected (${descriptor.reason}).`,
      'A "Force this Todo" write lock is active on this session. All write/edit/mutation tools are restricted strictly to:',
      forcedList,
      'Read tools remain available as normal. Use direct file edit/write tools targeting only the required file above.',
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
    'This session has "Force this Todo" enabled. All edit and write tools ONLY accept the forced file:',
    forcedList,
    'Read tools remain usable as normal. Nothing was written or modified.',
  ].join('\n');
}
