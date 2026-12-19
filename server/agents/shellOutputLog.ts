import { randomBytes } from 'node:crypto';
import { closeSync, createWriteStream, openSync, type WriteStream } from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';

export const SHELL_OUTPUT_MAX_CHARS = 48_000;

const MAX_SLUG_CHARS = 64;
const MAX_COLLISION_ATTEMPTS = 1_000;

const WINDOWS_RESERVED_NAMES = new Set([
  'con', 'prn', 'aux', 'nul',
  'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8', 'com9',
  'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9',
]);

export interface ShellOverflowLogConfig {
  workspaceRoot: string;
  command: string;
}

export interface ShellOutputCaptureOptions {
  maxChars?: number;
  overflowLog?: ShellOverflowLogConfig;
  onPause?: () => void;
  onResume?: () => void;
}

export interface ShellOutputSnapshot {
  /** Combined stdout + stderr preview capped at maxChars. */
  preview: string;
  /** True once raw combined stdout + stderr exceeded maxChars. */
  truncated: boolean;
  /** Truncation threshold in characters (default 48,000). */
  maxChars: number;
  /** Total decoded UTF-8 characters observed across stdout + stderr. */
  totalChars: number;
  /** Total raw bytes observed across stdout + stderr. */
  totalBytes: number;
  /** Workspace-root filename (e.g. "pnpm_build.log") once spilled to disk. */
  logFileName?: string;
  /** Absolute path to the saved log file in the session workspace. */
  logFilePath?: string;
  /** Error message if writing the overflow log file failed. */
  logError?: string;
}

interface OpenedLogFile {
  fd: number;
  fileName: string;
  absolutePath: string;
}

function formatByteSize(bytes: number): string {
  if (bytes >= 1_000_000) return `${(bytes / 1_000_000).toFixed(1)} MB`;
  if (bytes >= 1_000) return `${(bytes / 1_000).toFixed(1)} KB`;
  return `${bytes} B`;
}

/**
 * Turns an arbitrary shell command line into a clean, cross-platform filename
 * stem (no path separators, no Windows reserved device names, bounded length).
 */
export function buildShellLogBaseName(commandLine: string): string {
  const firstLine =
    commandLine
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0 && !line.startsWith('#')) ?? '';

  let slug = firstLine
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');

  if (slug.length > MAX_SLUG_CHARS) {
    const cut = slug.slice(0, MAX_SLUG_CHARS);
    const lastSep = cut.lastIndexOf('_');
    slug = (lastSep >= 24 ? cut.slice(0, lastSep) : cut).replace(/_+$/g, '');
  }

  if (!slug) return 'shell_output';
  if (WINDOWS_RESERVED_NAMES.has(slug)) return `shell_${slug}`;
  return slug;
}

function openOverflowLogFile(workspaceRoot: string, commandLine: string): OpenedLogFile {
  const resolvedRoot = path.resolve(workspaceRoot);
  const baseName = buildShellLogBaseName(commandLine);

  for (let attempt = 1; attempt <= MAX_COLLISION_ATTEMPTS; attempt += 1) {
    const fileName = attempt === 1 ? `${baseName}.log` : `${baseName}_${attempt}.log`;
    const absolutePath = path.join(resolvedRoot, fileName);
    if (path.dirname(absolutePath) !== resolvedRoot) {
      throw new Error(`Refused unsafe log path outside workspace: ${absolutePath}`);
    }
    try {
      const fd = openSync(absolutePath, 'wx');
      return { fd, fileName, absolutePath };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === 'EEXIST') continue;
      throw error;
    }
  }

  const stamp = `${Date.now()}_${randomBytes(3).toString('hex')}`;
  const fileName = `${baseName}_${stamp}.log`;
  const absolutePath = path.join(resolvedRoot, fileName);
  const fd = openSync(absolutePath, 'wx');
  return { fd, fileName, absolutePath };
}

/**
 * Builds the footer note appended below truncated shell tool output.
 */
export function formatShellTruncationNote(
  snapshot: ShellOutputSnapshot,
  options: { running?: boolean } = {},
): string {
  if (!snapshot.truncated) return '';

  const maxLabel = snapshot.maxChars.toLocaleString('en-US');
  const totalLabel = `${snapshot.totalChars.toLocaleString('en-US')} chars / ${formatByteSize(snapshot.totalBytes)}`;

  if (snapshot.logFileName && snapshot.logFilePath) {
    if (options.running) {
      return (
        `\n\n…(output truncated at ${maxLabel} chars — ${totalLabel} captured so far; process still running)\n` +
        `[Full raw stdout + stderr log streaming to workspace file: ${snapshot.logFileName} (${snapshot.logFilePath}) — inspect with agent__read_file or agent__grep]`
      );
    }
    return (
      `\n\n…(output truncated at ${maxLabel} chars — total ${totalLabel})\n` +
      `[Full raw stdout + stderr log saved to workspace file: ${snapshot.logFileName} (${snapshot.logFilePath}) — inspect with agent__read_file or agent__grep]`
    );
  }

  if (snapshot.logError) {
    return (
      `\n\n…(output truncated at ${maxLabel} chars — total ${totalLabel})\n` +
      `[Warning: failed to save full raw stdout + stderr log to workspace: ${snapshot.logError}]`
    );
  }

  return `\n…(output truncated at ${snapshot.maxChars} chars)`;
}

/**
 * Captures interleaved raw stdout + stderr from a shell process.
 *
 * - Below `maxChars` (default 48,000): keeps everything in memory and creates
 *   no file on disk.
 * - The instant combined output exceeds `maxChars`: atomically creates a `.log`
 *   file directly inside the session workspace, flushes all raw bytes captured
 *   so far, and streams every subsequent stdout/stderr chunk intact until close.
 */
export class ShellOutputCapture {
  private readonly maxChars: number;
  private readonly overflowConfig?: ShellOverflowLogConfig;
  private readonly onPause?: () => void;
  private readonly onResume?: () => void;

  private readonly stdoutDecoder = new StringDecoder('utf8');
  private readonly stderrDecoder = new StringDecoder('utf8');

  private preview = '';
  private totalChars = 0;
  private totalBytes = 0;
  private truncated = false;

  private pendingChunks: Buffer[] = [];
  private stream: WriteStream | null = null;
  private logFileName?: string;
  private logFilePath?: string;
  private logError?: string;

  private pendingWrites = 0;
  private flushWaiters: Array<() => void> = [];
  private paused = false;
  private closed = false;
  private closePromise: Promise<void> | null = null;

  constructor(options: ShellOutputCaptureOptions = {}) {
    this.maxChars = options.maxChars ?? SHELL_OUTPUT_MAX_CHARS;
    this.overflowConfig = options.overflowLog;
    this.onPause = options.onPause;
    this.onResume = options.onResume;
  }

  append(streamKind: 'stdout' | 'stderr', chunk: Buffer | string): void {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    if (buf.length === 0) return;

    this.totalBytes += buf.length;
    const decoder = streamKind === 'stdout' ? this.stdoutDecoder : this.stderrDecoder;
    const decoded = decoder.write(buf);
    this.totalChars += decoded.length;

    if (!this.truncated) {
      if (this.preview.length + decoded.length <= this.maxChars) {
        this.preview += decoded;
        if (this.overflowConfig && !this.closed) {
          this.pendingChunks.push(buf);
        }
        return;
      }

      const remaining = this.maxChars - this.preview.length;
      if (remaining > 0) {
        this.preview += decoded.slice(0, remaining);
      }
      this.truncated = true;
      if (this.overflowConfig && !this.closed) {
        this.beginOverflowStream(buf);
      } else {
        this.pendingChunks = [];
      }
      return;
    }

    if (!this.closed) {
      this.writeChunkToStream(buf);
    }
  }

  snapshot(): ShellOutputSnapshot {
    return {
      preview: this.preview,
      truncated: this.truncated,
      maxChars: this.maxChars,
      totalChars: this.totalChars,
      totalBytes: this.totalBytes,
      ...(this.logFileName ? { logFileName: this.logFileName } : {}),
      ...(this.logFilePath ? { logFilePath: this.logFilePath } : {}),
      ...(this.logError ? { logError: this.logError } : {}),
    };
  }

  /**
   * Waits until all chunks already queued to the overflow log file have
   * completed their OS write callbacks (or until close finishes if closing).
   */
  async flush(): Promise<void> {
    if (this.closePromise) {
      await this.closePromise;
      return;
    }
    if (!this.stream || this.pendingWrites === 0) return;
    await new Promise<void>((resolve) => {
      this.flushWaiters.push(resolve);
    });
  }

  /**
   * Flushes UTF-8 decoders, releases in-memory chunk buffers, and ends + closes
   * the overflow log WriteStream cleanly. Safe to call multiple times.
   */
  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;

    this.flushDecoderTail(this.stdoutDecoder);
    this.flushDecoderTail(this.stderrDecoder);
    this.pendingChunks = [];
    this.resumeInputs();

    const activeStream = this.stream;
    if (!activeStream) {
      this.pendingWrites = 0;
      this.resolveFlushWaiters();
      this.closePromise = Promise.resolve();
      return this.closePromise;
    }

    this.closePromise = new Promise<void>((resolve) => {
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        this.stream = null;
        this.pendingWrites = 0;
        this.resumeInputs();
        this.resolveFlushWaiters();
        resolve();
      };
      activeStream.once('close', done);
      activeStream.once('error', done);
      try {
        activeStream.end();
      } catch (error) {
        this.recordStreamError(error);
        done();
      }
    });
    return this.closePromise;
  }

  private flushDecoderTail(decoder: StringDecoder): void {
    const tail = decoder.end();
    if (!tail) return;
    this.totalChars += tail.length;
    if (this.truncated) return;

    if (this.preview.length + tail.length <= this.maxChars) {
      this.preview += tail;
      return;
    }
    const remaining = this.maxChars - this.preview.length;
    if (remaining > 0) {
      this.preview += tail.slice(0, remaining);
    }
    this.truncated = true;
    if (this.overflowConfig) {
      this.beginOverflowStream(null);
    }
  }

  private beginOverflowStream(triggerChunk: Buffer | null): void {
    const config = this.overflowConfig;
    const queued = this.pendingChunks;
    this.pendingChunks = [];
    if (!config) return;

    let opened: OpenedLogFile;
    try {
      opened = openOverflowLogFile(config.workspaceRoot, config.command);
    } catch (error) {
      this.logError = error instanceof Error ? error.message : String(error);
      return;
    }

    let stream: WriteStream;
    try {
      stream = createWriteStream(opened.absolutePath, { fd: opened.fd, autoClose: true });
    } catch (error) {
      try {
        closeSync(opened.fd);
      } catch {
        // ignore close failure after createWriteStream failure
      }
      this.logError = error instanceof Error ? error.message : String(error);
      return;
    }

    this.logFileName = opened.fileName;
    this.logFilePath = opened.absolutePath;
    this.stream = stream;

    stream.on('drain', () => {
      this.resumeInputs();
    });
    stream.on('error', (error: Error) => {
      this.handleStreamError(error);
    });
    stream.on('close', () => {
      this.resumeInputs();
      this.resolveFlushWaiters();
    });

    const initialParts = triggerChunk ? [...queued, triggerChunk] : queued;
    if (initialParts.length === 1) {
      this.writeChunkToStream(initialParts[0]);
    } else if (initialParts.length > 1) {
      this.writeChunkToStream(Buffer.concat(initialParts));
    }
  }

  private writeChunkToStream(buf: Buffer): void {
    if (!this.stream || this.logError || buf.length === 0) return;
    this.pendingWrites += 1;
    try {
      const ok = this.stream.write(buf, (err?: Error | null) => {
        this.pendingWrites = Math.max(0, this.pendingWrites - 1);
        if (err) {
          this.handleStreamError(err);
        }
        if (this.pendingWrites === 0) {
          this.resolveFlushWaiters();
        }
      });
      if (!ok && !this.paused) {
        this.paused = true;
        this.onPause?.();
      }
    } catch (error) {
      this.pendingWrites = Math.max(0, this.pendingWrites - 1);
      this.handleStreamError(error);
    }
  }

  private recordStreamError(error: unknown): void {
    if (!this.logError) {
      this.logError = error instanceof Error ? error.message : String(error);
    }
  }

  private handleStreamError(error: unknown): void {
    this.recordStreamError(error);
    const active = this.stream;
    this.stream = null;
    this.pendingWrites = 0;
    this.resumeInputs();
    this.resolveFlushWaiters();
    if (active) {
      try {
        active.destroy();
      } catch {
        // already destroyed
      }
    }
  }

  private resumeInputs(): void {
    if (!this.paused) return;
    this.paused = false;
    this.onResume?.();
  }

  private resolveFlushWaiters(): void {
    if (this.flushWaiters.length === 0) return;
    const waiters = this.flushWaiters;
    this.flushWaiters = [];
    for (const resolve of waiters) {
      resolve();
    }
  }
}
