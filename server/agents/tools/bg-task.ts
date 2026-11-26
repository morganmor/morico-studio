
import type { ChildProcess } from 'node:child_process';
import { statSync } from 'node:fs';
import type { HarnessToolResult, AgentToolContext } from './shared.js';
import { str, num, truncateOutput, resolveWithPermission } from './shared.js';
import { runShellCommand, spawnBackgroundShell, type RunOutcome } from '../exec.js';
import type { SandboxOptions } from '../sandbox.js';
import { killProcessTree } from '../processTree.js';
import { auditToolCall } from '../audit.js';
import { isSneakyWebCommand, sneakyWebRefusal, commandTouchesWebScripts, approveCommand } from './terminal.js';

/**
 * `background` = a long-lived `task_start` shell; `run` = the foreground `run`
 * tool. Both live in the same registry so the PROCESSES panel and the server
 * shutdown hook can see (and kill) everything this process spawned.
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
  output: string;
}

const tasks = new Map<string, BgTask>();
const MAX_TASKS = 10;
const MAX_TASK_OUTPUT = 48_000;

const EXITED_TTL_MS = 30 * 60 * 1000;
const MAX_EXITED_KEPT = 20;
const PANEL_TAIL_CHARS = 1600;
let taskCounter = 0;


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
        await killProcessTree(task.child);
      } finally {
        task.stopping = false;
        if (!task.exited) {
          task.exited = true;
          task.endedBy = endedBy;
          task.output += `\n[${endedBy}]`;
        }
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
  sessionId: string;
  signal?: AbortSignal;
}): TrackedTaskStart {
  const taskId = `task-${++taskCounter}`;
  const child = spawnBackgroundShell(options.command, { cwd: options.cwd });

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
    output: '',
  };

  const cap = (addition: string): void => {
    if (task.output.length >= MAX_TASK_OUTPUT) return;
    task.output += addition;
    if (task.output.length > MAX_TASK_OUTPUT) {
      task.output = `${task.output.slice(0, MAX_TASK_OUTPUT)}\n...(output capped)`;
    }
  };

  child.stdout?.on('data', (chunk: Buffer) => cap(chunk.toString('utf8')));
  child.stderr?.on('data', (chunk: Buffer) => cap(chunk.toString('utf8')));
  child.on('close', (code: number | null) => {
    task.exitCode = code;
    // A stop is in flight: `terminateTask` owns the exited flag and only flips
    // it once the whole tree is gone, so the panel never reports a premature exit.
    if (task.stopping || task.stopPromise) return;
    task.exited = true;
    cap(`\n[process exited with code ${code ?? 'null'}]`);
  });
  child.on('error', (error: Error) => {
    task.exited = true;
    cap(`\n[process error: ${error.message}]`);
  });

  const onAbort = (): void => {
    void terminateTask(task, 'aborted with the run');
  };
  if (options.signal) {
    if (options.signal.aborted) onAbort();
    else options.signal.addEventListener('abort', onAbort, { once: true });
  }

  tasks.set(taskId, task);
  return { taskId, pid: child.pid ?? null };
}

interface RunTracker {
  attach(child: ChildProcess): void;
  finish(): void;
}

/**
 * Register one `run` tool invocation in the same registry as background tasks,
 * so it shows up in the PROCESSES panel (and in the shutdown sweep) while it
 * is alive, and disappears from the running list as soon as it exits.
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
        output: '',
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
    finish() {
      if (!task) return;
      if (task.stopping || task.stopPromise) return;
      task.exited = true;
    },
  };
}

/**
 * Foreground `run` execution with registry tracking. `runTool` and the tests
 * both go through here, so what the panel sees is what actually runs.
 */
export async function runTrackedCommand(
  commandLine: string,
  options: {
    cwd: string;
    cwdLabel: string;
    sessionId?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
    sandbox?: SandboxOptions;
  },
): Promise<RunOutcome> {
  const tracker = trackRunProcess({
    command: commandLine,
    cwdLabel: options.cwdLabel,
    sessionId: options.sessionId,
  });
  try {
    return await runShellCommand(commandLine, {
      cwd: options.cwd,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
      sandbox: options.sandbox,
      onSpawn: (child) => tracker.attach(child),
    });
  } finally {
    tracker.finish();
  }
}

/**
 * Kill every tracked process tree (both `run` and `background`) and wait for
 * it to be gone. Called from the server's SIGINT/SIGTERM handler so a restart
 * never leaves a node/vite process holding port 8787.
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

export async function taskStartTool(args: Record<string, unknown>, ctx: AgentToolContext): Promise<HarnessToolResult> {
  const mode = ctx.terminalMode ?? 'auto';
  if (mode === 'off') {
    return {
      ok: false,
      isError: true,
      text:
        'Terminal execution is turned OFF in the harness settings. Ask the user to enable it ' +
        '(Tools → Terminal: Ask or Auto) if starting background tasks is needed.',
    };
  }

  const rawCommand = str(args, 'command').trim();
  if (!rawCommand) return { ok: false, isError: true, text: 'task_start needs a "command" line.' };

  if (ctx.webAccess === false && isSneakyWebCommand(rawCommand)) {
    return { ok: false, isError: true, errorCode: 'web_access_off', text: sneakyWebRefusal(rawCommand) };
  }

  pruneExited();
  const runningCount = [...tasks.values()].filter((task) => !task.exited).length;
  if (runningCount >= MAX_TASKS) {
    return { ok: false, isError: true, text: `Task limit reached (${MAX_TASKS} running). Stop an existing task first with agent__task_stop.` };
  }

  const cwdRaw = str(args, 'cwd').trim() || '.';
  const resolved = await resolveWithPermission('task_start', cwdRaw, ctx);
  if (!statSync(resolved.absolute).isDirectory()) {
    return { ok: false, isError: true, text: `cwd "${resolved.relative}" is not a directory.` };
  }

  if (ctx.webAccess === false && commandTouchesWebScripts(rawCommand, resolved.absolute)) {
    return { ok: false, isError: true, errorCode: 'web_access_off', text: sneakyWebRefusal(rawCommand) };
  }

  const approved = await approveCommand('task_start', rawCommand, resolved.absolute, false, ctx);
  if (!approved) {
    return {
      ok: false,
      isError: true,
      errorCode: 'approval_denied',
      text: `The user did not approve starting background task "${rawCommand}".`,
    };
  }

  const { taskId, pid } = startTrackedTask({
    command: rawCommand,
    cwd: resolved.absolute,
    cwdLabel: resolved.relative,
    sessionId: ctx.sessionId ?? 'default',
    signal: ctx.signal,
  });

  auditToolCall({
    session: ctx.sessionId ?? 'default',
    tool: 'task_start',
    ok: true,
    durationMs: 0,
    args: `${rawCommand} · pid=${pid ?? 'unknown'}`,
  });

  return {
    ok: true,
    isError: false,
    text:
      `Background task started: ${taskId}\n` +
      `  command: ${rawCommand}\n` +
      `  cwd: ${resolved.relative}\n` +
      `  pid: ${pid ?? 'unknown'}\n\n` +
      `Poll output with agent__task_output { taskId: "${taskId}" }.\n` +
      `Stop with agent__task_stop { taskId: "${taskId}" }.`,
  };
}

export async function taskOutputTool(args: Record<string, unknown>, ctx: AgentToolContext): Promise<HarnessToolResult> {
  const taskId = str(args, 'taskId').trim();
  if (!taskId) return { ok: false, isError: true, text: 'task_output needs a "taskId".' };

  const task = tasks.get(taskId);
  if (!task) {
    return { ok: false, isError: true, text: `No background task with id "${taskId}". Running tasks: ${runningIds()}.` };
  }
  if (!ownsTask(task, ctx.sessionId)) {
    return { ok: false, isError: true, text: `Task "${taskId}" belongs to another session — it is not yours to read.` };
  }

  const waitMs = Math.min(Math.max(num(args, 'waitMs') ?? 0, 0), 30_000);
  if (waitMs > 0 && !task.exited) {
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  }

  const elapsed = Math.round((Date.now() - task.startedAt) / 100) / 10;
  const status = task.exited ? `exited (code ${task.exitCode ?? 'null'}${task.endedBy ? ` · ${task.endedBy}` : ''})` : 'running';
  const header = `${taskId} — ${status} — ${elapsed}s elapsed — pid ${task.child.pid ?? 'n/a'}`;

  return {
    ok: true,
    isError: false,
    text: truncateOutput(`${header}\n${task.output || '(no output yet)'}`),
  };
}

export async function taskStopTool(args: Record<string, unknown>, ctx: AgentToolContext): Promise<HarnessToolResult> {
  const taskId = str(args, 'taskId').trim();
  if (!taskId) return { ok: false, isError: true, text: 'task_stop needs a "taskId".' };

  const task = tasks.get(taskId);
  if (!task) {
    return { ok: false, isError: true, text: `No background task with id "${taskId}". Running tasks: ${runningIds()}.` };
  }
  if (!ownsTask(task, ctx.sessionId)) {
    return { ok: false, isError: true, text: `Task "${taskId}" belongs to another session — it is not yours to stop.` };
  }

  await terminateTask(task, 'stopped by agent (task_stop)');

  auditToolCall({
    session: ctx.sessionId ?? 'default',
    tool: 'task_stop',
    ok: true,
    durationMs: 0,
    args: `${taskId} · ${task.command}`,
  });

  const elapsed = Math.round((Date.now() - task.startedAt) / 100) / 10;
  return {
    ok: true,
    isError: false,
    text: `Stopped ${taskId} (${task.command}, ran for ${elapsed}s).`,
  };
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
  sessionId?: string,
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
    .sort((a, b) => a.startedAt - b.startedAt)
    .map((task) => ({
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
      tail: task.output.slice(-PANEL_TAIL_CHARS),
      outputBytes: task.output.length,
    }));
}


export async function stopBgTaskAsUser(
  taskId: string,
  sessionId?: string,
): Promise<{ ok: boolean; error?: string }> {
  const task = tasks.get(taskId);
  if (!task) return { ok: false, error: `No background task with id "${taskId}".` };
  // The panel is the human's kill switch: a process started from another chat
  // still holds a port on this machine, so it must be stoppable from here.
  if (!task.exited) {
    await terminateTask(task, 'stopped via process panel');
    auditToolCall({
      session: sessionId ?? 'default',
      tool: 'task_stop_panel',
      ok: true,
      durationMs: 0,
      args: `${taskId} · ${task.command}`,
    });
  }
  return { ok: true };
}
