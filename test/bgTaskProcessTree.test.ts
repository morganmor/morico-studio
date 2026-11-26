import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  listBgTasks,
  runTrackedCommand,
  startTrackedTask,
  stopBgTaskAsUser,
} from '../server/agents/tools/bg-task.js';

const SESSION = 'process-tree-test';

const LEAF_SOURCE = `
const http = require('node:http');
const port = Number(process.argv[2]);
const server = http.createServer((_req, res) => res.end('ok'));
server.listen(port, '127.0.0.1', () => console.log('LEAF_LISTENING ' + port));
setInterval(() => {}, 1000);
`;

const MIDDLE_SOURCE = `
const { spawn } = require('node:child_process');
const path = require('node:path');
const leaf = spawn(process.execPath, [path.join(__dirname, 'leaf.cjs'), process.argv[2]], {
  stdio: 'inherit',
});
console.log('LEAF_PID ' + leaf.pid);
setInterval(() => {}, 1000);
`;

function quote(value: string): string {
  if (process.platform === 'win32') return `"${value.replace(/"/g, '""')}"`;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** `cmd /d /s /c` strips one outer quote pair, so the whole line must be wrapped. */
function shellCommand(parts: string[]): string {
  const joined = parts.map(quote).join(' ');
  return process.platform === 'win32' ? `"${joined}"` : joined;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function canConnect(port: number, timeoutMs = 1_000): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port });
    let settled = false;
    const done = (value: boolean): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
    socket.once('timeout', () => done(false));
  });
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    promise,
    sleep(ms).then(() => {
      throw new Error(`${label} did not settle within ${ms}ms`);
    }),
  ]);
}

async function waitFor(condition: () => boolean | Promise<boolean>, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return true;
    await sleep(100);
  }
  return condition();
}

async function bindPort(port: number): Promise<void> {
  const deadline = Date.now() + 3_000;
  for (;;) {
    try {
      await new Promise<void>((resolve, reject) => {
        const server = createServer();
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => server.close(() => resolve()));
      });
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE' || Date.now() > deadline) {
        throw error;
      }
      await sleep(100);
    }
  }
}

test('stopping a background task kills the whole tree and frees the port', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'moriko-proc-tree-'));
  const port = await freePort();
  let taskId: string | null = null;

  try {
    writeFileSync(path.join(dir, 'leaf.cjs'), LEAF_SOURCE, 'utf8');
    writeFileSync(path.join(dir, 'middle.cjs'), MIDDLE_SOURCE, 'utf8');

    // shell (cmd.exe / sh) -> node (middle) -> node (leaf, holds the port)
    const command = shellCommand([process.execPath, path.join(dir, 'middle.cjs'), String(port)]);
    const started = startTrackedTask({
      command,
      cwd: dir,
      cwdLabel: dir,
      sessionId: SESSION,
    });
    taskId = started.taskId;

    const leafPid = await (async (): Promise<number> => {
      let pid = 0;
      const found = await waitFor(() => {
        const task = listBgTasks(SESSION).find((entry) => entry.id === taskId);
        const match = task?.tail.match(/LEAF_PID (\d+)/);
        if (match) pid = Number(match[1]);
        return pid > 0;
      }, 20_000);
      assert.ok(found, 'the grandchild process must report its PID');
      return pid;
    })();

    assert.ok(await waitFor(() => canConnect(port), 20_000), 'the grandchild must be listening before the stop');
    assert.ok(isAlive(leafPid), 'the grandchild must be alive before the stop');
    assert.equal(listBgTasks(SESSION).find((entry) => entry.id === taskId)?.running, true);

    await stopBgTaskAsUser(taskId, SESSION);

    const after = listBgTasks(SESSION).find((entry) => entry.id === taskId);
    assert.equal(after?.running, false, 'the task must report as stopped');
    assert.equal(after?.endedBy, 'stopped via process panel');
    assert.equal(isAlive(leafPid), false, `grandchild node process ${leafPid} must be dead after stop`);
    assert.equal(
      await waitFor(async () => !(await canConnect(port, 300)), 3_000),
      true,
      'nothing may still accept on the port',
    );
    await bindPort(port);
  } finally {
    if (taskId) {
      try {
        await stopBgTaskAsUser(taskId, SESSION);
      } catch {
        // ignore cleanup failures
      }
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

const RUN_SESSION = 'run-tool-test';

const SLEEPER_SOURCE = `
setInterval(() => {}, 1000);
`;

test('a run command is listed while it runs and its Stop kills the whole tree', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'moriko-run-track-'));
  const port = await freePort();
  let runId: string | null = null;

  try {
    writeFileSync(path.join(dir, 'leaf.cjs'), LEAF_SOURCE, 'utf8');
    writeFileSync(path.join(dir, 'middle.cjs'), MIDDLE_SOURCE, 'utf8');

    // Same production path the `run` tool uses: shell -> node (middle) -> node (leaf).
    const command = shellCommand([process.execPath, path.join(dir, 'middle.cjs'), String(port)]);
    const outcomePromise = runTrackedCommand(command, {
      cwd: dir,
      cwdLabel: dir,
      sessionId: RUN_SESSION,
      timeoutMs: 60_000,
    });

    const listed = await waitFor(() => {
      const entry = listBgTasks(RUN_SESSION).find((task) => task.kind === 'run');
      if (entry) runId = entry.id;
      return Boolean(entry && entry.running);
    }, 20_000);
    assert.ok(listed, 'the run command must appear in the process list while it runs');
    assert.ok(runId, 'the run command must have a registry id');
    assert.ok(await waitFor(() => canConnect(port), 20_000), 'the run tree must reach its grandchild');

    await stopBgTaskAsUser(runId!, RUN_SESSION);

    const stopped = listBgTasks(RUN_SESSION).find((task) => task.id === runId);
    assert.equal(stopped?.running, false, 'the run command must report as stopped');
    assert.equal(stopped?.endedBy, 'stopped via process panel');

    const outcome = await withTimeout(outcomePromise, 20_000, 'the run command');
    assert.equal(outcome.timedOut, false, 'the stop must not wait for the timeout');
    assert.notEqual(outcome.exitCode, 0, 'the killed run command must not report success');

    assert.equal(
      await waitFor(async () => !(await canConnect(port, 300)), 3_000),
      true,
      'the grandchild of the run command must be dead too',
    );
    await bindPort(port);
  } finally {
    if (runId) {
      try {
        await stopBgTaskAsUser(runId, RUN_SESSION);
      } catch {
        // ignore cleanup failures
      }
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

const OWNER_SESSION = 'process-owner-session';
const VIEWER_SESSION = 'process-viewer-session';

test('listing from another session still returns the running process, and can stop it', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'moriko-run-cross-'));
  let taskId: string | null = null;

  try {
    writeFileSync(path.join(dir, 'sleeper.cjs'), SLEEPER_SOURCE, 'utf8');
    const started = startTrackedTask({
      command: shellCommand([process.execPath, path.join(dir, 'sleeper.cjs')]),
      cwd: dir,
      cwdLabel: dir,
      sessionId: OWNER_SESSION,
    });
    taskId = started.taskId;

    assert.ok(
      await waitFor(() => listBgTasks(OWNER_SESSION).some((task) => task.id === taskId && task.running), 20_000),
      'the background task must be running before the cross-session check',
    );

    // Same session: listed and marked as current.
    const own = listBgTasks(OWNER_SESSION).find((task) => task.id === taskId);
    assert.equal(own?.inCurrentSession, true);

    // Without the cross-session option a new chat sees nothing (the reported bug).
    assert.equal(
      listBgTasks(VIEWER_SESSION).some((task) => task.id === taskId),
      false,
      'a plain session-scoped listing hides the other session',
    );

    const shared = listBgTasks(VIEWER_SESSION, { includeOtherRunning: true }).find((task) => task.id === taskId);
    assert.ok(shared, 'the running process from another session must be returned');
    assert.equal(shared.running, true);
    assert.equal(shared.inCurrentSession, false);
    assert.equal(shared.sessionId, OWNER_SESSION);

    const stopped = await stopBgTaskAsUser(taskId!, VIEWER_SESSION);
    assert.equal(stopped.ok, true, 'the panel must be able to stop another session\'s process');
    assert.equal(
      listBgTasks(VIEWER_SESSION, { includeOtherRunning: true }).some((task) => task.id === taskId),
      false,
      'a stopped process from another session must drop out of the list',
    );
    assert.equal(listBgTasks(OWNER_SESSION).find((task) => task.id === taskId)?.running, false);
  } finally {
    if (taskId) {
      try {
        await stopBgTaskAsUser(taskId, OWNER_SESSION);
      } catch {
        // ignore cleanup failures
      }
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
