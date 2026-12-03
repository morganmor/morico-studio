import { execFileSync } from 'node:child_process';

export interface HostDisplayResolution {
  /** Logical desktop width in CSS pixels (even-aligned for video capture). */
  width: number;
  /** Logical desktop height in CSS pixels (even-aligned for video capture). */
  height: number;
  /** Native physical display width reported by the OS. */
  physicalWidth: number;
  /** Native physical display height reported by the OS. */
  physicalHeight: number;
  /** OS display scale factor (e.g. 1, 1.25, 1.5, 2). */
  scaleFactor: number;
  /** Diagnostic label of the OS API used to read the display. */
  source: string;
}

export class HostDisplayResolutionError extends Error {
  readonly code = 'host_display_resolution_unavailable';

  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = 'HostDisplayResolutionError';
    if (cause !== undefined) {
      (this as Error & { cause?: unknown }).cause = cause;
    }
  }
}

const PROBE_TIMEOUT_MS = 8_000;
const MIN_VALID_DIMENSION = 200;

let cachedResolution: HostDisplayResolution | null = null;

function alignEven(value: number): number {
  const rounded = Math.round(value);
  return rounded > 2 ? rounded & ~1 : rounded;
}

function validateResolution(
  physicalWidth: number,
  physicalHeight: number,
  scaleFactor: number,
  source: string,
): HostDisplayResolution {
  if (
    !Number.isFinite(physicalWidth) ||
    !Number.isFinite(physicalHeight) ||
    physicalWidth < MIN_VALID_DIMENSION ||
    physicalHeight < MIN_VALID_DIMENSION
  ) {
    throw new HostDisplayResolutionError(
      `[BROWSER DISPLAY ERROR]: OS display probe (${source}) returned invalid dimensions ` +
        `(${String(physicalWidth)}x${String(physicalHeight)}). Refusing to fall back to a hardcoded viewport.`,
    );
  }
  if (!Number.isFinite(scaleFactor) || scaleFactor <= 0 || scaleFactor > 8) {
    throw new HostDisplayResolutionError(
      `[BROWSER DISPLAY ERROR]: OS display probe (${source}) returned invalid DPI scale factor ` +
        `(${String(scaleFactor)}). Refusing to fall back to a hardcoded viewport.`,
    );
  }
  const logicalWidth = alignEven(physicalWidth / scaleFactor);
  const logicalHeight = alignEven(physicalHeight / scaleFactor);
  if (logicalWidth < MIN_VALID_DIMENSION || logicalHeight < MIN_VALID_DIMENSION) {
    throw new HostDisplayResolutionError(
      `[BROWSER DISPLAY ERROR]: Computed logical display resolution (${logicalWidth}x${logicalHeight}) ` +
        `from ${physicalWidth}x${physicalHeight} @${scaleFactor}x (${source}) is below minimum supported dimensions.`,
    );
  }
  return {
    width: logicalWidth,
    height: logicalHeight,
    physicalWidth: Math.round(physicalWidth),
    physicalHeight: Math.round(physicalHeight),
    scaleFactor: Math.round(scaleFactor * 1000) / 1000,
    source,
  };
}

function probeWindowsDisplay(): HostDisplayResolution {
  const psScript = [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -TypeDefinition @"',
    'using System;',
    'using System.Runtime.InteropServices;',
    'public static class MorikoWin32Display {',
    '  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();',
    '  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int nIndex);',
    '  [DllImport("user32.dll")] public static extern IntPtr GetDC(IntPtr hWnd);',
    '  [DllImport("user32.dll")] public static extern int ReleaseDC(IntPtr hWnd, IntPtr hDC);',
    '  [DllImport("gdi32.dll")] public static extern int GetDeviceCaps(IntPtr hdc, int nIndex);',
    '}',
    '"@',
    '[void][MorikoWin32Display]::SetProcessDPIAware()',
    '$w = [MorikoWin32Display]::GetSystemMetrics(0)',
    '$h = [MorikoWin32Display]::GetSystemMetrics(1)',
    '$hdc = [MorikoWin32Display]::GetDC([IntPtr]::Zero)',
    'if ($hdc -eq [IntPtr]::Zero) { throw "GetDC(NULL) returned zero handle." }',
    'try {',
    '  $dpi = [MorikoWin32Display]::GetDeviceCaps($hdc, 88)',
    '} finally {',
    '  [void][MorikoWin32Display]::ReleaseDC([IntPtr]::Zero, $hdc)',
    '}',
    'Write-Output ("$w|$h|$dpi")',
  ].join('\n');

  let raw: string;
  try {
    raw = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psScript],
      { encoding: 'utf8', timeout: PROBE_TIMEOUT_MS, windowsHide: true },
    ).trim();
  } catch (error) {
    throw new HostDisplayResolutionError(
      `[BROWSER DISPLAY ERROR]: Failed to query Windows primary display metrics via Win32 user32/gdi32: ` +
        `${error instanceof Error ? error.message : String(error)}`,
      error,
    );
  }

  const line = raw.split(/\r?\n/).map((part) => part.trim()).filter(Boolean).pop() ?? '';
  const match = line.match(/^(\d+)\|(\d+)\|(\d+)$/);
  if (!match) {
    throw new HostDisplayResolutionError(
      `[BROWSER DISPLAY ERROR]: Unexpected Windows display probe output: ${JSON.stringify(raw)}`,
    );
  }

  const physicalWidth = Number.parseInt(match[1], 10);
  const physicalHeight = Number.parseInt(match[2], 10);
  const dpi = Number.parseInt(match[3], 10);
  if (!(dpi > 0)) {
    throw new HostDisplayResolutionError(
      `[BROWSER DISPLAY ERROR]: Windows GetDeviceCaps(LOGPIXELSX) returned invalid DPI (${dpi}).`,
    );
  }
  return validateResolution(physicalWidth, physicalHeight, dpi / 96, 'win32:user32+gdi32');
}

function probeMacDisplay(): HostDisplayResolution {
  const jxa = [
    'ObjC.import("AppKit");',
    'const screen = $.NSScreen.mainScreen;',
    'if (!screen) { throw new Error("NSScreen.mainScreen is unavailable"); }',
    'const frame = screen.frame;',
    'const scale = Number(screen.backingScaleFactor);',
    'const w = Math.round(frame.size.width * scale);',
    'const h = Math.round(frame.size.height * scale);',
    'w + "|" + h + "|" + scale;',
  ].join(' ');

  let raw: string;
  try {
    raw = execFileSync(
      'osascript',
      ['-l', 'JavaScript', '-e', jxa],
      { encoding: 'utf8', timeout: PROBE_TIMEOUT_MS },
    ).trim();
  } catch (error) {
    throw new HostDisplayResolutionError(
      `[BROWSER DISPLAY ERROR]: Failed to query macOS primary display via NSScreen: ` +
        `${error instanceof Error ? error.message : String(error)}`,
      error,
    );
  }

  const match = raw.match(/^(\d+)\|(\d+)\|([\d.]+)$/);
  if (!match) {
    throw new HostDisplayResolutionError(
      `[BROWSER DISPLAY ERROR]: Unexpected macOS display probe output: ${JSON.stringify(raw)}`,
    );
  }
  return validateResolution(
    Number.parseInt(match[1], 10),
    Number.parseInt(match[2], 10),
    Number.parseFloat(match[3]),
    'darwin:NSScreen',
  );
}

function probeLinuxDisplay(): HostDisplayResolution {
  const errors: string[] = [];

  try {
    const out = execFileSync('xrandr', ['--current'], { encoding: 'utf8', timeout: PROBE_TIMEOUT_MS });
    const primaryLine = out.split(/\r?\n/).find((line) => /\bconnected primary\b/.test(line));
    if (primaryLine) {
      const m = primaryLine.match(/(\d+)x(\d+)\+\d+\+\d+/);
      if (m) {
        return validateResolution(Number.parseInt(m[1], 10), Number.parseInt(m[2], 10), 1, 'linux:xrandr-primary');
      }
    }
    const activeMode = out.match(/^\s+(\d+)x(\d+)\s+[\d.]+\*/m);
    if (activeMode) {
      return validateResolution(
        Number.parseInt(activeMode[1], 10),
        Number.parseInt(activeMode[2], 10),
        1,
        'linux:xrandr-active',
      );
    }
    errors.push('xrandr returned no active display mode');
  } catch (error) {
    errors.push(`xrandr: ${error instanceof Error ? error.message : String(error)}`);
  }

  try {
    const out = execFileSync('wlr-randr', [], { encoding: 'utf8', timeout: PROBE_TIMEOUT_MS });
    const current = out.match(/(\d+)x(\d+)\s+px,\s+[\d.]+\s+Hz\s+\([^)]*current/i);
    if (current) {
      return validateResolution(Number.parseInt(current[1], 10), Number.parseInt(current[2], 10), 1, 'linux:wlr-randr');
    }
    errors.push('wlr-randr returned no current mode');
  } catch (error) {
    errors.push(`wlr-randr: ${error instanceof Error ? error.message : String(error)}`);
  }

  throw new HostDisplayResolutionError(
    `[BROWSER DISPLAY ERROR]: Failed to detect Linux display resolution (${errors.join('; ')}). ` +
      'No hardcoded fallback viewport is permitted.',
  );
}

/**
 * Probes the live OS primary display resolution. Never returns a hardcoded
 * fallback; throws `HostDisplayResolutionError` if detection fails.
 */
export function detectHostDisplayResolution(): HostDisplayResolution {
  if (process.platform === 'win32') return probeWindowsDisplay();
  if (process.platform === 'darwin') return probeMacDisplay();
  if (process.platform === 'linux') return probeLinuxDisplay();
  throw new HostDisplayResolutionError(
    `[BROWSER DISPLAY ERROR]: Unsupported host platform "${process.platform}" for display resolution detection.`,
  );
}

/**
 * Returns the authoritative host device display resolution (cached after first
 * verified detection). Throws `HostDisplayResolutionError` on failure.
 */
export function getHostDisplayResolution(): HostDisplayResolution {
  if (!cachedResolution) {
    cachedResolution = detectHostDisplayResolution();
  }
  return { ...cachedResolution };
}

/** Clears the cached host display resolution so the next call re-probes the OS. */
export function resetHostDisplayResolutionCache(): void {
  cachedResolution = null;
}

/**
 * Resolves an explicit viewport override or uses the authoritative host device
 * resolution. Throws if an explicit width/height is invalid — never falls back
 * silently to hardcoded dimensions.
 */
export function resolveViewportOrHost(requested?: {
  width?: unknown;
  height?: unknown;
}): { width: number; height: number } {
  const hasWidth = requested?.width !== undefined && requested?.width !== null;
  const hasHeight = requested?.height !== undefined && requested?.height !== null;
  if (!hasWidth && !hasHeight) {
    const host = getHostDisplayResolution();
    return { width: host.width, height: host.height };
  }
  const host = !hasWidth || !hasHeight ? getHostDisplayResolution() : null;
  const rawW = hasWidth ? Number(requested?.width) : host!.width;
  const rawH = hasHeight ? Number(requested?.height) : host!.height;
  if (!Number.isFinite(rawW) || !Number.isFinite(rawH) || rawW < MIN_VALID_DIMENSION || rawH < MIN_VALID_DIMENSION) {
    throw new HostDisplayResolutionError(
      `[BROWSER DISPLAY ERROR]: Invalid requested viewport dimensions (${String(requested?.width)}x${String(requested?.height)}). ` +
        `Both width and height must be finite numbers >= ${MIN_VALID_DIMENSION}.`,
    );
  }
  return {
    width: alignEven(rawW),
    height: alignEven(rawH),
  };
}
