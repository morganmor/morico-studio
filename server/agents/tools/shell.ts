import { statSync } from 'node:fs';
import { open as openFileAsync, stat as statAsync } from 'node:fs/promises';
import path from 'node:path';
import type { HarnessToolResult, AgentToolContext } from './shared.js';
import { str, num, truncateOutput, resolveWithPermission, requireWorkspace, isLoopbackUrl } from './shared.js';
import { getActiveWorkspace } from '../workspace.js';
import { toolByName } from './registry.js';
import { requestApproval } from '../permissions.js';
import { formatRunOutcome, resolveShellInvocation } from '../exec.js';
import { getGlobalShellKind } from '../harness-state.js';
import { auditToolCall } from '../audit.js';
import { isDangerousShellCommand } from './dangerousCommands.js';
import { evaluateSessionShellPolicy } from './shellPolicy.js';

/**
 * The ONLY two shell/command tools are `shell_run` (blocking) and
 * `shell_background` (fire-and-forget). `shell_wait` only observes a background
 * shell. Every command-execution vector outside this file was removed on
 * purpose: the force-lock and plan-mode gates classify exactly these names.
 */

const WEB_DOWNLOAD_BINARIES = new Set([
  'curl',
  'wget',
  'aria2c',
  'httpie',
  'nc',
  'ncat',
  'netcat',
  'socat',
  'telnet',
  'ftp',
  'sftp',
  'lynx',
  'links',
  'w3m',
  'elinks',
  'iwr',
  'irm',
  'invoke-webrequest',
  'invoke-restmethod',
  'start-bitstransfer',
]);

const WEB_BROWSER_BINARIES = new Set([
  'chrome',
  'google-chrome',
  'msedge',
  'edge',
  'microsoft-edge',
  'firefox',
  'brave',
  'opera',
  'chromium',
  'vivaldi',
  'iexplore',
]);

const SHELL_ENV_PREFIXES = new Set(['env', 'sudo', 'nohup', 'nice', 'time', 'command']);
const SUBSHELL_BINARIES = new Set(['cmd', 'powershell', 'pwsh', 'sh', 'bash', 'zsh', 'start']);

function stripQuotes(token: string): string {
  if (token.length >= 2 && ((token.startsWith('"') && token.endsWith('"')) || (token.startsWith("'") && token.endsWith("'")))) {
    return token.slice(1, -1);
  }
  return token;
}

function binaryBaseName(token: string): string {
  const clean = stripQuotes(token).trim();
  const base = clean.split(/[\\/]/).pop()?.toLowerCase() ?? '';
  return base.replace(/\.(exe|cmd|bat|ps1)$/i, '');
}

function tokenizeSegment(segment: string): string[] {
  return segment.match(/"(?:\\.|[^"])*"|'(?:\\.|[^'])*'|\S+/g) ?? [];
}

function splitShellSegments(commandLine: string): string[] {
  const segments: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < commandLine.length; i += 1) {
    const ch = commandLine[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < commandLine.length) {
        cur += ch + commandLine[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    const two = commandLine.slice(i, i + 2);
    if (two === '&&' || two === '||') {
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      i += 1;
      continue;
    }
    if (ch === ';' || ch === '|' || ch === '&' || ch === '\n' || ch === '\r') {
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) segments.push(cur.trim());
  return segments;
}

function containsExternalHttpUrl(text: string): boolean {
  const matches = text.match(/https?:\/\/[^\s"'`)>\]]+/gi) ?? [];
  return matches.some((url) => !isLoopbackUrl(url));
}

const HTTP_CLIENT_BINARIES = new Set([
  'curl',
  'wget',
  'httpie',
  'iwr',
  'irm',
  'invoke-webrequest',
  'invoke-restmethod',
]);

function httpClientTargetsOnlyLoopback(segment: string, argTokens: string[]): boolean {
  const urls = segment.match(/https?:\/\/[^\s"'`)>\]]+/gi) ?? [];
  if (urls.length === 0 || !urls.every((url) => isLoopbackUrl(url))) return false;
  const nonHttpScheme = /\b(?:ftp|ftps|sftp|scp|file|dict|gopher|ldap|ldaps|smb):\/\//i;
  if (nonHttpScheme.test(segment)) return false;
  const valueFlags = new Set(['-x', '-h', '-d', '-o', '-a', '-u', '-m', '-w', '-b', '-c', '--request', '--header', '--data', '--data-raw', '--data-binary', '--output', '--user-agent', '--user', '--max-time', '--connect-timeout', '--method']);
  for (let i = 0; i < argTokens.length; i += 1) {
    const clean = stripQuotes(argTokens[i]);
    if (!clean) continue;
    const low = clean.toLowerCase();
    if (low === '-k' || low === '--config' || low === '--next') return false;
    if (valueFlags.has(low)) {
      i += 1;
      continue;
    }
    if (clean.startsWith('-') || /^https?:\/\//i.test(clean)) continue;
    if (/^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+(?::\d+)?(?:\/|$)/.test(clean) && !isLoopbackUrl(`http://${clean}`)) {
      return false;
    }
  }
  return true;
}

function segmentInvokesWeb(segment: string): boolean {
  if (containsExternalHttpUrl(segment)) return true;
  const tokens = tokenizeSegment(segment);
  if (tokens.length === 0) return false;

  let idx = 0;
  while (idx < tokens.length) {
    const clean = stripQuotes(tokens[idx]);
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(clean) || SHELL_ENV_PREFIXES.has(binaryBaseName(clean))) {
      idx += 1;
      continue;
    }
    break;
  }
  if (idx >= tokens.length) return false;

  const bin = binaryBaseName(tokens[idx]);
  if (WEB_DOWNLOAD_BINARIES.has(bin)) {
    if (HTTP_CLIENT_BINARIES.has(bin) && httpClientTargetsOnlyLoopback(segment, tokens.slice(idx + 1))) {
      return false;
    }
    return true;
  }
  if (WEB_BROWSER_BINARIES.has(bin)) return true;

  if (SUBSHELL_BINARIES.has(bin)) {
    const restJoined = tokens.slice(idx + 1).map(stripQuotes).join(' ');
    if (/\b(Start-BitsTransfer|System\.Net\.WebClient|DownloadString|DownloadFile)\b/i.test(restJoined)) {
      return true;
    }
    if (bin === 'cmd' || bin === 'powershell' || bin === 'pwsh' || bin === 'sh' || bin === 'bash' || bin === 'zsh') {
      const payloadStart = tokens.findIndex((t, i) => i > idx && /^(\/c|-c|-command)$/i.test(stripQuotes(t)));
      if (payloadStart >= 0 && payloadStart + 1 < tokens.length) {
        const subPayload = tokens.slice(payloadStart + 1).map(stripQuotes).join(' ');
        return splitShellSegments(subPayload).some((sub) => segmentInvokesWeb(sub));
      }
    }
    if (/\b(Invoke-WebRequest|Invoke-RestMethod)\b/i.test(restJoined)) {
      return !httpClientTargetsOnlyLoopback(restJoined, tokens.slice(idx + 1));
    }
    if (bin === 'start') {
      const target = tokens.slice(idx + 1).find((t) => !stripQuotes(t).startsWith('/'));
      if (target) {
        const tBin = binaryBaseName(target);
        if (WEB_BROWSER_BINARIES.has(tBin) || WEB_DOWNLOAD_BINARIES.has(tBin)) return true;
      }
    }
  }

  return false;
}

export function isSneakyWebCommand(commandLine: string): boolean {
  return splitShellSegments(commandLine).some((segment) => segmentInvokesWeb(segment));
}


const SCRIPT_EXTENSIONS = /\.(js|mjs|cjs|ts|mts|cts|py|ps1)$/i;


const SCRIPT_WEB_PATTERNS: RegExp[] = [
  /\b(?:puppeteer|playwright)\.(?:launch|connect)\b/i,
  /\b(?:spawn|exec|execFile|execSync|Start-Process)\b[^;\r\n]{0,120}\b(?:chrome|google-chrome|msedge|firefox|chromium)\b/i,
  /\b(?:Invoke-WebRequest|Invoke-RestMethod|Start-BitsTransfer|System\.Net\.WebClient)\b/i,
  /\b(?:axios|undici|node-fetch|got)\s*\.\s*(?:get|post|put|patch|delete|request|create|stream)\b/i,
  /\brequire\(\s*['"](?:node-fetch|axios|undici|got)['"]\s*\)/i,
  /\b(?:urllib\.request|urlopen|requests\.(?:get|post|put|delete|head|request)|httpx\.(?:get|post|AsyncClient|Client))\b/i,
  /\bhttps?\.(?:get|request)\s*\(\s*['"`]https?:\/\/(?!(?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)\b)/i,
  /\bfetch\s*\(\s*['"`]https?:\/\/(?!(?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)\b)/i,
];

const MAX_SCRIPT_PROBE_BYTES = 65_536;
const scriptWebProbeCache = new Map<string, { mtimeMs: number; size: number; hit: boolean }>();

export async function commandTouchesWebScripts(commandLine: string, cwdAbsolute?: string): Promise<boolean> {
  const tokens = tokenizeSegment(commandLine);
  for (let i = 0; i < tokens.length; i += 1) {
    const token = stripQuotes(tokens[i]);
    if (!token) continue;
    if (/^(-e|--eval|-c|-p|--print)$/i.test(token) && i + 1 < tokens.length) {
      const inlineCode = stripQuotes(tokens[i + 1]);
      if (SCRIPT_WEB_PATTERNS.some((pattern) => pattern.test(inlineCode))) return true;
    }
    if (!cwdAbsolute || token.startsWith('-')) continue;
    if (!SCRIPT_EXTENSIONS.test(token)) continue;
    if (/[\\/]{2,}|^https?:/i.test(token)) continue;
    const absolute = path.isAbsolute(token) ? token : path.join(cwdAbsolute, token);
    try {
      const st = await statAsync(absolute);
      if (!st.isFile() || st.size > 2_000_000) continue;
      const cached = scriptWebProbeCache.get(absolute);
      if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
        if (cached.hit) return true;
        continue;
      }
      const readLen = Math.min(st.size, MAX_SCRIPT_PROBE_BYTES);
      let source = '';
      if (readLen > 0) {
        const fh = await openFileAsync(absolute, 'r');
        try {
          const buf = Buffer.allocUnsafe(readLen);
          const { bytesRead } = await fh.read(buf, 0, readLen, 0);
          source = buf.toString('utf8', 0, bytesRead);
        } finally {
          await fh.close();
        }
      }
      const hit = SCRIPT_WEB_PATTERNS.some((pattern) => pattern.test(source));
      if (scriptWebProbeCache.size > 512) scriptWebProbeCache.clear();
      scriptWebProbeCache.set(absolute, { mtimeMs: st.mtimeMs, size: st.size, hit });
      if (hit) return true;
    } catch {
      continue;
    }
  }
  return false;
}


export function sneakyWebRefusal(commandLine: string): string {
  return (
    'Web access is OFF — the user disabled it for this conversation. This command would reach the public web ' +
    `(browser/fetch through the shell): ${commandLine.slice(0, 160)}. ` +
    'Do not attempt to reach the web through shell workarounds; ask the user to enable Web Access if the task truly needs it.'
  );
}


export async function approveCommand(
  tool: string,
  commandLine: string,
  cwdAbsolute: string,
  alwaysAsk: boolean,
  ctx: AgentToolContext,
): Promise<boolean> {
  const mode = ctx.terminalMode ?? 'auto';
  if (mode === 'off') return false;
  if (ctx.forceShellApproved === true && !alwaysAsk) return true;
  const root = getActiveWorkspace(ctx.sessionId)?.path ?? cwdAbsolute;
  const policyDanger = evaluateSessionShellPolicy({
    sessionId: ctx.sessionId,
    commandLine,
    workspaceRoot: root,
    cwdAbsolute,
    shellKind: getGlobalShellKind(),
  });
  if (policyDanger.hardBlocked) return false;
  const mustAsk =
    alwaysAsk ||
    policyDanger.dangerMatch !== null ||
    isDangerousShellCommand(commandLine, root, cwdAbsolute);
  if (mode === 'auto' && !mustAsk) return true;
  const decision = await requestApproval(
    { tool, paths: [cwdAbsolute], root, intent: 'exec', command: commandLine },
    ctx,
  );
  return decision.granted;
}

/** True for the two shell-execution tools — they are hidden from the model when Terminal is OFF. */
export function isTerminalTool(wireName: string): boolean {
  return (
    wireName === 'agent__shell_run' ||
    wireName === 'agent__shell_background' ||
    toolByName(wireName)?.terminal === true
  );
}

function terminalOffRefusal(tool: string): HarnessToolResult {
  return {
    ok: false,
    isError: true,
    text:
      `Terminal execution is turned OFF in the harness settings. Ask the user to enable it ` +
      `(Tools → Terminal: Ask or Auto) if ${tool} is needed for the task.`,
  };
}

/**
 * shell_run — BLOCKING shell. The model stays quiet while the command runs and
 * gets the full outcome back when it exits. Registered in the shared process
 * registry while alive so the Processes panel sees (and can kill) it.
 */
export async function shellRunTool(args: Record<string, unknown>, ctx: AgentToolContext): Promise<HarnessToolResult> {
  const rawCommand = str(args, 'command').trim();
  if (!rawCommand) return { ok: false, isError: true, text: 'shell_run needs a "command" line.' };

  const mode = ctx.terminalMode ?? 'auto';
  if (mode === 'off') return terminalOffRefusal('running commands');

  const shellKind = getGlobalShellKind();
  const shellListPolicy = evaluateSessionShellPolicy({
    sessionId: ctx.sessionId,
    commandLine: rawCommand,
    workspaceRoot: getActiveWorkspace(ctx.sessionId)?.path,
    shellKind,
  });
  if (shellListPolicy.hardBlocked) {
    auditToolCall({
      session: ctx.sessionId ?? 'default',
      tool: 'shell_run',
      ok: false,
      durationMs: 0,
      args: `[shell-list:blocked] ${rawCommand}`.slice(0, 280),
      errorCode: shellListPolicy.errorCode,
    });
    return {
      ok: false,
      isError: true,
      errorCode: shellListPolicy.errorCode,
      text: shellListPolicy.refusalText,
    };
  }

  const cwdRaw = str(args, 'cwd').trim() || '.';
  const cwd = await resolveWithPermission('shell_run', cwdRaw, ctx);
  if (!statSync(cwd.absolute).isDirectory()) {
    return { ok: false, isError: true, text: `cwd "${cwd.relative}" is not a directory.` };
  }

  if (
    ctx.webAccess === false &&
    (isSneakyWebCommand(rawCommand) || (await commandTouchesWebScripts(rawCommand, cwd.absolute)))
  ) {
    return { ok: false, isError: true, errorCode: 'web_access_off', text: sneakyWebRefusal(rawCommand) };
  }
  const approved = await approveCommand('shell_run', rawCommand, cwd.absolute, false, ctx);
  if (!approved) {
    return { ok: false, isError: true, text: `The user did not approve running "${rawCommand}".` };
  }

  const shellCheck = resolveShellInvocation(shellKind, rawCommand);
  if (!shellCheck.ok) {
    return { ok: false, isError: true, errorCode: 'shell_unavailable', text: shellCheck.error };
  }

  const timeoutSec = num(args, 'timeoutSec');
  const workspaceRoot = requireWorkspace(ctx).root;
  const sandboxOptions = {
    workspaceRoot,
    policy: 'workspace-write' as const,
  };
  // Registered in the shared process registry while it runs: the PROCESSES
  // panel lists it and its Stop button kills the whole tree. Loaded lazily to
  // keep this module free of a runtime import cycle with bg-task.
  const { runTrackedCommand } = await import('./bg-task.js');
  const outcome = await runTrackedCommand(rawCommand, {
    cwd: cwd.absolute,
    cwdLabel: cwd.relative,
    workspaceRoot,
    sessionId: ctx.sessionId,
    timeoutMs: timeoutSec ? timeoutSec * 1000 : undefined,
    signal: ctx.signal,
    sandbox: sandboxOptions,
    shell: shellKind,
  });
  auditToolCall({
    session: ctx.sessionId ?? 'default',
    tool: 'shell_run',
    ok: outcome.exitCode === 0 && !outcome.timedOut,
    durationMs: 0,
    args:
      `[sandbox:workspace-write] ${rawCommand}`.slice(0, 280) +
      ` · exit=${outcome.exitCode ?? 'signal'}` +
      (outcome.timedOut ? ' · TIMED OUT' : '') +
      (outcome.logFileName ? ` · log=${outcome.logFileName}` : ''),
  });
  return {
    ok: !outcome.timedOut && (outcome.exitCode === 0 || outcome.exitCode === null),
    isError: outcome.timedOut || (outcome.exitCode !== 0 && outcome.exitCode !== null),
    text: truncateOutput(formatRunOutcome(outcome, rawCommand)),
  };
}

const MAX_SHELLS = 10;

/**
 * shell_background — fire a command into the BACKGROUND and return immediately
 * with its task id. The model is free to do anything else meanwhile; it can
 * observe progress with agent__shell_wait. Stopping is the USER'S business:
 * the Processes panel is the kill switch (no agent stop tool exists).
 */
export async function shellBackgroundTool(args: Record<string, unknown>, ctx: AgentToolContext): Promise<HarnessToolResult> {
  const mode = ctx.terminalMode ?? 'auto';
  if (mode === 'off') return terminalOffRefusal('starting background shells');

  const rawCommand = str(args, 'command').trim();
  if (!rawCommand) return { ok: false, isError: true, text: 'shell_background needs a "command" line.' };

  const shellKind = getGlobalShellKind();
  const shellListPolicy = evaluateSessionShellPolicy({
    sessionId: ctx.sessionId,
    commandLine: rawCommand,
    workspaceRoot: getActiveWorkspace(ctx.sessionId)?.path,
    shellKind,
  });
  if (shellListPolicy.hardBlocked) {
    auditToolCall({
      session: ctx.sessionId ?? 'default',
      tool: 'shell_background',
      ok: false,
      durationMs: 0,
      args: `[shell-list:blocked] ${rawCommand}`.slice(0, 280),
      errorCode: shellListPolicy.errorCode,
    });
    return {
      ok: false,
      isError: true,
      errorCode: shellListPolicy.errorCode,
      text: shellListPolicy.refusalText,
    };
  }

  if (ctx.webAccess === false && isSneakyWebCommand(rawCommand)) {
    return { ok: false, isError: true, errorCode: 'web_access_off', text: sneakyWebRefusal(rawCommand) };
  }

  const cwdRaw = str(args, 'cwd').trim() || '.';
  const resolved = await resolveWithPermission('shell_background', cwdRaw, ctx);
  if (!statSync(resolved.absolute).isDirectory()) {
    return { ok: false, isError: true, text: `cwd "${resolved.relative}" is not a directory.` };
  }

  if (ctx.webAccess === false && (await commandTouchesWebScripts(rawCommand, resolved.absolute))) {
    return { ok: false, isError: true, errorCode: 'web_access_off', text: sneakyWebRefusal(rawCommand) };
  }

  const { startTrackedTask, countRunningTrackedTasks } = await import('./bg-task.js');
  if (countRunningTrackedTasks() >= MAX_SHELLS) {
    return {
      ok: false,
      isError: true,
      text: `Background shell limit reached (${MAX_SHELLS} running). Ask the user to stop one from the Processes panel first.`,
    };
  }

  const shellCheck = resolveShellInvocation(shellKind, rawCommand);
  if (!shellCheck.ok) {
    return { ok: false, isError: true, errorCode: 'shell_unavailable', text: shellCheck.error };
  }

  const approved = await approveCommand('shell_background', rawCommand, resolved.absolute, false, ctx);
  if (!approved) {
    return {
      ok: false,
      isError: true,
      errorCode: 'approval_denied',
      text: `The user did not approve starting background shell "${rawCommand}".`,
    };
  }

  const workspaceRoot = getActiveWorkspace(ctx.sessionId)?.path ?? resolved.absolute;
  const { taskId, pid } = startTrackedTask({
    command: rawCommand,
    cwd: resolved.absolute,
    cwdLabel: resolved.relative,
    workspaceRoot,
    sessionId: ctx.sessionId ?? 'default',
    shell: shellKind,
  });

  auditToolCall({
    session: ctx.sessionId ?? 'default',
    tool: 'shell_background',
    ok: true,
    durationMs: 0,
    args: `[shell:${shellKind}] ${rawCommand} · pid=${pid ?? 'unknown'}`,
  });

  return {
    ok: true,
    isError: false,
    text:
      `Background shell started: ${taskId}\n` +
      `  shell: ${shellCheck.variant}\n` +
      `  command: ${rawCommand}\n` +
      `  cwd: ${resolved.relative}\n` +
      `  pid: ${pid ?? 'unknown'}\n\n` +
      `You are free to keep working — observe it anytime with agent__shell_wait { "task_id": "${taskId}" }.\n` +
      `Stopping is user-only: the Processes panel is the kill switch.`,
  };
}

const WAIT_POLL_MS = 200;
const WAIT_DEFAULT_MS = 30_000;
const WAIT_MAX_MS = 120_000;

/**
 * shell_wait — observe a background shell: block until it exits or until
 * timeout_ms elapses, then return status + output. Read-only; never kills.
 */
export async function shellWaitTool(args: Record<string, unknown>, ctx: AgentToolContext): Promise<HarnessToolResult> {
  const { getTrackedTask, latestOwnRunningTaskId, runningTrackedTaskIds } = await import('./bg-task.js');

  const taskId = str(args, 'taskId').trim();
  let targetId = taskId;
  if (!targetId) {
    targetId = latestOwnRunningTaskId(ctx.sessionId) ?? '';
    if (!targetId) {
      return {
        ok: false,
        isError: true,
        text: `shell_wait needs a "task_id" from agent__shell_background (or at least one running background shell). Running: ${runningTrackedTaskIds()}.`,
      };
    }
  }

  const task = getTrackedTask(targetId);
  if (!task) {
    return {
      ok: false,
      isError: true,
      text: `No background shell with id "${targetId}". Running: ${runningTrackedTaskIds()}.`,
    };
  }
  if (!task.owns(ctx.sessionId)) {
    return { ok: false, isError: true, text: `Background shell "${targetId}" belongs to another session — it is not yours to observe.` };
  }

  const timeoutMs = Math.min(Math.max(num(args, 'timeoutMs') ?? WAIT_DEFAULT_MS, 0), WAIT_MAX_MS);
  const deadline = Date.now() + timeoutMs;
  while (!task.exited && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, WAIT_POLL_MS));
  }
  await task.flushLog();

  const elapsed = Math.round((Date.now() - task.startedAt) / 100) / 10;
  const status = task.exited
    ? `exited (code ${task.exitCode ?? 'null'}${task.endedBy ? ` · ${task.endedBy}` : ''})`
    : `still running after ${Math.round(timeoutMs / 100) / 10}s wait`;
  const header = `${targetId} — ${status} — ${elapsed}s elapsed — pid ${task.pid ?? 'n/a'}`;

  return {
    ok: true,
    isError: false,
    text: truncateOutput(`${header}\n${task.tailOutput() || '(no output yet)'}`),
  };
}
