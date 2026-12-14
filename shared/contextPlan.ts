import { estimateTokens } from './contextAccounting.js';
import {
  extractPrimaryToolError,
  orderToolJsonString,
  sanitizeToolArgsForModelHistory,
} from './toolWire.js';

export type PlanMessageContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string; detail?: 'auto' | 'low' | 'high' } }
  | { type: 'video_url'; video_url: { url: string } }
  | { type: 'file'; file: { filename?: string; file_data: string } };

export interface PlanWireToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface PlanWireMessage {
  role: 'user' | 'assistant' | 'tool';
  content: string | PlanMessageContentPart[] | null;
  reasoning_content?: string | null;
  tool_calls?: PlanWireToolCall[];
  tool_call_id?: string;
}

export interface PlanDataRef {
  hash: string;
  mime: string;
  byteSize: number;
}

export interface PlanAttachment {
  id?: string;
  name: string;
  mime: string;
  textContent?: string;
  path?: string;
  dataUrl?: string;
  dataRef?: PlanDataRef;
}

export interface PlanSteer {
  id: string;
  text: string;
  parts?: PlanMessageContentPart[];
  createdAt?: number;
}

export type PlanTurnSegment =
  | { id: string; type: 'text'; text: string }
  | { id: string; type: 'reasoning'; text: string; status?: 'streaming' | 'done' }
  | { id: string; type: 'steer'; text: string; parts?: PlanMessageContentPart[]; at?: number }
  | {
      id: string;
      type: 'tool';
      toolCallId?: string;
      serverName: string;
      toolName: string;
      args?: string;
      summary?: string;
      ok?: boolean;
      toolImages?: Array<{ mime: string; dataUrl?: string; dataRef?: PlanDataRef }>;
    }
  | {
      id: string;
      type: 'compaction';
      beforeTokens?: number;
      afterTokens?: number;
      coveredTurns?: number;
      summary?: string;
      at?: number;
    }
  | {
      id: string;
      type: 'harness_event';
      addonId?: string;
      level?: 'info' | 'warn' | 'block';
      text?: string;
      at?: number;
    };

export interface PlanTurn {
  id: string;
  role: 'user' | 'assistant' | 'system';
  kind?: string;
  content: string;
  mutedMeta?: { content: string };
  reasoning?: string;
  segments?: PlanTurnSegment[];
  steers?: PlanSteer[];
  finishReason?: string;
  attachments?: PlanAttachment[];
  eventAddon?: string;
}

export interface PlanCompactionCheckpoint {
  id: string;
  index: number;
  summary: string;
  coveredTurnIds: string[];
  replacedTokens?: number;
  sourceTokens?: number;
  summaryTokens?: number;
  trigger?: string;
  createdAt: number;
  /** When false, this checkpoint summary is excluded from context injection while its coveredTurnIds stay compacted. Defaults to true. */
  injected?: boolean;
  /** Optional Markdown section titles excluded from context injection for this specific checkpoint. */
  excludedSections?: string[];
}

export interface PlanCompaction {
  summary: string;
  coveredTurnIds: string[];
  replacedTokens?: number;
  trigger?: string;
  createdAt: number;
  checkpoints?: PlanCompactionCheckpoint[];
  /** Optional Markdown section titles excluded from context injection across all checkpoints in this conversation. */
  excludedSections?: string[];
}

export interface CompactionSummarySection {
  heading: string;
  normalizedHeading: string;
  body: string;
  fullBlock: string;
  tokens: number;
}

export const COMPACTION_STANDARD_SECTIONS = [
  'Primary Request and Intent',
  'Key Technical Concepts',
  'Files and Code',
  'Errors and Fixes',
  'Pending Jobs',
  'Goals & Todos',
  'Current Work',
  'Next Step',
  'Critical Context',
] as const;

export interface PlanConversation {
  turns: PlanTurn[];
  compaction?: PlanCompaction;
}

export function attachmentRefWireUrl(hash: string, mime: string): string {
  return `moriko-ref://${mime}/${hash}`;
}

export function normalizeCompactionSectionHeading(heading: string): string {
  return heading.replace(/^#+\s*/, '').trim().toLowerCase();
}

export function parseCompactionSummarySections(summary: string): {
  preamble: string;
  sections: CompactionSummarySection[];
} {
  const lines = (summary ?? '').split(/\r?\n/);
  const preambleLines: string[] = [];
  const rawSections: Array<{ heading: string; bodyLines: string[]; rawLines: string[] }> = [];
  let current: { heading: string; bodyLines: string[]; rawLines: string[] } | null = null;

  for (const line of lines) {
    const match = /^##+\s+(.+?)\s*$/.exec(line);
    if (match) {
      if (current) rawSections.push(current);
      current = {
        heading: match[1].trim(),
        bodyLines: [],
        rawLines: [line],
      };
    } else if (current) {
      current.bodyLines.push(line);
      current.rawLines.push(line);
    } else {
      preambleLines.push(line);
    }
  }
  if (current) rawSections.push(current);

  const sections: CompactionSummarySection[] = rawSections.map((sec) => {
    const fullBlock = sec.rawLines.join('\n').trim();
    return {
      heading: sec.heading,
      normalizedHeading: normalizeCompactionSectionHeading(sec.heading),
      body: sec.bodyLines.join('\n').trim(),
      fullBlock,
      tokens: estimateTokens(fullBlock),
    };
  });

  return {
    preamble: preambleLines.join('\n').trim(),
    sections,
  };
}

export function mergeExcludedSectionLists(
  globalExcluded?: readonly string[],
  localExcluded?: readonly string[],
): string[] {
  if ((!globalExcluded || globalExcluded.length === 0) && (!localExcluded || localExcluded.length === 0)) {
    return [];
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of [...(globalExcluded ?? []), ...(localExcluded ?? [])]) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    const norm = normalizeCompactionSectionHeading(trimmed);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(trimmed);
  }
  return out;
}

export function filterSummaryByExcludedSections(
  summary: string,
  excludedSections?: readonly string[],
): string {
  const trimmed = (summary ?? '').trim();
  if (!trimmed || !excludedSections || excludedSections.length === 0) return trimmed;
  const excludedSet = new Set(
    excludedSections.map((entry) => normalizeCompactionSectionHeading(entry)).filter(Boolean),
  );
  if (excludedSet.size === 0) return trimmed;
  const parsed = parseCompactionSummarySections(trimmed);
  if (parsed.sections.length === 0) return trimmed;
  const blocks: string[] = [];
  if (parsed.preamble) blocks.push(parsed.preamble);
  for (const section of parsed.sections) {
    if (excludedSet.has(section.normalizedHeading)) continue;
    if (section.fullBlock) blocks.push(section.fullBlock);
  }
  return blocks.join('\n\n').trim();
}

export function isCompactionCheckpointInjected(
  checkpoint: Pick<PlanCompactionCheckpoint, 'injected'> | undefined | null,
): boolean {
  return Boolean(checkpoint) && checkpoint?.injected !== false;
}

export function getCompactionCheckpoints<T extends PlanCompactionCheckpoint>(
  compaction: { summary?: string; coveredTurnIds?: string[]; trigger?: string; createdAt: number; checkpoints?: T[] } | undefined,
): T[] {
  if (!compaction) return [];
  if (Array.isArray(compaction.checkpoints) && compaction.checkpoints.length > 0) {
    return compaction.checkpoints;
  }
  if (!compaction.summary) return [];
  return [
    {
      id: 'checkpoint-1',
      index: 1,
      summary: compaction.summary,
      coveredTurnIds: compaction.coveredTurnIds ?? [],
      trigger: compaction.trigger,
      createdAt: compaction.createdAt,
    } as T,
  ];
}

export function getInjectedCompactionCheckpoints<T extends PlanCompactionCheckpoint>(
  compaction: { summary?: string; coveredTurnIds?: string[]; trigger?: string; createdAt: number; checkpoints?: T[] } | undefined,
): T[] {
  return getCompactionCheckpoints(compaction).filter((cp) => isCompactionCheckpointInjected(cp));
}

export function allCoveredTurnIds(compaction: PlanCompaction | undefined): string[] {
  if (!compaction) return [];
  const checkpoints = getCompactionCheckpoints(compaction);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const cp of checkpoints) {
    for (const id of cp.coveredTurnIds ?? []) {
      if (!seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
    }
  }
  for (const id of compaction.coveredTurnIds ?? []) {
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

export function formatCumulativeSummary(
  checkpoints: readonly PlanCompactionCheckpoint[],
  globalExcludedSections?: readonly string[],
): string {
  const active = checkpoints
    .filter((cp) => isCompactionCheckpointInjected(cp))
    .map((cp) => ({
      cp,
      text: filterSummaryByExcludedSections(
        cp.summary,
        mergeExcludedSectionLists(globalExcludedSections, cp.excludedSections),
      ),
    }))
    .filter((entry) => entry.text.length > 0);
  if (active.length === 0) return '';
  if (active.length === 1 && checkpoints.length === 1) return active[0].text;
  return active.map(({ cp, text }) => `[Checkpoint ${cp.index}.0]\n${text}`).join('\n\n---\n\n');
}

export function formatAllCheckpointsSummary(checkpoints: readonly PlanCompactionCheckpoint[]): string {
  if (checkpoints.length === 0) return '';
  if (checkpoints.length === 1) return checkpoints[0].summary;
  return checkpoints.map((cp) => `[Checkpoint ${cp.index}.0]\n${cp.summary}`).join('\n\n---\n\n');
}

export function reasoningFootprint(
  conversation: Pick<PlanConversation, 'turns' | 'compaction'>,
): { turns: number; tokens: number } {
  const covered = new Set(allCoveredTurnIds(conversation.compaction));
  let turns = 0;
  let tokens = 0;
  for (const turn of conversation.turns) {
    if (covered.has(turn.id) || turn.kind === 'compaction' || turn.kind === 'restore') continue;
    const reasoningSegments = (turn.segments ?? []).filter(
      (segment) => segment.type === 'reasoning' && segment.text.trim(),
    );
    if (reasoningSegments.length > 0) {
      turns += 1;
      for (const segment of reasoningSegments) {
        if (segment.type !== 'reasoning') continue;
        tokens += estimateTokens(segment.text);
      }
      continue;
    }
    const legacy = turn.reasoning?.trim() ?? '';
    if (!legacy) continue;
    turns += 1;
    tokens += estimateTokens(legacy);
  }
  return { turns, tokens };
}

export function stripReasoning<T extends PlanTurn>(
  turns: T[],
  coveredTurnIds?: readonly string[],
): { turns: T[]; trimmed: number } {
  const covered = new Set(coveredTurnIds ?? []);
  let trimmed = 0;
  const next = turns.map((turn): T => {
    if (covered.has(turn.id) || turn.kind === 'compaction' || turn.kind === 'restore') {
      return turn;
    }
    const segments = turn.segments ?? [];
    const kept = segments.filter((segment) => segment.type !== 'reasoning');
    const hadReasoning = Boolean(turn.reasoning?.trim()) || kept.length !== segments.length;
    if (!hadReasoning) return turn;
    trimmed += 1;
    return {
      ...turn,
      reasoning: '',
      ...(turn.segments ? { segments: kept } : {}),
    } as T;
  });
  return { turns: trimmed === 0 ? turns : next, trimmed };
}

export const TOOL_ARGS_CHARS = 160;

function toolSegmentState(segment: { summary?: string; ok?: boolean }): string {
  return segment.summary === undefined ? 'running' : segment.ok === false ? 'failed' : 'done';
}

function shortArgs(args: string | undefined): string {
  const trimmed = args?.trim() ?? '';
  if (!trimmed) return '';
  const oneLine = trimmed.replace(/\s+/g, ' ');
  return oneLine.length > TOOL_ARGS_CHARS ? `${oneLine.slice(0, TOOL_ARGS_CHARS)}…` : oneLine;
}

function repairPartialArgs(raw: string): string {
  let work = raw.trim();
  if (!work || work === '{}') return '{}';
  try {
    JSON.parse(work);
    return work;
  } catch {
  }
  if (!work.startsWith('{')) return '{}';
  let inString = false;
  let escaped = false;
  let lastCompleteValueEnd = -1;
  for (let i = 1; i < work.length; i += 1) {
    const char = work[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === '\\') {
      escaped = true;
      continue;
    }
    if (char === '"') {
      inString = !inString;
      continue;
    }
    if (!inString && (char === ',' || char === '}' || char === ']')) lastCompleteValueEnd = i;
  }
  if (lastCompleteValueEnd > 0) work = work.slice(0, lastCompleteValueEnd + 1);
  work = work.replace(/,\s*$/, '');
  const stack: string[] = [];
  let inner = false;
  for (let i = 1; i < work.length; i += 1) {
    const char = work[i];
    if (char === '"') inner = !inner;
    if (inner) continue;
    if (char === '{' || char === '[') {
      stack.push(char === '{' ? '}' : ']');
    } else if (char === '}' || char === ']') {
      stack.pop();
    }
  }
  try {
    const parsed = JSON.parse(work + stack.reverse().join('')) as unknown;
    return parsed && typeof parsed === 'object' ? JSON.stringify(parsed) : '{}';
  } catch {
    return '{}';
  }
}

function wireToolSegment(segment: { toolName: string; args?: string; summary?: string; ok?: boolean }): string {
  const safeArgs =
    segment.ok === false
      ? sanitizeToolArgsForModelHistory(segment.args, false)
      : orderToolJsonString(segment.args ?? '');
  const args = safeArgs === '{}' && segment.ok === false ? '' : shortArgs(safeArgs);
  const header = `[tool ${segment.toolName}${args ? ` ${args}` : ''} — ${toolSegmentState(segment)}]`;
  const rawSummary = segment.summary?.trim() ?? '';
  const summary = segment.ok === false && rawSummary ? extractPrimaryToolError(rawSummary) : rawSummary;
  return summary ? `${header}\n${summary}` : header;
}

export function wireTurnText(turn: Pick<PlanTurn, 'content' | 'reasoning' | 'segments'>): string {
  if (turn.segments?.length) {
    const parts: string[] = [];
    for (const segment of turn.segments) {
      if (segment.type === 'text' && segment.text.trim()) {
        parts.push(segment.text);
      } else if (segment.type === 'reasoning') {
        continue;
      } else if (segment.type === 'steer') {
        if (segment.text.trim()) parts.push(`User (steered mid-run): ${segment.text.trim()}`);
      } else if (segment.type === 'tool') {
        parts.push(wireToolSegment(segment));
      }
    }
    if (parts.length) return parts.join('\n');
  }
  return turn.content ?? '';
}

export function appendWireTurnStop(turn: Pick<PlanTurn, 'finishReason'>): string {
  return turn.finishReason === 'user_stop'
    ? '\n[The generation above was stopped by the user. That task is ENDED — do not resume or continue it. Respond to the newest user message only.]'
    : '';
}

const STEER_WIRE_PREFIX = '[User steered mid-run]';

function steerWireBody(notes: string): string {
  const body = notes.trim();
  return body ? `${STEER_WIRE_PREFIX}\n\n${body}` : STEER_WIRE_PREFIX;
}

function toolResultContent(summary: string): string {
  return summary.trim() ? summary : '(no output)';
}

function isSyntheticHarnessKickSegment(segment: { serverName?: string; toolName?: string }): boolean {
  return segment.serverName === 'Harness' && segment.toolName === 'mute_eos_blocked';
}

function wireNameForSegment(segment: { serverName: string; toolName: string }): string | null {
  if (!segment.toolName || isSyntheticHarnessKickSegment(segment)) return null;
  if (segment.serverName === 'Workspace') return `agent__${segment.toolName}`;
  if (segment.serverName && segment.serverName !== '?') {
    return `mcp__${segment.serverName}__${segment.toolName}`;
  }
  return null;
}

export function wireUserContent(turn: Pick<PlanTurn, 'content' | 'attachments'>): PlanWireMessage['content'] {
  const baseText = turn.content ?? '';
  if (!turn.attachments || turn.attachments.length === 0) return baseText;
  const parts: PlanMessageContentPart[] = [];
  if (baseText.trim()) parts.push({ type: 'text', text: baseText });
  for (const attachment of turn.attachments) {
    if (attachment.textContent !== undefined) {
      if (attachment.path) {
        parts.push({
          type: 'text',
          text: `[Attached file: ${attachment.name}]\nPath: ${attachment.path}\n\nThe content is NOT included — use the read tool on the path above when you need it.`,
        });
      } else {
        parts.push({
          type: 'text',
          text: `[Attached file: ${attachment.name}]\n${attachment.textContent}`,
        });
      }
    } else if (attachment.mime.startsWith('image/')) {
      const url = attachment.dataRef
        ? attachmentRefWireUrl(attachment.dataRef.hash, attachment.dataRef.mime)
        : attachment.dataUrl;
      if (url) parts.push({ type: 'image_url', image_url: { url } });
    } else if (attachment.mime.startsWith('video/')) {
      const url = attachment.dataRef
        ? attachmentRefWireUrl(attachment.dataRef.hash, attachment.dataRef.mime)
        : attachment.dataUrl;
      if (url) parts.push({ type: 'video_url', video_url: { url } });
    } else {
      const data = attachment.dataRef
        ? attachmentRefWireUrl(attachment.dataRef.hash, attachment.dataRef.mime)
        : attachment.dataUrl;
      if (data) {
        parts.push({
          type: 'file',
          file: { filename: attachment.name, file_data: data },
        });
      }
    }
  }
  return parts.length > 0 ? parts : baseText;
}

export function steerPartsToContent(
  entry: Pick<PlanSteer, 'text' | 'parts'>,
): PlanWireMessage['content'] {
  if (entry.parts && entry.parts.length > 0) {
    const parts: PlanMessageContentPart[] = [];
    for (const part of entry.parts) {
      if (part.type === 'text') {
        if (part.text) parts.push({ type: 'text', text: part.text });
      } else if (part.type === 'image_url') {
        parts.push({ type: 'image_url', image_url: { url: part.image_url.url } });
      } else if (part.type === 'video_url') {
        parts.push({ type: 'video_url', video_url: { url: part.video_url.url } });
      } else {
        parts.push({
          type: 'file',
          file: { filename: part.file.filename, file_data: part.file.file_data },
        });
      }
    }
    if (parts.length > 0) return parts;
  }
  return entry.text ?? '';
}

export function steerIdsInSegments(turn: Pick<PlanTurn, 'segments'>): Set<string> {
  const ids = new Set<string>();
  for (const segment of turn.segments ?? []) {
    if (segment.type === 'steer' && segment.id) ids.add(segment.id);
  }
  return ids;
}

export function unemittedTurnSteers<T extends PlanSteer>(turn: {
  segments?: PlanTurnSegment[];
  steers?: T[];
}): T[] {
  const inline = steerIdsInSegments(turn);
  return (turn.steers ?? []).filter(
    (entry) => !inline.has(entry.id) && Boolean(entry.parts?.length || entry.text.trim()),
  );
}

function steerWireContent(entry: { text: string; parts?: PlanSteer['parts'] }): PlanWireMessage['content'] {
  const content = steerPartsToContent(entry);
  if (typeof content === 'string') return steerWireBody(content);
  const parts: PlanMessageContentPart[] = [...(content ?? [])];
  const textAt = parts.findIndex((part) => part.type === 'text');
  if (textAt >= 0) {
    const textPart = parts[textAt] as { type: 'text'; text: string };
    parts[textAt] = { type: 'text', text: steerWireBody(textPart.text) };
  } else {
    parts.unshift({ type: 'text', text: STEER_WIRE_PREFIX });
  }
  return parts;
}

export function wireMessages(
  turn: Pick<PlanTurn, 'content' | 'reasoning' | 'segments' | 'steers' | 'finishReason'>,
): PlanWireMessage[] {
  const segments = turn.segments;
  if (!segments || segments.length === 0) {
    const reasoning = (turn.reasoning ?? '').trim();
    return [
      {
        role: 'assistant',
        content: wireTurnText(turn),
        ...(reasoning ? { reasoning_content: reasoning } : {}),
      },
    ];
  }

  const messages: PlanWireMessage[] = [];
  let pendingText = '';
  let pendingReasoning = '';
  const reasoningField = (): { reasoning_content?: string } => {
    const reasoning = pendingReasoning.trim();
    pendingReasoning = '';
    return reasoning ? { reasoning_content: reasoning } : {};
  };
  let pendingCalls: Array<{
    id: string;
    wireName: string;
    args: string;
    ok?: boolean;
    result: string | undefined;
    images?: Array<{ mime: string; dataUrl?: string; dataRef?: PlanDataRef }>;
  }> = [];
  let emittedNative = false;
  let sawSteer = false;

  const flushRound = (): void => {
    if (pendingCalls.length === 0) {
      if (pendingText.trim()) {
        messages.push({ role: 'assistant', content: pendingText, ...reasoningField() });
      } else {
        const reasoningOnly = reasoningField();
        if (reasoningOnly.reasoning_content) {
          messages.push({ role: 'assistant', content: '', ...reasoningOnly });
        }
      }
      pendingText = '';
      return;
    }
    const native = pendingCalls.every((call) => call.id && call.result !== undefined);
    if (!native) {
      const parts: string[] = [];
      if (pendingText.trim()) parts.push(pendingText.trim());
      for (const call of pendingCalls) {
        parts.push(
          wireToolSegment({
            toolName: call.wireName,
            args: call.ok === false ? call.args : repairPartialArgs(call.args),
            summary: call.result,
            ok: call.ok,
          }),
        );
      }
      if (parts.length) {
        messages.push({ role: 'assistant', content: parts.join('\n'), ...reasoningField() });
      } else {
        const reasoningOnly = reasoningField();
        if (reasoningOnly.reasoning_content) {
          messages.push({ role: 'assistant', content: '', ...reasoningOnly });
        }
      }
      pendingText = '';
      pendingCalls = [];
      return;
    }
    emittedNative = true;
    messages.push({
      role: 'assistant',
      content: pendingText.trim() ? pendingText : '',
      ...reasoningField(),
      tool_calls: pendingCalls.map((call) => ({
        id: call.id,
        type: 'function' as const,
        function: {
          name: call.wireName,
          arguments:
            call.ok === false
              ? sanitizeToolArgsForModelHistory(
                  call.args || '{}',
                  false,
                  /Missing required argument|must be of type|must be an integer/i.test(call.result ?? '')
                    ? 'schema_error'
                    : undefined,
                )
              : orderToolJsonString(repairPartialArgs(call.args || '{}')),
        },
      })),
    });
    for (const call of pendingCalls) {
      const images = call.images ?? [];
      const rawResult = call.result ?? '';
      const text = toolResultContent(
        call.ok === false ? extractPrimaryToolError(rawResult) : rawResult,
      );
      messages.push({
        role: 'tool',
        content: images.length
          ? [
              { type: 'text', text },
              ...images.map((image) => ({
                type: 'image_url' as const,
                image_url: {
                  url: image.dataRef
                    ? attachmentRefWireUrl(image.dataRef.hash, image.dataRef.mime)
                    : (image.dataUrl ?? ''),
                },
              })),
            ]
          : text,
        tool_call_id: call.id,
      });
    }
    pendingText = '';
    pendingCalls = [];
  };

  for (const segment of segments) {
    if (segment.type === 'text') {
      if (pendingCalls.length > 0) flushRound();
      pendingText += segment.text;
    } else if (segment.type === 'reasoning') {
      if (pendingCalls.length > 0) flushRound();
      pendingReasoning += segment.text;
    } else if (segment.type === 'steer') {
      flushRound();
      if (segment.text.trim() || segment.parts?.length) {
        messages.push({
          role: 'user',
          content: steerWireContent({ text: segment.text, parts: segment.parts }),
        });
        sawSteer = true;
      }
    } else if (segment.type === 'tool') {
      if (isSyntheticHarnessKickSegment(segment)) {
        flushRound();
        const kickText = segment.summary?.trim();
        if (kickText) {
          messages.push({ role: 'user', content: kickText });
          sawSteer = true;
        }
        continue;
      }
      const wireName = wireNameForSegment(segment);
      if (!wireName) {
        pendingText += `${wireToolSegment(segment)}\n`;
        continue;
      }
      pendingCalls.push({
        id: segment.toolCallId ?? '',
        wireName,
        args: segment.args?.trim() || '{}',
        ok: segment.ok,
        result: segment.summary === undefined ? undefined : segment.summary,
        images: segment.toolImages,
      });
    }
  }
  flushRound();

  if (!emittedNative && !sawSteer) {
    const flat = wireTurnText(turn);
    const segmentsReasoning = (turn.segments ?? [])
      .filter((segment) => segment.type === 'reasoning')
      .map((segment) => segment.text)
      .join('');
    const reasoning = (segmentsReasoning || (turn.reasoning ?? '')).trim();
    return [
      {
        role: 'assistant',
        content: flat + appendWireTurnStop(turn),
        ...(reasoning ? { reasoning_content: reasoning } : {}),
      },
    ];
  }
  if (turn.finishReason === 'user_stop') {
    messages.push({ role: 'assistant', content: appendWireTurnStop(turn).trim() });
  }
  return messages;
}

export interface ContextPlan<M extends PlanWireMessage = PlanWireMessage> {
  messages: M[];
  tags: Array<string | null>;
  coveredTurnIds: string[];
  hasSummary: boolean;
  compactionSummary: string | null;
}

export function contextPlan<M extends PlanWireMessage = PlanWireMessage>(
  conversation: PlanConversation,
): ContextPlan<M> {
  const compaction = conversation.compaction;
  const checkpoints = getCompactionCheckpoints(compaction);
  const coveredList = allCoveredTurnIds(compaction);
  const covered = new Set(coveredList);
  const messages: M[] = [];
  const tags: Array<string | null> = [];
  const formattedSummary =
    checkpoints.length > 0 ? formatCumulativeSummary(checkpoints, compaction?.excludedSections) : '';
  const compactionSummary = formattedSummary ? formattedSummary : null;

  const turns = conversation.turns ?? [];
  for (let index = 0; index < turns.length; index += 1) {
    const turn = turns[index];
    if (covered.has(turn.id)) continue;
    if (turn.role !== 'user' && turn.role !== 'assistant') continue;
    if (turn.kind === 'compaction' || turn.kind === 'restore') continue;
    const hasWork = Boolean(turn.content?.trim() || turn.reasoning?.trim() || turn.segments?.length);
    if (!hasWork) continue;
    if (turn.kind === 'probation') continue;
    // A muted turn keeps its place here: the withheld prose lives in mutedMeta
    // (turn.content stays empty), so skipping the whole turn would erase real
    // tool calls and reasoning from the model's history.

    if (turn.kind === 'harness-event') {
      const addon = turn.eventAddon ?? 'addon';
      const sourceLabel =
        addon === 'harness-config'
          ? 'an automated harness configuration notification'
          : 'an automated addon event';
      messages.push({
        role: 'user',
        content: `[Harness event · ${addon}] ${turn.content.replace(/^\[[^\]]+\] \[[^\]]+\] /, '')}\n(The line above is ${sourceLabel}, NOT a user message.)`,
      } as M);
      tags.push(turn.id);
      continue;
    }

    if (turn.role === 'user') {
      messages.push({ role: 'user', content: wireUserContent(turn) } as M);
      tags.push(turn.id);
      for (const entry of unemittedTurnSteers(turn)) {
        messages.push({ role: 'user', content: steerWireContent(entry) } as M);
        tags.push(turn.id);
      }
      continue;
    }
    for (const message of wireMessages(turn)) {
      messages.push(message as M);
      tags.push(turn.id);
    }
    const assistantSteers = unemittedTurnSteers(turn);
    if (assistantSteers.length > 0) {
      for (const entry of assistantSteers) {
        messages.push({ role: 'user', content: steerWireContent(entry) } as M);
        tags.push(turn.id);
      }
    }
  }

  return {
    messages,
    tags,
    coveredTurnIds: coveredList,
    hasSummary: Boolean(compactionSummary),
    compactionSummary,
  };
}
