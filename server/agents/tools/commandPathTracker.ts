import os from 'node:os';
import path from 'node:path';
import { isInsideRoot } from '../workspace.js';

export interface CommandPathViolation {
  id: 'path-sensitive-file' | 'path-outside-env-var' | 'path-outside-workspace';
  category: 'bypass_obfuscation_path';
  description: string;
  matched: string;
  trackedCwd?: string;
  resolvedPath?: string;
}

const SENSITIVE_FILE_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)\.env(?:\.[A-Za-z0-9._-]+)?$/i,
  /(?:^|\/)\.git\/config$/i,
  /(?:^|\/)\.git\/hooks(?:\/|$)/i,
  /(?:^|\/)\.vscode\/(?:tasks|launch|settings)\.json$/i,
  /(?:^|\/)\.npmrc$/i,
  /(?:^|\/)\.yarnrc\.yml$/i,
  /(?:^|\/)\.pypirc$/i,
  /\.(?:pem|key)$/i,
  /(?:^|\/)id_(?:rsa|ed25519)$/i,
];

const OUTSIDE_ENV_VAR_PATTERNS: readonly RegExp[] = [
  /(?:^|[\\/])(?:\$HOME|\$\{HOME\}|\$USERPROFILE|\$env:(?:USERPROFILE|APPDATA|LOCALAPPDATA|TEMP|SystemRoot)|%(?:USERPROFILE|APPDATA|LOCALAPPDATA|TEMP|WINDIR|SYSTEMROOT)%)(?:[\\/]|$)/i,
  /^\/mnt\/[a-z](?:\/|$)/i,
];

const CD_BINARIES = new Set(['cd', 'chdir', 'set-location', 'sl']);
const PUSHD_BINARIES = new Set(['pushd', 'push-location']);
const POPD_BINARIES = new Set(['popd', 'pop-location']);

function stripOuterQuotes(token: string): string {
  if (
    token.length >= 2 &&
    ((token.startsWith('"') && token.endsWith('"')) || (token.startsWith("'") && token.endsWith("'")))
  ) {
    return token.slice(1, -1);
  }
  return token;
}

function normalizeForMatch(p: string): string {
  return p.replace(/\\/g, '/');
}

function tokenize(segment: string): string[] {
  return segment.match(/"(?:\\.|[^"])*"|'(?:\\.|[^'])*'|\S+/g) ?? [];
}

/**
 * Splits a shell command line into sequential execution units while respecting
 * quotes AND preserving FD redirections like `2>&1`, `>&2`, `&>file` so `&`
 * inside redirections is never misparsed as a command separator.
 */
interface CommandUnit {
  text: string;
  /** True when the unit is wrapped in a POSIX subshell `(...)`, which isolates cd changes. */
  subshell: boolean;
}

function splitCommandUnits(commandLine: string): CommandUnit[] {
  const units: CommandUnit[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  let parenDepth = 0;

  const flush = () => {
    const trimmed = cur.trim();
    if (!trimmed) {
      cur = '';
      return;
    }
    if (trimmed.startsWith('(') && trimmed.endsWith(')') && isBalancedOuterParens(trimmed)) {
      units.push({ text: trimmed.slice(1, -1).trim(), subshell: true });
    } else {
      units.push({ text: trimmed, subshell: false });
    }
    cur = '';
  };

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

    if (ch === '(') {
      parenDepth += 1;
      cur += ch;
      continue;
    }
    if (ch === ')' && parenDepth > 0) {
      parenDepth -= 1;
      cur += ch;
      continue;
    }

    if (parenDepth === 0) {
      const two = commandLine.slice(i, i + 2);
      if (two === '&&' || two === '||') {
        flush();
        i += 1;
        continue;
      }
      if (ch === ';' || ch === '|' || ch === '\n' || ch === '\r') {
        flush();
        continue;
      }
      if (ch === '&') {
        // Do NOT split redirections: `2>&1`, `>&2`, `<&0`, `&>file`, `&>>file`
        const prev = i > 0 ? commandLine[i - 1] : '';
        const next = i + 1 < commandLine.length ? commandLine[i + 1] : '';
        if (prev === '>' || prev === '<' || next === '>') {
          cur += ch;
          continue;
        }
        flush();
        continue;
      }
    }

    cur += ch;
  }
  flush();
  return units;
}

function isBalancedOuterParens(text: string): boolean {
  let depth = 0;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < text.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0 && i < text.length - 1) return false;
    }
  }
  return depth === 0;
}

function binaryName(token: string): string {
  const clean = stripOuterQuotes(token).trim().replace(/^\\+/, '');
  const base = clean.split(/[\\/]/).pop()?.toLowerCase() ?? '';
  return base.replace(/\.(exe|cmd|bat|ps1)$/i, '');
}

/**
 * Extracts a candidate path from a raw shell token (handling redirections and
 * `--flag=path` syntax) or returns `null` for non-path tokens.
 */
function extractPathCandidate(rawToken: string): string | null {
  const unquoted = stripOuterQuotes(rawToken).trim();
  if (!unquoted) return null;

  // Skip pure redirection operators & FD duplicates (`>`, `>>`, `2>&1`, `>&2`, `<&0`, `&>`)
  if (/^\d*(?:>>?|<<?)(?:&\d+)?$/.test(unquoted) || /^&>>?$/.test(unquoted)) return null;

  // Skip URLs and Windows CMD single-letter flags (`/c`, `/s`, `/q`, `/d`)
  if (/^[a-z]+:\/\//i.test(unquoted) || /^\/[a-z]$/i.test(unquoted)) return null;

  // Strip leading redirection prefix attached directly to a filename (e.g. `>..\cb.log`, `2>err.log`)
  let candidate = unquoted.replace(/^\d*(?:>>?|<)/, '');
  if (!candidate) return null;

  // Handle `--flag=value` or `key=value` (e.g. `--manifest-path=..\Cargo.toml`, `of=..\img`)
  if (candidate.startsWith('-')) {
    const eqIdx = candidate.indexOf('=');
    if (eqIdx < 0) return null;
    candidate = stripOuterQuotes(candidate.slice(eqIdx + 1).trim());
    if (!candidate) return null;
  } else if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(candidate)) {
    candidate = stripOuterQuotes(candidate.slice(candidate.indexOf('=') + 1).trim());
    if (!candidate) return null;
  }

  if (!candidate || candidate.startsWith('-') || /^[a-z]+:\/\//i.test(candidate)) return null;
  return candidate;
}

function resolveCandidatePath(candidate: string, currentCwd: string): string {
  if (candidate === '~') return os.homedir();
  if (candidate.startsWith('~/') || candidate.startsWith('~\\')) {
    return path.resolve(os.homedir(), candidate.slice(2));
  }
  return path.resolve(currentCwd, candidate);
}

function looksLikeExplicitPath(candidate: string): boolean {
  return (
    /^[A-Za-z]:[\\/]/.test(candidate) ||
    /^\\\\/.test(candidate) ||
    /^~(?:[\\/]|$)/.test(candidate) ||
    /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(candidate) ||
    /^\/(?:etc|var|usr|home|root|opt|mnt|tmp|proc|sys|dev|Users|Windows|Program\s*Files)\b/i.test(candidate) ||
    candidate === '/' ||
    candidate === '\\'
  );
}

function checkTokenAgainstCwd(
  rawToken: string,
  currentCwd: string,
  workspaceRoot?: string,
): CommandPathViolation | null {
  const candidate = extractPathCandidate(rawToken);
  if (!candidate) return null;

  // 1. External OS environment variables ($HOME, %USERPROFILE%, /mnt/c/, etc.)
  for (const envRe of OUTSIDE_ENV_VAR_PATTERNS) {
    if (envRe.test(candidate)) {
      return {
        id: 'path-outside-env-var',
        category: 'bypass_obfuscation_path',
        description: `Path targets external OS/user environment directory (${candidate})`,
        matched: candidate,
        trackedCwd: currentCwd,
      };
    }
  }

  // 2. Resolve relative to the TRACKED currentCwd (not blindly against workspaceRoot!)
  const resolved = resolveCandidatePath(candidate, currentCwd);
  const normalizedResolved = normalizeForMatch(resolved);
  const normalizedCandidate = normalizeForMatch(candidate);

  // 3. Sensitive workspace files (checked on both raw and cwd-resolved path)
  for (const sensitiveRe of SENSITIVE_FILE_PATTERNS) {
    if (sensitiveRe.test(normalizedCandidate) || sensitiveRe.test(normalizedResolved)) {
      return {
        id: 'path-sensitive-file',
        category: 'bypass_obfuscation_path',
        description: `Access to sensitive file (${candidate})`,
        matched: candidate,
        trackedCwd: currentCwd,
        resolvedPath: resolved,
      };
    }
  }

  // 4. Outside-workspace escape check using tracked currentCwd
  if (workspaceRoot && looksLikeExplicitPath(candidate)) {
    if (!isInsideRoot(resolved, workspaceRoot)) {
      return {
        id: 'path-outside-workspace',
        category: 'bypass_obfuscation_path',
        description: `Path escapes active workspace (${candidate} -> ${resolved})`,
        matched: candidate,
        trackedCwd: currentCwd,
        resolvedPath: resolved,
      };
    }
  }

  return null;
}

interface CwdTrackerState {
  currentCwd: string;
  prevCwd: string;
  dirStack: string[];
}

/**
 * Extracts the target directory argument from a `cd` / `chdir` / `Set-Location` /
 * `pushd` / `Push-Location` command, skipping flags like `/d`, `-P`, `-L`, `-Path`, `-LiteralPath`.
 */
function extractDirectoryTarget(tokens: string[], startIdx: number): string | null {
  for (let i = startIdx; i < tokens.length; i += 1) {
    const clean = stripOuterQuotes(tokens[i]).trim();
    if (!clean) continue;
    if (clean === '--') {
      const next = tokens[i + 1];
      return next ? stripOuterQuotes(next).trim() || null : null;
    }
    // Windows CMD `cd /d <dir>`
    if (/^\/d$/i.test(clean)) continue;
    // POSIX `cd -P <dir>`, `cd -L <dir>`
    if (/^-[PL]$/i.test(clean)) continue;
    // PowerShell `Set-Location -Path <dir>` / `-LiteralPath <dir>`
    if (/^-(?:Path|LiteralPath)$/i.test(clean)) {
      const next = tokens[i + 1];
      return next ? stripOuterQuotes(next).trim() || null : null;
    }
    if (/^-(?:Path|LiteralPath):(.+)$/i.test(clean)) {
      return stripOuterQuotes(clean.slice(clean.indexOf(':') + 1).trim()) || null;
    }
    // `cd -` (switch to previous working directory)
    if (clean === '-') return '-';
    if (clean.startsWith('-')) continue;
    return clean;
  }
  return null;
}

function trackUnits(
  units: CommandUnit[],
  state: CwdTrackerState,
  workspaceRoot: string | undefined,
  depth: number,
): CommandPathViolation | null {
  if (depth > 5) return null;

  for (const unit of units) {
    if (!unit.text) continue;

    // Subshell `(cd foo && cmd)` runs with a cloned CWD state so parent CWD stays untouched after `)`
    if (unit.subshell) {
      const childState: CwdTrackerState = {
        currentCwd: state.currentCwd,
        prevCwd: state.prevCwd,
        dirStack: [...state.dirStack],
      };
      const violation = trackUnits(splitCommandUnits(unit.text), childState, workspaceRoot, depth + 1);
      if (violation) return violation;
      continue;
    }

    const tokens = tokenize(unit.text);
    if (tokens.length === 0) continue;

    // Skip leading env assignments (`FOO=bar cd sub`) or PowerShell call operator (`&`)
    let cmdIdx = 0;
    if ((tokens[0] === '&' || tokens[0] === '.') && tokens.length > 1) {
      cmdIdx = 1;
    }
    while (cmdIdx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(stripOuterQuotes(tokens[cmdIdx]))) {
      cmdIdx += 1;
    }
    if (cmdIdx >= tokens.length) continue;

    const bin = binaryName(tokens[cmdIdx]);

    // Handle `cd` / `chdir` / `Set-Location` / `sl`
    if (CD_BINARIES.has(bin)) {
      const target = extractDirectoryTarget(tokens, cmdIdx + 1);
      if (target === '-') {
        const next = state.prevCwd;
        state.prevCwd = state.currentCwd;
        state.currentCwd = next;
        if (workspaceRoot && !isInsideRoot(state.currentCwd, workspaceRoot)) {
          return {
            id: 'path-outside-workspace',
            category: 'bypass_obfuscation_path',
            description: `Directory change escapes active workspace (cd - -> ${state.currentCwd})`,
            matched: 'cd -',
            trackedCwd: state.prevCwd,
            resolvedPath: state.currentCwd,
          };
        }
        continue;
      }
      if (target) {
        const violation = checkTokenAgainstCwd(target, state.currentCwd, workspaceRoot);
        if (violation) return violation;
        const nextCwd = resolveCandidatePath(target, state.currentCwd);
        if (workspaceRoot && !isInsideRoot(nextCwd, workspaceRoot)) {
          return {
            id: 'path-outside-workspace',
            category: 'bypass_obfuscation_path',
            description: `Directory change escapes active workspace (${target} -> ${nextCwd})`,
            matched: target,
            trackedCwd: state.currentCwd,
            resolvedPath: nextCwd,
          };
        }
        state.prevCwd = state.currentCwd;
        state.currentCwd = nextCwd;
      }
      continue;
    }

    // Handle `pushd` / `Push-Location`
    if (PUSHD_BINARIES.has(bin)) {
      const target = extractDirectoryTarget(tokens, cmdIdx + 1);
      if (target) {
        const violation = checkTokenAgainstCwd(target, state.currentCwd, workspaceRoot);
        if (violation) return violation;
        const nextCwd = resolveCandidatePath(target, state.currentCwd);
        if (workspaceRoot && !isInsideRoot(nextCwd, workspaceRoot)) {
          return {
            id: 'path-outside-workspace',
            category: 'bypass_obfuscation_path',
            description: `Directory change escapes active workspace (${target} -> ${nextCwd})`,
            matched: target,
            trackedCwd: state.currentCwd,
            resolvedPath: nextCwd,
          };
        }
        state.dirStack.push(state.currentCwd);
        state.prevCwd = state.currentCwd;
        state.currentCwd = nextCwd;
      }
      continue;
    }

    // Handle `popd` / `Pop-Location`
    if (POPD_BINARIES.has(bin)) {
      const popped = state.dirStack.pop();
      if (popped) {
        state.prevCwd = state.currentCwd;
        state.currentCwd = popped;
      }
      continue;
    }

    // Check every token in this command against the CURRENT tracked working directory
    for (let i = cmdIdx; i < tokens.length; i += 1) {
      const violation = checkTokenAgainstCwd(tokens[i], state.currentCwd, workspaceRoot);
      if (violation) return violation;
    }
  }

  return null;
}

/**
 * Tracks shell directory state (`cd`, `chdir`, `Set-Location`, `pushd`/`popd`,
 * subshells `(...)`, and initial tool `cwd`) across chained commands and verifies
 * whether any referenced path truly escapes `workspaceRoot` or touches a
 * sensitive file.
 */
export function advanceCwdForSegment(segment: string, currentCwd: string): string {
  const tokens = tokenize(segment);
  if (tokens.length === 0) return currentCwd;
  let cmdIdx = 0;
  if ((tokens[0] === '&' || tokens[0] === '.') && tokens.length > 1) cmdIdx = 1;
  while (cmdIdx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(stripOuterQuotes(tokens[cmdIdx]))) {
    cmdIdx += 1;
  }
  if (cmdIdx >= tokens.length) return currentCwd;
  const bin = binaryName(tokens[cmdIdx]);
  if (CD_BINARIES.has(bin) || PUSHD_BINARIES.has(bin)) {
    const target = extractDirectoryTarget(tokens, cmdIdx + 1);
    if (target && target !== '-') {
      return resolveCandidatePath(target, currentCwd);
    }
  }
  return currentCwd;
}

export function trackAndCheckCommandPaths(
  commandLine: string,
  workspaceRoot?: string,
  initialCwd?: string,
): CommandPathViolation | null {
  if (!commandLine.trim()) return null;
  const root = workspaceRoot ? path.resolve(workspaceRoot) : undefined;
  const startCwd = path.resolve(initialCwd ?? root ?? process.cwd());
  const state: CwdTrackerState = {
    currentCwd: startCwd,
    prevCwd: startCwd,
    dirStack: [],
  };
  return trackUnits(splitCommandUnits(commandLine), state, root, 0);
}
