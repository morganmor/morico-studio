import { existsSync, readFileSync } from 'node:fs';
import { access, appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

import { reasoningReconDir } from '../paths.js';
import { safeSession } from '../textUtil.js';

export interface ReasoningReconEntry {
  sessionId?: string;
  blockId?: string;
  model?: string;
  text: string;
  at?: number;
}

const MAX_TRACKED_SESSIONS = 256;

let dirReadyPromise: Promise<void> | null = null;
const initializedFiles = new Set<string>();
const blockCounters = new Map<string, number>();
const writeQueues = new Map<string, Promise<void>>();

function normalizeSession(sessionId?: string): string {
  const trimmed = sessionId?.trim() ?? '';
  return trimmed ? safeSession(trimmed) : 'default';
}

export function reasoningReconFilePath(sessionId?: string): string {
  return path.join(reasoningReconDir, `${normalizeSession(sessionId)}.md`);
}

function ensureReconDir(): Promise<void> {
  if (!dirReadyPromise) {
    dirReadyPromise = mkdir(reasoningReconDir, { recursive: true })
      .then(() => undefined)
      .catch(() => {
        dirReadyPromise = null;
      });
  }
  return dirReadyPromise;
}

function formatTimestamp(epochMs: number): string {
  const d = new Date(epochMs);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function cleanReasoningMarkdown(raw: string): string {
  return raw
    .replace(/\r\n?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function nextBlockNumber(key: string): number {
  const next = (blockCounters.get(key) ?? 0) + 1;
  if (blockCounters.size >= MAX_TRACKED_SESSIONS && !blockCounters.has(key)) {
    const oldest = blockCounters.keys().next().value;
    if (typeof oldest === 'string') {
      blockCounters.delete(oldest);
      initializedFiles.delete(oldest);
    }
  }
  blockCounters.set(key, next);
  return next;
}

function buildHeader(sessionLabel: string, model: string | undefined, at: number): string {
  const lines = [
    `# Reasoning Recon — \`${sessionLabel}\``,
    '',
    ...(model ? [`- **Model:** \`${model}\``] : []),
    `- **Started:** \`${formatTimestamp(at)}\``,
    '',
    '---',
    '',
  ];
  return lines.join('\n');
}

function buildBlockSection(seq: number, at: number, model: string | undefined, body: string): string {
  const metaParts = [`#${seq}`, `\`${formatTimestamp(at)}\``];
  if (model) metaParts.push(`\`${model}\``);
  return `\n## Reasoning ${metaParts.join(' · ')}\n\n${body}\n\n---\n`;
}

export function appendReasoningRecon(entry: ReasoningReconEntry): void {
  const cleaned = cleanReasoningMarkdown(entry.text);
  if (!cleaned) return;

  const key = normalizeSession(entry.sessionId);
  const file = path.join(reasoningReconDir, `${key}.md`);
  const at = typeof entry.at === 'number' && Number.isFinite(entry.at) ? entry.at : Date.now();
  const model = entry.model?.trim() || undefined;
  const seq = nextBlockNumber(key);
  const section = buildBlockSection(seq, at, model, cleaned);

  const prev = writeQueues.get(key) ?? Promise.resolve();
  const task = prev
    .then(async () => {
      await ensureReconDir();
      let payload = section;
      if (!initializedFiles.has(key)) {
        let alreadyExists = false;
        try {
          await access(file);
          alreadyExists = true;
        } catch {
          alreadyExists = false;
        }
        initializedFiles.add(key);
        if (!alreadyExists) {
          payload = buildHeader(entry.sessionId?.trim() || key, model, at) + section.trimStart();
        }
      }
      await appendFile(file, payload, 'utf8');
    })
    .catch(() => undefined);

  writeQueues.set(key, task);
  void task.finally(() => {
    if (writeQueues.get(key) === task) {
      writeQueues.delete(key);
    }
  });
}

export async function flushReasoningRecon(sessionId?: string): Promise<void> {
  if (sessionId !== undefined) {
    const pending = writeQueues.get(normalizeSession(sessionId));
    if (pending) await pending;
    return;
  }
  await Promise.all([...writeQueues.values()]);
}

export function readReasoningRecon(sessionId: string): {
  path: string;
  exists: boolean;
  content: string;
} {
  const file = reasoningReconFilePath(sessionId);
  if (!existsSync(file)) {
    return { path: file, exists: false, content: '' };
  }
  try {
    return { path: file, exists: true, content: readFileSync(file, 'utf8') };
  } catch {
    return { path: file, exists: false, content: '' };
  }
}
