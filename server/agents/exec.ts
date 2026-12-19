import { accessSync, constants as fsConstants, lstatSync, statSync } from 'node:fs';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import {
  defaultShellKindForPlatform,
  SHELL_LABELS,
  type ShellConfigView,
  type ShellKind,
  type ShellOptionStatus,
} from '../../shared/shellConfig.js';
import { getGlobalShellKind } from './harness-state.js';
import { killProcessTree, markProcessTreeRoot } from './processTree.js';
import { scrubSecrets, resolveSandboxCwd, type SandboxOptions } from './sandbox.js';
import {
  SHELL_OUTPUT_MAX_CHARS,
  ShellOutputCapture,
  formatShellTruncationNote,
  type ShellOutputSnapshot,
} from './shellOutputLog.js';



const RUN_TIMEOUT_MS = 120_000;
const RUN_MAX_TIMEOUT_MS = 600_000;
const RUN_OUTPUT_CHARS = SHELL_OUTPUT_MAX_CHARS;


const SELF_KILL_PATTERNS: ReadonlyArray<{ regex: RegExp; reason: string }> = [
  { regex: /\btaskkill\b[\s/]*[^]*?\b\/IM\s+node(?:\.exe)?\b/i, reason: 'taskkill /IM node.exe would kill the harness server itself.' },
  { regex: /\btaskkill\b[\s/]*[^]*?\b\/PID\s+\d+/i, reason: 'taskkill /PID targets a process by ID — this can kill the harness server.' },
  { regex: /\bpkill\b[^]*?\bnode\b/i, reason: 'pkill node would kill the harness server itself.' },
  { regex: /\bkillall\b[^]*?\bnode\b/i, reason: 'killall node would kill the harness server itself.' },
  { regex: /\bkill\s+-\d+\s+\d+/i, reason: 'kill with a PID can target the harness server process.' },
];


export function checkSelfDestruct(commandLine: string): string | null {
  for (const pattern of SELF_KILL_PATTERNS) {
    if (pattern.regex.test(commandLine)) return pattern.reason;
  }
  return null;
}


function isExecutableCandidate(filePath: string, platform: NodeJS.Platform = process.platform): boolean {
  if (!filePath) return false;
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    if (platform !== 'win32') {
      accessSync(filePath, fsConstants.X_OK);
    }
    return true;
  } catch (error) {
    // Microsoft Store app execution aliases (WindowsApps\pwsh.exe) return EACCES on statSync
    // even when installed and spawnable; verify via lstatSync instead.
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (platform === 'win32' && (code === 'EACCES' || code === 'EPERM' || code === 'UNKNOWN')) {
      try {
        const lst = lstatSync(filePath);
        return lst.isSymbolicLink() || lst.isFile();
      } catch {
        return false;
      }
    }
    return false;
  }
}

function pathEntries(platform: NodeJS.Platform = process.platform): string[] {
  const raw = process.env.PATH ?? process.env.Path ?? '';
  if (!raw) return [];
  const sep = platform === 'win32' ? ';' : ':';
  return raw
    .split(sep)
    .map((entry) => entry.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);
}

function isWindowsWslDir(dir: string): boolean {
  const normalized = dir.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
  return (
    normalized.endsWith('\\windows\\system32') ||
    normalized.endsWith('\\windows\\syswow64') ||
    normalized.endsWith('\\microsoft\\windowsapps')
  );
}

function classifyWindowsBashVariant(executable: string): string {
  const low = executable.replace(/\//g, '\\').toLowerCase();
  if (low.includes('\\git\\')) return 'Git Bash';
  if (low.includes('\\msys')) return 'MSYS2 Bash';
  if (low.includes('\\cygwin')) return 'Cygwin Bash';
  if (isWindowsWslDir(path.dirname(executable))) return 'WSL Bash';
  return 'Bash';
}

function findInPath(
  names: readonly string[],
  options: { platform?: NodeJS.Platform; skipDir?: (dir: string) => boolean } = {},
): string | null {
  const platform = options.platform ?? process.platform;
  for (const dir of pathEntries(platform)) {
    if (options.skipDir?.(dir)) continue;
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (isExecutableCandidate(candidate, platform)) return candidate;
    }
  }
  return null;
}

function detectBashExecutable(platform: NodeJS.Platform = process.platform): { executable: string; variant: string } | null {
  if (platform !== 'win32') {
    const onPath = findInPath(['bash'], { platform });
    if (onPath) return { executable: onPath, variant: 'Bash' };
    for (const candidate of ['/bin/bash', '/usr/bin/bash', '/usr/local/bin/bash', '/opt/homebrew/bin/bash']) {
      if (isExecutableCandidate(candidate, platform)) {
        return { executable: candidate, variant: 'Bash' };
      }
    }
    return null;
  }

  // Prefer native Windows Bash (Git Bash / MSYS2 / Cygwin) over WSL System32/WindowsApps stubs.
  const gitExe = findInPath(['git.exe'], { platform });
  if (gitExe) {
    const gitRoot = path.dirname(path.dirname(gitExe));
    for (const rel of [path.join('bin', 'bash.exe'), path.join('usr', 'bin', 'bash.exe')]) {
      const candidate = path.join(gitRoot, rel);
      if (isExecutableCandidate(candidate, platform)) {
        return { executable: candidate, variant: classifyWindowsBashVariant(candidate) };
      }
    }
  }

  const programFiles = process.env.PROGRAMFILES || 'C:\\Program Files';
  const programFilesX86 = process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)';
  const localAppData = process.env.LOCALAPPDATA || '';
  const gitCandidates = [
    path.join(programFiles, 'Git', 'bin', 'bash.exe'),
    path.join(programFiles, 'Git', 'usr', 'bin', 'bash.exe'),
    path.join(programFilesX86, 'Git', 'bin', 'bash.exe'),
    path.join(programFilesX86, 'Git', 'usr', 'bin', 'bash.exe'),
    ...(localAppData
      ? [
          path.join(localAppData, 'Programs', 'Git', 'bin', 'bash.exe'),
          path.join(localAppData, 'Programs', 'Git', 'usr', 'bin', 'bash.exe'),
        ]
      : []),
  ];
  for (const candidate of gitCandidates) {
    if (isExecutableCandidate(candidate, platform)) {
      return { executable: candidate, variant: 'Git Bash' };
    }
  }

  const nativeOnPath = findInPath(['bash.exe'], { platform, skipDir: isWindowsWslDir });
  if (nativeOnPath) {
    return { executable: nativeOnPath, variant: classifyWindowsBashVariant(nativeOnPath) };
  }

  for (const candidate of [
    'C:\\msys64\\usr\\bin\\bash.exe',
    'C:\\msys32\\usr\\bin\\bash.exe',
    'C:\\cygwin64\\bin\\bash.exe',
    'C:\\cygwin\\bin\\bash.exe',
  ]) {
    if (isExecutableCandidate(candidate, platform)) {
      return { executable: candidate, variant: classifyWindowsBashVariant(candidate) };
    }
  }

  const fallbackOnPath = findInPath(['bash.exe'], { platform });
  if (fallbackOnPath) {
    return { executable: fallbackOnPath, variant: classifyWindowsBashVariant(fallbackOnPath) };
  }
  return null;
}

function detectPowerShellExecutable(platform: NodeJS.Platform = process.platform): { executable: string; variant: string } | null {
  if (platform !== 'win32') {
    const onPath = findInPath(['pwsh'], { platform });
    if (onPath) return { executable: onPath, variant: 'PowerShell (pwsh)' };
    for (const candidate of ['/usr/local/bin/pwsh', '/usr/bin/pwsh', '/opt/homebrew/bin/pwsh']) {
      if (isExecutableCandidate(candidate, platform)) {
        return { executable: candidate, variant: 'PowerShell (pwsh)' };
      }
    }
    return null;
  }

  const pwshOnPath = findInPath(['pwsh.exe'], { platform });
  if (pwshOnPath) return { executable: pwshOnPath, variant: 'PowerShell 7 (pwsh)' };

  const programFiles = process.env.PROGRAMFILES || 'C:\\Program Files';
  for (const candidate of [
    path.join(programFiles, 'PowerShell', '7', 'pwsh.exe'),
    path.join(programFiles, 'PowerShell', '7-preview', 'pwsh.exe'),
  ]) {
    if (isExecutableCandidate(candidate, platform)) {
      return { executable: candidate, variant: 'PowerShell 7 (pwsh)' };
    }
  }

  const winPsOnPath = findInPath(['powershell.exe'], { platform });
  if (winPsOnPath) return { executable: winPsOnPath, variant: 'Windows PowerShell' };

  const systemRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
  const defaultWinPs = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  if (isExecutableCandidate(defaultWinPs, platform)) {
    return { executable: defaultWinPs, variant: 'Windows PowerShell' };
  }
  return null;
}

export function detectShellOption(kind: ShellKind, platform: NodeJS.Platform = process.platform): ShellOptionStatus {
  const found = kind === 'bash' ? detectBashExecutable(platform) : detectPowerShellExecutable(platform);
  return {
    kind,
    label: SHELL_LABELS[kind],
    available: found !== null,
    executable: found?.executable ?? null,
    variant: found?.variant ?? null,
  };
}

export function getShellConfigView(
  selected: ShellKind = getGlobalShellKind(),
  platform: NodeJS.Platform = process.platform,
): ShellConfigView {
  const options: ShellOptionStatus[] = [
    detectShellOption('bash', platform),
    detectShellOption('powershell', platform),
  ];
  const active = options.find((entry) => entry.kind === selected) ?? options[0];
  return {
    shell: selected,
    defaultShell: defaultShellKindForPlatform(platform),
    platform,
    active,
    options,
  };
}

export type ResolvedShellInvocation =
  | {
      ok: true;
      kind: ShellKind;
      executable: string;
      args: string[];
      variant: string;
      verbatimArgs: boolean;
    }
  | {
      ok: false;
      kind: ShellKind;
      error: string;
    };

export function resolveShellInvocation(
  kind: ShellKind,
  commandLine: string,
  platform: NodeJS.Platform = process.platform,
): ResolvedShellInvocation {
  const status = detectShellOption(kind, platform);
  if (!status.available || !status.executable) {
    const installHint =
      kind === 'bash'
        ? platform === 'win32'
          ? 'Install Git for Windows (Git Bash) or switch Shell to PowerShell in Settings → Settings.'
          : 'Install bash or switch Shell to PowerShell in Settings → Settings.'
        : platform === 'win32'
          ? 'Install PowerShell (pwsh / Windows PowerShell) or switch Shell to Bash in Settings → Settings.'
          : 'Install PowerShell (pwsh) or switch Shell to Bash in Settings → Settings.';
    return {
      ok: false,
      kind,
      error: `Selected shell "${SHELL_LABELS[kind]}" is not available on this machine. ${installHint}`,
    };
  }
  if (kind === 'bash') {
    return {
      ok: true,
      kind,
      executable: status.executable,
      args: ['-c', commandLine],
      variant: status.variant ?? 'Bash',
      verbatimArgs: false,
    };
  }
  const psArgs =
    platform === 'win32'
      ? ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', commandLine]
      : ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', commandLine];
  return {
    ok: true,
    kind,
    executable: status.executable,
    args: psArgs,
    variant: status.variant ?? 'PowerShell',
    verbatimArgs: false,
  };
}

export interface RunOutcome {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
  
  output: string;
  truncated?: boolean;
  totalChars?: number;
  totalBytes?: number;
  logFileName?: string;
  logFilePath?: string;
}


export function runProcess(
  program: string,
  args: string[],
  options: {
    cwd: string;
    timeoutMs?: number;
    signal?: AbortSignal;
    
    sandbox?: SandboxOptions;
  },
): Promise<RunOutcome> {
  const { sandbox } = options;
  const timeoutMs = Math.min(Math.max(options.timeoutMs ?? RUN_TIMEOUT_MS, 1_000), RUN_MAX_TIMEOUT_MS);
  const started = Date.now();

  return new Promise<RunOutcome>((resolve) => {
    let child;
    let timedOut = false;
    const isWin = process.platform === 'win32';
    if (isWin) {
      child = spawn('cmd.exe', ['/d', '/s', '/c', [program, ...args].map(quoteForCmd).join(' ')], {
        cwd: sandbox ? resolveSandboxCwd(options.cwd, sandbox) : options.cwd,
        shell: false,
        windowsHide: true,
        windowsVerbatimArguments: true,
        env: scrubSecrets(minimalEnv()),
      });
    } else {
      child = spawn(program, args, {
        cwd: sandbox ? resolveSandboxCwd(options.cwd, sandbox) : options.cwd,
        shell: false,
        windowsHide: true,
        env: scrubSecrets(minimalEnv()),
      });
    }

    let stdout = '';
    let stderr = '';
    let capped = false;
    const cap = (existing: string, addition: string): string => {
      if (capped) return existing;
      const merged = existing + addition;
      if (merged.length > RUN_OUTPUT_CHARS) {
        capped = true;
        return merged.slice(0, RUN_OUTPUT_CHARS);
      }
      return merged;
    };
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout = cap(stdout, chunk.toString('utf8'));
      if (capped) child.stdout?.destroy();
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = cap(stderr, chunk.toString('utf8'));
      if (capped) child.stderr?.destroy();
    });

    const timer = setTimeout(() => {
      timedOut = true;
      void killProcessTree(child);
    }, timeoutMs);

    const onAbort = (): void => {
      timedOut = true;
      void killProcessTree(child);
    };
    if (options.signal) {
      if (options.signal.aborted) onAbort();
      else options.signal.addEventListener('abort', onAbort, { once: true });
    }

    const finish = (code: number | null): void => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      const tail = capped ? `\n…(output truncated at ${RUN_OUTPUT_CHARS} chars)` : '';
      resolve({
        exitCode: code,
        stdout,
        stderr,
        timedOut,
        durationMs: Date.now() - started,
        output:
          (timedOut ? `[process killed after ${Math.round(timeoutMs / 1000)}s timeout]\n` : '') +
          `${stdout || stderr || '(no output)'}${tail}`,
      });
    };

    child.on('error', (error: NodeJS.ErrnoException) => {
      stderr = cap(stderr, `${error.message}\n`);
      finish(null);
    });
    child.on('close', (code) => finish(code));
  });
}


function appendBounded(existing: string, addition: string, maxChars: number): string {
  if (!addition || existing.length >= maxChars) return existing;
  const remaining = maxChars - existing.length;
  return existing + (addition.length <= remaining ? addition : addition.slice(0, remaining));
}

export function runShellCommand(
  commandLine: string,
  options: {
    cwd: string;
    timeoutMs?: number;
    signal?: AbortSignal;
    sandbox?: SandboxOptions;
    shell?: ShellKind;
    onSpawn?: (child: ChildProcess) => void;
    overflowLog?: { workspaceRoot: string; maxChars?: number };
    onOutput?: (snapshot: ShellOutputSnapshot) => void;
  },
): Promise<RunOutcome> {
  const blocked = checkSelfDestruct(commandLine);
  if (blocked) {
    return Promise.resolve({
      exitCode: null,
      stdout: '',
      stderr: `Blocked: ${blocked}`,
      timedOut: false,
      durationMs: 0,
      output: `[BLOCKED — self-destruction guard]\n${blocked}\n\nThe harness server itself is a Node process. This command would kill it.\nTo stop a background shell, ask the user — the Processes panel is the kill switch.`,
    });
  }
  const resolvedShell = resolveShellInvocation(options.shell ?? getGlobalShellKind(), commandLine);
  if (!resolvedShell.ok) {
    return Promise.resolve({
      exitCode: null,
      stdout: '',
      stderr: resolvedShell.error,
      timedOut: false,
      durationMs: 0,
      output: resolvedShell.error,
    });
  }
  const { sandbox } = options;
  const timeoutMs = Math.min(Math.max(options.timeoutMs ?? RUN_TIMEOUT_MS, 1_000), RUN_MAX_TIMEOUT_MS);
  const maxChars = options.overflowLog?.maxChars ?? RUN_OUTPUT_CHARS;
  const started = Date.now();

  return new Promise<RunOutcome>((resolve) => {
    let timedOut = false;
    const child = spawn(resolvedShell.executable, resolvedShell.args, {
      cwd: sandbox ? resolveSandboxCwd(options.cwd, sandbox) : options.cwd,
      shell: false,
      windowsHide: true,
      windowsVerbatimArguments: resolvedShell.verbatimArgs,
      env: scrubSecrets(minimalEnv()),
    });
    // Let the caller register the live process (process panel / shutdown sweep)
    // the moment it exists, so it can be killed while it runs.
    options.onSpawn?.(child);

    const capture = new ShellOutputCapture({
      maxChars,
      overflowLog: options.overflowLog
        ? { workspaceRoot: options.overflowLog.workspaceRoot, command: commandLine }
        : undefined,
      onPause: () => {
        child.stdout?.pause();
        child.stderr?.pause();
      },
      onResume: () => {
        child.stdout?.resume();
        child.stderr?.resume();
      },
    });
    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    let stdout = '';
    let stderr = '';

    child.stdout?.on('data', (chunk: Buffer) => {
      capture.append('stdout', chunk);
      stdout = appendBounded(stdout, stdoutDecoder.write(chunk), maxChars);
      options.onOutput?.(capture.snapshot());
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      capture.append('stderr', chunk);
      stderr = appendBounded(stderr, stderrDecoder.write(chunk), maxChars);
      options.onOutput?.(capture.snapshot());
    });

    const abortRun = (): void => {
      timedOut = true;
      child.stdout?.resume();
      child.stderr?.resume();
      void killProcessTree(child);
    };

    const timer = setTimeout(abortRun, timeoutMs);
    if (options.signal) {
      if (options.signal.aborted) abortRun();
      else options.signal.addEventListener('abort', abortRun, { once: true });
    }

    let finished = false;
    const finish = async (code: number | null): Promise<void> => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', abortRun);
      stdout = appendBounded(stdout, stdoutDecoder.end(), maxChars);
      stderr = appendBounded(stderr, stderrDecoder.end(), maxChars);
      await capture.close();
      const snap = capture.snapshot();
      options.onOutput?.(snap);
      const tail = formatShellTruncationNote(snap, { running: false });
      const body = snap.preview || '(no output)';
      resolve({
        exitCode: code,
        stdout,
        stderr,
        timedOut,
        durationMs: Date.now() - started,
        output:
          (timedOut ? `[process killed after ${Math.round(timeoutMs / 1000)}s timeout]\n` : '') +
          `${body}${tail}`,
        truncated: snap.truncated,
        totalChars: snap.totalChars,
        totalBytes: snap.totalBytes,
        ...(snap.logFileName ? { logFileName: snap.logFileName } : {}),
        ...(snap.logFilePath ? { logFilePath: snap.logFilePath } : {}),
      });
    };

    child.on('error', (error: NodeJS.ErrnoException) => {
      const msg = `${error.message}\n`;
      capture.append('stderr', msg);
      stderr = appendBounded(stderr, msg, maxChars);
      void finish(null);
    });
    child.on('close', (code) => {
      void finish(code);
    });
  });
}


export function spawnBackgroundShell(
  commandLine: string,
  options: { cwd: string; shell?: ShellKind },
): ChildProcess {
  const blocked = checkSelfDestruct(commandLine);
  if (blocked) {
    return spawn(process.execPath, ['-e', 'console.log(process.argv[1])', blocked], {
      windowsHide: true,
      shell: false,
      env: scrubSecrets(minimalEnv()),
    });
  }
  const resolvedShell = resolveShellInvocation(options.shell ?? getGlobalShellKind(), commandLine);
  if (!resolvedShell.ok) {
    return spawn(process.execPath, ['-e', 'console.error(process.argv[1]); process.exit(1)', resolvedShell.error], {
      cwd: options.cwd,
      windowsHide: true,
      shell: false,
      env: scrubSecrets(minimalEnv()),
    });
  }
  const isWin = process.platform === 'win32';
  const child = spawn(resolvedShell.executable, resolvedShell.args, {
    cwd: options.cwd,
    shell: false,
    windowsHide: true,
    windowsVerbatimArguments: resolvedShell.verbatimArgs,
    // POSIX: give the shell its own process group so the whole tree
    // (shell → node → …) can be signalled at once when the task is stopped.
    detached: !isWin,
    env: scrubSecrets(minimalEnv()),
  });
  markProcessTreeRoot(child);
  return child;
}


function minimalEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of [
    'PATH', 'PATHEXT', 'SystemRoot', 'SystemDrive', 'WINDIR', 'TEMP', 'TMP',
    'APPDATA', 'LOCALAPPDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'COMMONPROGRAMFILES',
    'COMSPEC', 'HOMEDRIVE', 'HOMEPATH', 'USERPROFILE', 'USERNAME', 'HOME', 'USER', 'PSModulePath',
    'LANG', 'LC_ALL', 'TZ', 'NODE_OPTIONS', 'PYTHONIOENCODING', 'PYTHONUTF8',
  ]) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  env.NODE_NO_WARNINGS = '1';
  return env;
}



function quoteForCmd(token: string): string {
  if (token === '') return '""';
  let escaped = token.replace(/"/g, '""');
  if (/[ \t"&|<>^();,]/.test(token) || escaped.endsWith('\\')) {
    escaped = escaped.replace(/\\$/, '\\\\');
    return `"${escaped}"`;
  }
  return token;
}




export function formatRunOutcome(outcome: RunOutcome, commandLine: string): string {
  const header =
    `> ${commandLine}\n` +
    `exit code: ${outcome.exitCode ?? 'null'}${outcome.timedOut ? ' (timed out)' : ''} · ${Math.round(outcome.durationMs / 100) / 10}s\n\n`;
  return header + outcome.output;
}
