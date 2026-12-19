
import type { ChildProcess } from 'node:child_process';
import type { ShellKind } from '../../../shared/shellConfig.js';
import type { AgentToolContext } from './shared.js';
import { runShellCommand, spawnBackgroundShell, type RunOutcome } from '../exec.js';
import type { SandboxOptions } from '../sandbox.js';
import { killProcessTree } from '../processTree.js';
import { auditToolCall } from '../audit.js';
import { beginTerminalTreeFreeze, endTerminalTreeFreeze } from '../treeIndex.js';
import {
  SHELL_OUTPUT_MAX_CHARS,
  ShellOutputCapture,
  formatShellTruncationNote,
  type ShellOutputSnapshot,
} from '../shellOutputLog.js';

/**
 * Shared process registry. `background` = a `shell_background` shell;
 * `run` = the blocking `shell_run` tool. Both live here so the PROCESSES
 * panel and the server shutdown hook can see (and kill) everything this
 * process spawned. There are NO agent-side task_* tools anymore — starting
 * happens only through shell_run / shell_background, stopping is user-only
 * (Processes panel) plus the shutdown sweep.
 */
export type TrackedProcessKind = 'run' | 'background';

interface BgTask {
  id: string;
  kind: TrackedProcessKind;
  
  sessionId: string;
  child: ChildProcess;
  command: string;
  cwd: string;
  startedAt: number;
  exited: boolean;
  exitCode: number | null;
  
  stopping: boolean;
  stopPromise: Promise<void> | null;
  
  endedBy?: string;
  capture: ShellOutputCapture | null;
  runSnapshot?: ShellOutputSnapshot;
  statusNote?: string;
}

const tasks = new Map<string, BgTask>();

const EXITED_TTL_MS = 30 * 60 * 1000;
const MAX_EXITED_KEPT = 20;
const PANEL_TAIL_CHARS = 1600;
let taskCounter = 0;

function taskSnapshot(task: BgTask): ShellOutputSnapshot | null {
  return task.capture?.snapshot() ?? task.runSnapshot ?? null;
}

function formatTaskOutput(task: BgTask): string {
  const snap = taskSnapshot(task);
  const parts: string[] = [];
  if (snap?.preview) parts.push(snap.preview);
  if (task.statusNote) parts.push(task.statusNote);
  const body = parts.join('\n');
  const note = snap ? formatShellTruncationNote(snap, { running: !task.exited }) : '';
  return note ? `${body}${note}` : body;
}


function ownsTask(task: BgTask, sessionId: string | undefined): boolean {
  return !task.sessionId || task.sessionId === 'default' || !sessionId || task.sessionId === sessionId;
}


function pruneExited(): void {
  const now = Date.now();
  const exited = [...tasks.entries()].filter(([, task]) => task.exited).sort((a, b) => a[1].startedAt - b[1].startedAt);
  const drop = new Set<string>();
  for (const [id, task] of exited) {
    if (now - task.startedAt >= EXITED_TTL_MS) drop.add(id);
  }
  const survivors = exited.filter(([id]) => !drop.has(id));
  for (let i = 0; i < survivors.length - MAX_EXITED_KEPT; i += 1) drop.add(survivors[i][0]);
  for (const id of drop) tasks.delete(id);
}


function runningIds(): string {
  return [...tasks.values()].filter((task) => !task.exited).map((task) => task.id).join(', ') || 'none';
}


export interface TrackedTaskStart {
  taskId: string;
  pid: number | null;
}


/**
 * Terminate the task's whole process tree and only then mark it exited.
 * Killing just the shell wrapper (cmd.exe on Windows) leaves the real server
 * (node.exe, vite, pnpm) listening — the child must be reaped first.
 */
async function terminateTask(task: BgTask, endedBy: string): Promise<void> {
  if (task.exited) return;
  if (!task.stopPromise) {
    task.stopping = true;
    task.stopPromise = (async () => {
      try {
        task.child.stdout?.resume();
        task.child.stderr?.resume();
        await killProcessTree(task.child);
      } finally {
        task.stopping = false;
        if (!task.exited) {
          task.endedBy = endedBy;
          task.statusNote = task.statusNote ? `${task.statusNote}\n[${endedBy}]` : `[${endedBy}]`;
        }
        await task.capture?.close();
        task.exited = true;
        task.stopPromise = null;
      }
    })();
  }
  await task.stopPromise;
}


export function startTrackedTask(options: {
  command: string;
  cwd: string;
  cwdLabel: string;
  workspaceRoot?: string;
  maxOutputChars?: number;
  sessionId: string;
  shell?: ShellKind;
  signal?: AbortSignal;
}): TrackedTaskStart {
  pruneExited();
  const taskId = `task-${++taskCounter}`;
  const child = spawnBackgroundShell(options.command, { cwd: options.cwd, shell: options.shell });

  const capture = new ShellOutputCapture({
    maxChars: options.maxOutputChars ?? SHELL_OUTPUT_MAX_CHARS,
    overflowLog: {
      workspaceRoot: options.workspaceRoot ?? options.cwd,
      command: options.command,
    },
    onPause: () => {
      child.stdout?.pause();
      child.stderr?.pause();
    },
    onResume: () => {
      child.stdout?.resume();
      child.stderr?.resume();
    },
  });

  const task: BgTask = {
    id: taskId,
    kind: 'background',
    sessionId: options.sessionId,
    child,
    command: options.command,
    cwd: options.cwdLabel,
    startedAt: Date.now(),
    exited: false,
    exitCode: null,
    stopping: false,
    stopPromise: null,
    capture,
  };

  child.stdout?.on('data', (chunk: Buffer) => capture.append('stdout', chunk));
  child.stderr?.on('data', (chunk: Buffer) => capture.append('stderr', chunk));
  child.on('close', (code: number | null) => {
    task.exitCode = code;
    // A stop is in flight: `terminateTask` owns the exited flag and only flips
    // it once the whole tree is gone, so the panel never reports a premature exit.
    if (task.stopping || task.stopPromise) {
      void capture.close();
      return;
    }
    void capture.close();
    task.exited = true;
  });
  child.on('error', (error: Error) => {
    task.statusNote = `[process error: ${error.message}]`;
    void capture.close();
    task.exited = true;
  });

  tasks.set(taskId, task);
  return { taskId, pid: child.pid ?? null };
}

interface RunTracker {
  attach(child: ChildProcess): void;
  updateOutput(snapshot: ShellOutputSnapshot): void;
  finish(): void;
}

/**
 * Register one blocking `shell_run` invocation in the same registry as
 * background shells, so it shows up in the PROCESSES panel (and in the
 * shutdown sweep) while it is alive, and disappears from the running list
 * as soon as it exits.
 */
function trackRunProcess(options: {
  command: string;
  cwdLabel: string;
  sessionId?: string;
}): RunTracker {
  const id = `run-${++taskCounter}`;
  let task: BgTask | null = null;

  return {
    attach(child) {
      if (task) return;
      const entry: BgTask = {
        id,
        kind: 'run',
        sessionId: options.sessionId ?? 'default',
        child,
        command: options.command,
        cwd: options.cwdLabel,
        startedAt: Date.now(),
        exited: false,
        exitCode: null,
        stopping: false,
        stopPromise: null,
        capture: null,
      };
      task = entry;
      const settle = (code: number | null): void => {
        entry.exitCode = code;
        // A stop is in flight: `terminateTask` flips `exited` once the tree is gone.
        if (entry.stopping || entry.stopPromise) return;
        entry.exited = true;
      };
      child.on('close', (code: number | null) => settle(code));
      child.on('error', () => settle(entry.exitCode));
      pruneExited();
      tasks.set(id, entry);
    },
    updateOutput(snapshot) {
      if (task) task.runSnapshot = snapshot;
    },
    finish() {
      if (!task) return;
      if (task.stopping || task.stopPromise) return;
      task.exited = true;
    },
  };
}

/**
 * Blocking `shell_run` execution with registry tracking. The shell tool and
 * the tests both go through here, so what the panel sees is what actually runs.
 */
export async function runTrackedCommand(
  commandLine: string,
  options: {
    cwd: string;
    cwdLabel: string;
    workspaceRoot?: string;
    maxOutputChars?: number;
    sessionId?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
    sandbox?: SandboxOptions;
    shell?: ShellKind;
  },
): Promise<RunOutcome> {
  const tracker = trackRunProcess({
    command: commandLine,
    cwdLabel: options.cwdLabel,
    sessionId: options.sessionId,
  });
  const workspaceRoot = options.workspaceRoot ?? options.sandbox?.workspaceRoot ?? options.cwd;
  beginTerminalTreeFreeze();
  try {
    return await runShellCommand(commandLine, {
      cwd: options.cwd,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
      sandbox: options.sandbox,
      shell: options.shell,
      onSpawn: (child) => tracker.attach(child),
      overflowLog: {
        workspaceRoot,
        ...(options.maxOutputChars !== undefined ? { maxChars: options.maxOutputChars } : {}),
      },
      onOutput: (snapshot) => tracker.updateOutput(snapshot),
    });
  } finally {
    tracker.finish();
    endTerminalTreeFreeze();
  }
}

/** Read-only view handed to `shell_wait` — observe without the ability to kill. */
export interface TrackedTaskView {
  id: string;
  exited: boolean;
  exitCode: number | null;
  endedBy?: string;
  startedAt: number;
  pid: number | null;
  owns(sessionId: string | undefined): boolean;
  tailOutput(): string;
  flushLog(): Promise<void>;
  outputSnapshot(): ShellOutputSnapshot | null;
}

export function getTrackedTask(taskId: string): TrackedTaskView | null {
  const task = tasks.get(taskId);
  if (!task) return null;
  return {
    id: task.id,
    get exited() {
      return task.exited;
    },
    get exitCode() {
      return task.exitCode;
    },
    get endedBy() {
      return task.endedBy;
    },
    startedAt: task.startedAt,
    get pid() {
      return task.child.pid ?? null;
    },
    owns: (sessionId) => ownsTask(task, sessionId),
    tailOutput: () => formatTaskOutput(task),
    flushLog: async () => {
      await task.capture?.flush();
    },
    outputSnapshot: () => taskSnapshot(task),
  };
}

export function countRunningTrackedTasks(): number {
  return [...tasks.values()].filter((task) => !task.exited).length;
}

export function runningTrackedTaskIds(): string {
  return runningIds();
}

export function latestOwnRunningTaskId(sessionId: string | undefined): string | null {
  pruneExited();
  let best: BgTask | null = null;
  for (const task of tasks.values()) {
    if (task.exited) continue;
    if (!ownsTask(task, sessionId)) continue;
    if (!best || task.startedAt > best.startedAt) best = task;
  }
  return best?.id ?? null;
}

/**
 * Kill every tracked process tree (both blocking shells and background
 * shells) and wait for it to be gone. Called from the server's SIGINT/SIGTERM
 * handler so a restart never leaves a node/vite process holding port 8787.
 */
export async function stopAllTrackedProcesses(reason = 'stopped with the server shutdown'): Promise<number> {
  const active = [...tasks.values()].filter((task) => !task.exited);
  await Promise.all(
    active.map((task) => terminateTask(task, reason).catch(() => undefined)),
  );
  return active.length;
}

/** Best-effort synchronous sweep for the `exit` hook, where awaiting is impossible. */
export function killTrackedProcessesSync(): void {
  for (const task of tasks.values()) {
    if (task.exited) continue;
    try {
      task.child.kill('SIGKILL');
    } catch {
      // already gone
    }
  }
}


export interface BgTaskDto {
  id: string;
  kind: TrackedProcessKind;
  sessionId: string;
  /** False for a process owned by another chat session (shown, still stoppable). */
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


export interface ListBgTasksOptions {
  /**
   * Also return processes that are still running in other sessions. Without
   * this, opening a new chat shows "0 running" while a dev server from another
   * chat still holds its port.
   */
  includeOtherRunning?: boolean;
}

export function listBgTasks(
  sessionId: string | undefined,
  options: ListBgTasksOptions = {},
): BgTaskDto[] {
  pruneExited();
  const now = Date.now();
  const includeOtherRunning = options.includeOtherRunning === true;
  return [...tasks.values()]
    .filter((task) => {
      if (!sessionId || task.sessionId === sessionId) return true;
      return includeOtherRunning && !task.exited;
    })
    .sort((a, b) => b.startedAt - a.startedAt || b.id.localeCompare(a.id, undefined, { numeric: true }))
    .map((task) => {
      const snap = taskSnapshot(task);
      const preview = [snap?.preview, task.statusNote].filter(Boolean).join('\n');
      return {
        id: task.id,
        kind: task.kind,
        sessionId: task.sessionId,
        inCurrentSession: !sessionId || task.sessionId === sessionId,
        command: task.command,
        cwd: task.cwd,
        pid: task.child.pid ?? null,
        running: !task.exited,
        exitCode: task.exitCode,
        ...(task.endedBy ? { endedBy: task.endedBy } : {}),
        startedAt: task.startedAt,
        elapsedSec: Math.round((now - task.startedAt) / 100) / 10,
        tail: preview.slice(-PANEL_TAIL_CHARS),
        outputBytes: snap?.totalBytes ?? 0,
        ...(snap?.logFileName ? { logFile: snap.logFileName } : {}),
      };
    });
}


export async function stopBgTaskAsUser(
  taskId: string,
  sessionId?: string,
  _ctx?: AgentToolContext,
): Promise<{ ok: boolean; error?: string }> {
  const task = tasks.get(taskId);
  if (!task) return { ok: false, error: `No background task with id "${taskId}".` };
  // The panel is the human's kill switch: a process started from another chat
  // still holds a port on this machine, so it must be stoppable from here.
  if (!task.exited) {
    await terminateTask(task, 'stopped via process panel');
    auditToolCall({
      session: sessionId ?? 'default',
      tool: 'shell_stop_panel',
      ok: true,
      durationMs: 0,
      args: `${taskId} · ${task.command}`,
    });
  }
  return { ok: true };
}
