import { spawn, type ChildProcess } from 'node:child_process';

/**
 * Children spawned as their own process-group leader (POSIX) or through a
 * shell wrapper (Windows) have descendants that survive a plain
 * `child.kill()`. Track the roots we know we can group-kill.
 */
const treeRoots = new WeakSet<ChildProcess>();

const WIN_TASKKILL_TIMEOUT_MS = 15_000;
const WIN_EXIT_TIMEOUT_MS = 5_000;
const POSIX_GRACE_MS = 2_000;

export function markProcessTreeRoot(child: ChildProcess): void {
  treeRoots.add(child);
}

/** Resolves true once the direct child is gone, false if it is still alive after `timeoutMs`. */
function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const done = (value: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.removeListener('exit', onExit);
      resolve(value);
    };
    const onExit = (): void => done(true);
    const timer = setTimeout(() => done(false), timeoutMs);
    child.once('exit', onExit);
  });
}

/**
 * `taskkill /PID <pid> /T /F` kills the process AND every descendant. Resolves
 * true when taskkill reported success, false when it could not run or the PID
 * was already gone (exit code 128) — callers then fall back to `child.kill`.
 */
function taskkillTree(pid: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const done = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    const timer = setTimeout(() => done(false), WIN_TASKKILL_TIMEOUT_MS);
    let killer: ChildProcess;
    try {
      killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        shell: false,
        stdio: 'ignore',
      });
    } catch {
      done(false);
      return;
    }
    killer.on('error', () => done(false));
    killer.on('close', (code) => done(code === 0));
  });
}

/**
 * Terminate an entire process tree and wait until it is actually gone.
 *
 * - Windows: `taskkill /PID <pid> /T /F` (awaited), falling back to
 *   `child.kill('SIGKILL')` when the PID no longer exists.
 * - POSIX: signal the whole process group (`-pid`) with SIGTERM, then SIGKILL
 *   after a short grace period; children spawned for a background shell are
 *   marked as tree roots so their group can be signalled.
 */
export async function killProcessTree(
  child: ChildProcess,
  options: { graceMs?: number } = {},
): Promise<void> {
  const pid = child.pid;
  if (pid === undefined) {
    try {
      child.kill('SIGKILL');
    } catch {
      // already gone
    }
    return;
  }

  if (process.platform === 'win32') {
    const killed = await taskkillTree(pid);
    if (!killed) {
      // PID already reaped (taskkill 128) or taskkill unavailable.
      try {
        child.kill('SIGKILL');
      } catch {
        // already gone
      }
    }
    await waitForExit(child, WIN_EXIT_TIMEOUT_MS);
    return;
  }

  const graceMs = options.graceMs ?? POSIX_GRACE_MS;
  if (treeRoots.has(child)) {
    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      try {
        child.kill('SIGTERM');
      } catch {
        // already gone
      }
    }
    const exited = await waitForExit(child, graceMs);
    if (!exited) {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        // already gone
      }
    }
    // Reap any grandchild that ignored SIGTERM but is still in the group.
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // group already empty
    }
    return;
  }

  try {
    child.kill('SIGTERM');
  } catch {
    return;
  }
  const exited = await waitForExit(child, graceMs);
  if (!exited) {
    try {
      child.kill('SIGKILL');
    } catch {
      // already gone
    }
  }
}
