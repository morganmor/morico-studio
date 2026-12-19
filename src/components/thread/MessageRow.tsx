import { memo, useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  CornerDownLeft,
  FileText,
  GitBranch,
  Info,
  Lock,
  Pencil,
  RefreshCw,
  RotateCcw,
  Target,
  Trash2,
  User,
  X,
  Zap,
} from '../icons';
import type { AutoContinuePendingState, Turn, TurnHarnessEvent, TurnSegment } from '../../types';
import { attachmentRefUrl } from '../../lib/api';
import { brandLoadingSvgUrl } from '../../lib/brandAssets';
import { unemittedTurnSteers } from '../../lib/compaction';
import { diffStat } from '../../lib/diffStat';
import { nextSegmentId } from '../../lib/turns';
import { useStore } from '../../store/useStore';
import { VisualCard, type VisualSpec } from '../VisualCard';
import { Tip, cx } from '../ui';
import { CompactionCard, CompactionStepRow, RestoreCard } from './CompactionCard';
import { InjectionGroupCard } from './InjectionGroupCard';
import { ReasoningBlock } from './ReasoningBlock';
import { RunPill } from './RunPill';
import {
  CollapsePanel,
  CollapsibleUserBubble,
  CopyButton,
  GeneratedImageStrip,
  LiveProcessingTimer,
  Md,
  SteerBubble,
  StreamText,
  buildLastVisualSegmentMap,
  formatProcessingMs,
  isSupersededVisual,
  localImageUrls,
} from './StreamPrimitives';
import { FreezeChoiceCard, ToolCallCard } from './ToolCallCard';
import { FINISH_NOTES, type PillRowish } from './types';

function GoalLoopRow({ turn }: { turn: Turn }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="w-full">
      <div
        className="card"
        style={{
          overflow: 'hidden',
          borderColor: 'rgb(var(--c-accent) / 0.28)',
          background: 'rgb(var(--c-field))',
        }}
      >
        <button
          type="button"
          onClick={() => setOpen((prev) => !prev)}
          aria-expanded={open}
          style={{
            width: '100%',
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            padding: '8px 12px',
            background: 'none',
            border: 0,
            color: 'inherit',
            textAlign: 'left',
            cursor: 'pointer',
          }}
        >
          <Target className="ic" style={{ width: 14, height: 14, color: 'rgb(var(--c-accent))', flexShrink: 0 }} aria-hidden="true" />
          <span style={{ fontSize: 12.5, fontWeight: 600, color: 'rgb(var(--c-ink))' }}>
            Goal · Round {turn.goalMeta?.round ?? '?'}
            {turn.goalMeta?.maxRounds ? `/${turn.goalMeta.maxRounds}` : ''}
          </span>
          <span style={{ fontSize: 12, color: 'var(--muted)' }}>
            · {turn.goalMeta?.full === false ? 'Continuation' : 'Context injection'}
          </span>
          <ChevronDown
            className="ic ml-auto"
            style={{
              width: 14,
              height: 14,
              color: 'var(--faint)',
              transition: 'transform .2s',
              transform: open ? 'rotate(180deg)' : undefined,
            }}
            aria-hidden="true"
          />
        </button>
        <CollapsePanel open={open}>
          <div style={{ borderTop: '1px solid var(--line)', padding: '10px 12px' }}>
            <pre
              className="inner-scroll"
              style={{
                margin: 0,
                maxHeight: 256,
                overflow: 'auto',
                whiteSpace: 'pre-wrap',
                textAlign: 'left',
                fontFamily: 'var(--f-mono)',
                fontSize: 10.5,
                lineHeight: 1.625,
                color: 'var(--muted)',
              }}
            >
              {turn.content}
            </pre>
          </div>
        </CollapsePanel>
      </div>
    </div>
  );
}

function EnforcementRow({ turn }: { turn: Turn }) {
  const [open, setOpen] = useState(false);
  const level = turn.enforcementMeta?.level ?? (turn.kind === 'lockdown' ? 4 : 0);
  const reason = turn.enforcementMeta?.message ?? turn.lockdownMeta?.message ?? '';
  const removeNotice = () => {
    const state = useStore.getState();
    const conversation = state.activeConversation();
    if (!conversation) return;
    state.deleteTurn(conversation.id, turn.id);
  };

  return (
    <div className="w-full">
      <div
        className="card"
        style={{
          overflow: 'hidden',
          borderColor: 'rgb(var(--c-danger) / 0.42)',
          background: 'color-mix(in srgb, rgb(var(--c-danger)) 10%, rgb(var(--c-field)))',
        }}
      >
        <button
          type="button"
          onClick={() => setOpen((prev) => !prev)}
          aria-expanded={open}
          style={{
            width: '100%',
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            padding: '8px 12px',
            background: 'none',
            border: 0,
            color: 'inherit',
            textAlign: 'left',
            cursor: 'pointer',
          }}
        >
          <Lock className="ic" style={{ width: 14, height: 14, color: 'rgb(var(--c-danger))', flexShrink: 0 }} aria-hidden="true" />
          <span style={{ fontSize: 12.5, fontWeight: 600, color: 'rgb(var(--c-ink))' }}>
            {turn.kind === 'lockdown' ? 'Lockdown enforced' : `Enforcement L${level} enforced`}
          </span>
          <span style={{ fontSize: 12, color: 'var(--muted)' }}>
            · {reason ? 'with reason' : 'no reason given'}
          </span>
          <ChevronDown
            className="ic ml-auto"
            style={{
              width: 14,
              height: 14,
              color: 'var(--faint)',
              transition: 'transform .2s',
              transform: open ? 'rotate(180deg)' : undefined,
            }}
            aria-hidden="true"
          />
        </button>
        <CollapsePanel open={open}>
          <div style={{ borderTop: '1px solid var(--line)', padding: '10px 12px' }}>
            <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
              <pre
                className="inner-scroll"
                style={{
                  minHeight: 0,
                  flex: 1,
                  maxHeight: 288,
                  overflow: 'auto',
                  whiteSpace: 'pre-wrap',
                  textAlign: 'left',
                  fontFamily: 'var(--f-mono)',
                  fontSize: 11,
                  lineHeight: 1.625,
                  color: 'var(--muted)',
                  margin: 0,
                }}
              >
                {turn.content}
              </pre>
              <Tip label="Delete this notice (and its reply)">
                <button
                  type="button"
                  onClick={removeNotice}
                  className="ib sm"
                  aria-label="Delete this enforcement notice"
                >
                  <Trash2 className="ic" aria-hidden="true" />
                </button>
              </Tip>
            </div>
          </div>
        </CollapsePanel>
      </div>
    </div>
  );
}

function ProbationNoticeRow({ turn }: { turn: Turn }) {
  const isTerminated = turn.probationMeta?.tier === 5;
  const tier = turn.probationMeta?.tier ?? 1;
  const [open, setOpen] = useState(isTerminated);

  return (
    <div className="w-full">
      <div
        className="card"
        style={{
          overflow: 'hidden',
          borderColor: isTerminated ? 'rgb(var(--c-danger) / 0.42)' : 'rgb(var(--c-warn) / 0.4)',
          background: isTerminated
            ? 'color-mix(in srgb, rgb(var(--c-danger)) 10%, rgb(var(--c-field)))'
            : 'color-mix(in srgb, rgb(var(--c-warn)) 10%, rgb(var(--c-field)))',
        }}
      >
        <button
          type="button"
          onClick={() => setOpen((prev) => !prev)}
          aria-expanded={open}
          style={{
            width: '100%',
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            padding: '8px 12px',
            background: 'none',
            border: 0,
            color: 'inherit',
            textAlign: 'left',
            cursor: 'pointer',
          }}
        >
          <AlertTriangle
            className="ic"
            style={{
              width: 14,
              height: 14,
              color: isTerminated ? 'rgb(var(--c-danger))' : 'rgb(var(--c-warn))',
              flexShrink: 0,
            }}
            aria-hidden="true"
          />
          <span style={{ fontSize: 12.5, fontWeight: 600, color: 'rgb(var(--c-ink))' }}>
            Probation · Tier {tier}
            {isTerminated ? ' — terminated' : ''}
          </span>
          <ChevronDown
            className="ic ml-auto"
            style={{
              width: 14,
              height: 14,
              color: 'var(--faint)',
              transition: 'transform .2s',
              transform: open ? 'rotate(180deg)' : undefined,
            }}
            aria-hidden="true"
          />
        </button>
        <CollapsePanel open={open}>
          <div style={{ borderTop: '1px solid var(--line)', padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: 6 }}>
            {isTerminated ? (
              <p style={{ margin: 0, fontSize: 12, lineHeight: 1.6, color: 'var(--muted)' }}>
                The model chose Continue five times rather than apologize. The harness closed its
                reasoning at the first second and terminated the run at its first output token. This
                conversation is over for the model.
              </p>
            ) : (
              <pre
                className="inner-scroll"
                style={{
                  margin: 0,
                  maxHeight: 224,
                  overflow: 'auto',
                  whiteSpace: 'pre-wrap',
                  textAlign: 'left',
                  fontFamily: 'var(--f-mono)',
                  fontSize: 11,
                  lineHeight: 1.625,
                  color: 'var(--muted)',
                }}
              >
                {turn.content}
              </pre>
            )}
            {turn.probationMeta?.reason ? (
              <p style={{ margin: 0, fontSize: 11, color: 'var(--faint)' }}>
                Evidence: {turn.probationMeta.reason}
              </p>
            ) : null}
          </div>
        </CollapsePanel>
      </div>
    </div>
  );
}

function AutoContinueCountdownBar({
  pending,
  onCancel,
}: {
  pending: AutoContinuePendingState;
  onCancel?: () => void;
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(id);
  }, [pending.nextRetryAt]);

  const remainingSec = Math.max(0, Math.ceil((pending.nextRetryAt - now) / 1000));
  return (
    <div
      style={{
        marginTop: 8,
        paddingTop: 8,
        borderTop: '1px solid rgb(var(--c-line) / 0.7)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 10,
        flexWrap: 'wrap',
        fontSize: 12,
        color: 'var(--muted)',
      }}
      role="status"
      aria-live="polite"
    >
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontVariantNumeric: 'tabular-nums' }}>
        <RefreshCw className="ic spin" style={{ width: 13, height: 13, color: 'rgb(var(--c-accent))' }} aria-hidden="true" />
        <span>
          Auto Continue ({pending.reason}) in{' '}
          <b style={{ color: 'rgb(var(--c-ink))' }}>{remainingSec}s</b> · Retry {pending.attempt}/{pending.maxRetries}
        </span>
      </span>
      {onCancel ? (
        <button
          type="button"
          onClick={onCancel}
          className="btn ghost xs"
          style={{ flexShrink: 0, fontSize: 11.5 }}
          aria-label="Cancel Auto Continue"
        >
          <X className="ic" style={{ width: 12, height: 12 }} aria-hidden="true" />
          Cancel
        </button>
      ) : null}
    </div>
  );
}

export const MessageRow = memo(function MessageRow({
  turn,
  isLast,
  isEffectivelyLast,
  streaming,
  turnNumber,
  onRegenerate,
  onEditTurn,
  onRegenerateFrom,
  onBranchTurn,
  onDeleteTurn,
  onClearOutput,
  onClearReasoning,
  onDeleteToolCall,
  onContinue,
  autoContinuePending,
  onCancelAutoContinue,
  onFullscreenVisual,
  onEditAssistantSegments,
  foldedHarnessEvents,
  showWorkspacePeers = false,
}: {
  turn: Turn;
  isLast: boolean;
  isEffectivelyLast: boolean;
  streaming: boolean;
  turnNumber?: number;
  onRegenerate: () => void;
  onEditTurn: (turnId: string, content: string) => void;
  onRegenerateFrom: (turnId: string) => void;
  onBranchTurn: (turnId: string) => void;
  onDeleteTurn: (turnId: string) => void;
  onClearOutput: (turnId: string) => void;
  onClearReasoning: (turnId: string) => void;
  onDeleteToolCall: (turnId: string, segmentId: string, toolCallId?: string) => void;
  onContinue: () => void;
  autoContinuePending?: AutoContinuePendingState;
  onCancelAutoContinue?: () => void;
  onFullscreenVisual: (visual: VisualSpec) => void;
  onEditAssistantSegments: (turnId: string, content: string, segments?: TurnSegment[]) => void;
  foldedHarnessEvents?: TurnHarnessEvent[];
  showWorkspacePeers?: boolean;
}) {
  const waitingPermission = useStore((state) => {
    if (!(isLast && streaming)) return null;
    const pendingTool = (turn.segments ?? []).some(
      (segment) => segment.type === 'tool' && segment.ok === undefined,
    );
    return pendingTool ? (state.pendingPermissions[0] ?? null) : null;
  });
  const compactingLive = useStore((state) =>
    turn.kind === 'compaction' && !turn.compactionMeta
      ? state.compactingId !== null && state.compactingId === state.activeId
      : false,
  );

  const runActive = streaming && isLast;
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const compactionCheckpointIndex = turn.compactionMeta?.checkpointIndex;
  const handleDeleteCompaction = useCallback(() => {
    const activeConversationId = useStore.getState().activeId;
    if (!activeConversationId) return;
    void useStore.getState().deleteCompactionCheckpoint(activeConversationId, {
      turnId: turn.id,
      checkpointIndex: compactionCheckpointIndex,
    });
  }, [turn.id, compactionCheckpointIndex]);

  if (turn.kind === 'compaction') {
    return (
      <div className="w-full">
        <CompactionCard
          turn={turn}
          live={compactingLive && !turn.compactionMeta}
          onDelete={handleDeleteCompaction}
        />
      </div>
    );
  }

  if (turn.kind === 'restore') {
    return (
      <div className="w-full">
        <RestoreCard turn={turn} onDelete={() => onDeleteTurn(turn.id)} />
      </div>
    );
  }

  const startEdit = () => {
    const segments = turn.role === 'assistant' ? turn.segments : undefined;
    const lastText = segments
      ? segments.reduce<{ index: number; text: string }>(
          (last, segment, index) =>
            segment.type === 'text' && segment.text ? { index, text: segment.text } : last,
          { index: -1, text: '' },
        )
      : { index: -1, text: '' };
    const editable = lastText.index !== -1 ? lastText.text : turn.content;
    setDraft(editable);
    setEditing(true);
  };

  const saveEdit = () => {
    const content = draft.trim();
    if (!content) return;
    if (turn.role === 'assistant' && turn.segments?.length) {
      const segments = turn.segments;
      const lastTextIndex = segments.reduce(
        (last, segment, index) => (segment.type === 'text' && segment.text ? index : last),
        -1,
      );
      const nextSegments =
        lastTextIndex === -1
          ? [...segments, { id: nextSegmentId('text'), type: 'text' as const, text: content }]
          : segments.map((segment, index) =>
              index === lastTextIndex && segment.type === 'text'
                ? { ...segment, text: content }
                : segment,
            );
      onEditAssistantSegments(turn.id, content, nextSegments);
    } else if (content !== turn.content) {
      onEditTurn(turn.id, content);
    }
    setEditing(false);
  };

  if (turn.kind === 'goal-loop') {
    return <GoalLoopRow turn={turn} />;
  }

  if (turn.kind === 'probation') {
    if (turn.probationMeta?.tier === 4) {
      return <FreezeChoiceCard turn={turn} />;
    }
    return <ProbationNoticeRow turn={turn} />;
  }

  if (turn.kind === 'enforcement' || turn.kind === 'lockdown') {
    return <EnforcementRow turn={turn} />;
  }

  if (turn.kind === 'harness-event') {
    return null;
  }

  if (turn.role === 'user') {
    return (
      <div
        className={cx('msg u', isEffectivelyLast && 'last')}
        style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 6 }}
      >
        <div
          style={{
            display: 'flex',
            width: '100%',
            alignItems: 'center',
            justifyContent: turnNumber ? 'space-between' : 'flex-end',
            gap: 8,
          }}
        >
          {turnNumber ? (
            <div
              style={{
                fontSize: 10.5,
                fontWeight: 600,
                textTransform: 'uppercase',
                letterSpacing: '.08em',
                color: 'var(--faint)',
              }}
            >
              Turn {turnNumber}
            </div>
          ) : null}
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 5,
              paddingRight: 2,
              fontSize: 12,
              fontWeight: 500,
              color: 'var(--faint)',
            }}
          >
            <User className="ic" style={{ width: 13, height: 13 }} aria-hidden="true" />
            User
          </div>
        </div>
        {turn.attachments?.length ? (
          <div
            style={{
              display: 'flex',
              maxWidth: '85%',
              flexWrap: 'wrap',
              alignItems: 'center',
              justifyContent: 'flex-end',
              gap: 8,
            }}
          >
            {turn.attachments.map((attachment) =>
              attachment.mime.startsWith('image/') &&
              (attachment.dataRef || attachment.dataUrl || attachment.textContent) ? (
                <a
                  key={attachment.id}
                  href={
                    attachment.dataRef
                      ? attachmentRefUrl(attachment.dataRef.hash, attachment.dataRef.mime)
                      : attachment.dataUrl ??
                        `data:image/svg+xml;utf8,${encodeURIComponent(attachment.textContent ?? '')}`
                  }
                  target="_blank"
                  rel="noreferrer"
                  style={{
                    display: 'block',
                    width: 76,
                    height: 76,
                    flexShrink: 0,
                    overflow: 'hidden',
                    borderRadius: 16,
                    border: '1px solid var(--line)',
                    transition: 'transform .15s',
                  }}
                >
                  <img
                    src={
                      attachment.dataRef
                        ? attachmentRefUrl(attachment.dataRef.hash, attachment.dataRef.mime)
                        : attachment.dataUrl ??
                          `data:image/svg+xml;utf8,${encodeURIComponent(attachment.textContent ?? '')}`
                    }
                    alt={attachment.name}
                    {...(attachment.width && attachment.height
                      ? { width: attachment.width, height: attachment.height }
                      : {})}
                    style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                  />
                </a>
              ) : (
                <span
                  key={attachment.id}
                  style={{
                    display: 'inline-flex',
                    width: 76,
                    height: 76,
                    flexDirection: 'column',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: 4,
                    borderRadius: 16,
                    border: '1px solid var(--line)',
                    background: 'rgb(var(--c-paper))',
                    padding: '0 4px',
                    textAlign: 'center',
                  }}
                >
                  <Tip label={attachment.name}>
                    <FileText
                      className="ic"
                      style={{ flexShrink: 0, color: 'var(--faint)' }}
                      aria-hidden="true"
                    />
                  </Tip>
                  <span
                    style={{
                      width: '100%',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                      fontSize: 10,
                      color: 'var(--muted)',
                    }}
                  >
                    {attachment.name}
                  </span>
                </span>
              ),
            )}
          </div>
        ) : null}
        <CollapsibleUserBubble
          disabled={editing}
          measureKey={turn.content}
          style={editing ? { width: '85%' } : undefined}
        >
          {editing ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <textarea
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
                    event.preventDefault();
                    saveEdit();
                  }
                  if (event.key === 'Escape') setEditing(false);
                }}
                rows={Math.min(
                  12,
                  Math.max(2, draft.split('\n').length + Math.floor(draft.length / 80)),
                )}
                autoFocus
                className="field"
                style={{ width: '100%', resize: 'vertical', fontSize: 14 }}
              />
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
                <button type="button" onClick={() => setEditing(false)} className="btn ghost xs">
                  <X className="ic" aria-hidden="true" />
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={saveEdit}
                  disabled={!draft.trim()}
                  className="btn primary xs"
                >
                  <Check className="ic" aria-hidden="true" />
                  Save
                </button>
              </div>
            </div>
          ) : turn.content ? (
            <Md content={turn.content} breakLines />
          ) : !streaming ? (
            <p style={{ fontSize: 13, fontStyle: 'italic', color: 'var(--faint)' }}>
              (empty message)
            </p>
          ) : null}
        </CollapsibleUserBubble>
        {!editing && !(streaming && isLast) ? (
          <div
            className="m-acts"
            style={{ display: 'flex', alignItems: 'center', gap: 2, paddingRight: 4 }}
          >
            <CopyButton text={turn.content} />
            <button
              type="button"
              onClick={startEdit}
              className="ib sm"
              aria-label="Edit this message"
            >
              <Pencil className="ic" aria-hidden="true" />
            </button>
            <button
              type="button"
              onClick={() => onDeleteTurn(turn.id)}
              className="ib sm"
              aria-label="Delete this message"
            >
              <Trash2 className="ic" aria-hidden="true" />
            </button>
          </div>
        ) : null}
        {isEffectivelyLast && !streaming ? (
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <button
              type="button"
              onClick={onContinue}
              className="btn sm"
              aria-label="Continue the model's response"
            >
              <CornerDownLeft className="ic" aria-hidden="true" />
              Continue
            </button>
          </div>
        ) : null}
      </div>
    );
  }

  const turnRunning = isLast && streaming;

  const mergedHarnessEvents = useMemo<TurnHarnessEvent[]>(() => {
    const base = turn.harnessEvents ?? [];
    const extra = foldedHarnessEvents ?? [];
    if (base.length === 0 && extra.length === 0) return [];
    const seen = new Set<string>();
    const out: TurnHarnessEvent[] = [];
    for (const item of [...base, ...extra]) {
      if (!item.id || seen.has(item.id)) continue;
      seen.add(item.id);
      out.push(item);
    }
    return out;
  }, [turn.harnessEvents, foldedHarnessEvents]);

  const segmentsView = useMemo<TurnSegment[]>(() => {
    const baseSegments = turn.segments ?? [];
    const raw: TurnSegment[] = baseSegments.some((segment) => segment.type === 'reasoning')
      ? [...baseSegments]
      : turn.reasoning?.trim()
        ? [
            {
              id: `turn-${turn.id}-reasoning`,
              type: 'reasoning',
              text: turn.reasoning.trim(),
              status: 'done',
            },
            ...baseSegments,
          ]
        : [...baseSegments];

    if (mergedHarnessEvents.length === 0) return raw;

    const alreadyInSegments = new Set<string>();
    for (const seg of raw) {
      if (seg.type === 'harness_event') alreadyInSegments.add(seg.id);
    }
    const toInterleave = mergedHarnessEvents
      .filter((ev) => !alreadyInSegments.has(ev.id))
      .sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
    if (toInterleave.length === 0) return raw;

    // Interleave legacy/folded harness events chronologically by recorded afterSegmentIndex
    // or by comparing event timestamp against tool segment `startedAt` timestamps.
    const hasReasoningPrefix =
      !baseSegments.some((segment) => segment.type === 'reasoning') && Boolean(turn.reasoning?.trim());
    const prefixShift = hasReasoningPrefix ? 1 : 0;

    // Locate the trailing final text index so post-tool events sit inside the activity flow before output.
    let tailActivityLimit = raw.length;
    if (
      !turnRunning &&
      raw.length > 0 &&
      raw[raw.length - 1]?.type === 'text'
    ) {
      tailActivityLimit = raw.length - 1;
    }

    const slots = new Map<number, TurnSegment[]>();
    const pushAt = (slot: number, ev: TurnHarnessEvent) => {
      const clamped = Math.max(0, Math.min(raw.length, slot));
      let bucket = slots.get(clamped);
      if (!bucket) {
        bucket = [];
        slots.set(clamped, bucket);
      }
      bucket.push({
        type: 'harness_event',
        id: ev.id,
        addonId: ev.addonId,
        level: ev.level,
        text: ev.text,
        at: ev.at,
        ...(ev.configMeta ? { configMeta: ev.configMeta } : {}),
      });
    };

    for (const ev of toInterleave) {
      if (typeof ev.afterSegmentIndex === 'number' && Number.isFinite(ev.afterSegmentIndex)) {
        pushAt(ev.afterSegmentIndex + prefixShift, ev);
        continue;
      }
      let targetSlot = tailActivityLimit;
      if (ev.at > 0) {
        for (let i = 0; i < tailActivityLimit; i += 1) {
          const seg = raw[i];
          if (seg.type === 'tool' && typeof seg.startedAt === 'number' && seg.startedAt > ev.at) {
            // Place before the reasoning block immediately leading into this later tool if present
            targetSlot = i > 0 && raw[i - 1]?.type === 'reasoning' ? i - 1 : i;
            break;
          }
        }
      }
      pushAt(targetSlot, ev);
    }

    const interleaved: TurnSegment[] = [];
    for (let i = 0; i <= raw.length; i += 1) {
      const inserted = slots.get(i);
      if (inserted) interleaved.push(...inserted);
      if (i < raw.length) interleaved.push(raw[i]);
    }
    return interleaved;
  }, [turn.id, turn.reasoning, turn.segments, mergedHarnessEvents, turnRunning]);

  const keepReasoningOpen =
    Boolean(turn.error) ||
    ['error', 'aborted', 'interrupted', 'user_stop', 'harness_stopped'].includes(
      turn.finishReason ?? '',
    );

  const showCaret =
    isLast && streaming && !turn.content && !turn.reasoning && !turn.segments?.length;

  const pillLayout = useMemo(() => {
    const hasPillContent =
      segmentsView.some(
        (segment) =>
          segment.type === 'tool' ||
          segment.type === 'reasoning' ||
          segment.type === 'harness_event',
      ) || showWorkspacePeers;
    if (!hasPillContent) {
      return null;
    }
    const rows: PillRowish[] = [];
    let finalText: Extract<TurnSegment, { type: 'text' }> | null = null;
    segmentsView.forEach((segment) => {
      if (segment.type === 'text') {
        if (!segment.text) return;
        if (turnRunning) {
          rows.push({ kind: 'interm', segment });
          return;
        }
        if (finalText) rows.push({ kind: 'interm', segment: finalText });
        finalText = segment;
        return;
      }
      if (finalText) rows.push({ kind: 'interm', segment: finalText });
      finalText = null;
      if (segment.type === 'steer') {
        rows.push({ kind: 'steer', segment });
      } else if (segment.type === 'compaction') {
        rows.push({ kind: 'compaction', segment });
      } else if (segment.type === 'harness_event') {
        const ev: TurnHarnessEvent = {
          id: segment.id,
          addonId: segment.addonId,
          level: segment.level,
          text: segment.text,
          at: segment.at,
          ...(segment.configMeta ? { configMeta: segment.configMeta } : {}),
        };
        const prev = rows[rows.length - 1];
        if (prev && prev.kind === 'harness-notif') {
          prev.events.push(ev);
        } else {
          rows.push({ kind: 'harness-notif', id: ev.id, events: [ev] });
        }
      } else {
        rows.push({ kind: 'activity', segment });
      }
    });

    const finalTextOut = finalText as Extract<TurnSegment, { type: 'text' }> | null;
    const hoistedVisualSegment = (() => {
      if (turnRunning) return null;
      for (let i = segmentsView.length - 1; i >= 0; i--) {
        const segment = segmentsView[i];
        if (segment.type === 'tool' && segment.visual) return segment;
        if (
          segment.type === 'text' ||
          segment.type === 'reasoning' ||
          segment.type === 'harness_event'
        ) {
          continue;
        }
        return null;
      }
      return null;
    })();
    const hoistedVisual = hoistedVisualSegment?.visual ?? null;
    const hoistedImageUrls = (() => {
      const urls: string[] = [];
      for (const segment of segmentsView) {
        if (segment.type !== 'tool') continue;
        for (const url of localImageUrls(segment)) {
          if (!urls.includes(url)) urls.push(url);
        }
      }
      return urls.slice(0, 4);
    })();
    const lastVisualSegmentById = buildLastVisualSegmentMap(segmentsView);
    const supersededVisualSegments = new Set<TurnSegment>();
    for (const segment of segmentsView) {
      if (isSupersededVisual(segment, lastVisualSegmentById)) {
        supersededVisualSegments.add(segment);
      }
    }
    return {
      rows,
      finalTextOut,
      hoistedVisualSegment,
      hoistedVisual,
      hoistedImageUrls,
      supersededVisualSegments,
    };
  }, [segmentsView, turnRunning, showWorkspacePeers]);

  const rendersRunPill =
    pillLayout !== null &&
    (pillLayout.rows.length > 0 ||
      showWorkspacePeers ||
      (isLast && streaming && (turn.building !== undefined || turn.inFlightTool !== undefined)));

  return (
    <div
      className={cx('msg', runActive && 'live', isEffectivelyLast && 'last')}
      style={{ display: 'flex', gap: 12, position: 'relative' }}
    >
      <span
        className="av"
        aria-hidden="true"
        style={{ position: 'absolute', left: -44, top: 4, width: 34, height: 34, borderRadius: 9 }}
      />
      <div
        className="ab"
        style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 8 }}
      >
        {(turn.injections ?? []).length > 0 ? (
          <InjectionGroupCard injections={turn.injections ?? []} />
        ) : null}

        {pillLayout ? (
          <>
            {rendersRunPill ? (
              <RunPill
                activity={pillLayout.rows}
                running={isLast && streaming}
                turnId={turn.id}
                reasoningKeepOpen={keepReasoningOpen}
                processingMs={turn.processingMs}
                building={turn.building}
                inFlightTool={isLast && streaming ? turn.inFlightTool : undefined}
                stopped={turn.finishReason === 'user_stop' || turn.finishReason === 'aborted'}
                waitingPermission={waitingPermission}
                onClearReasoning={onClearReasoning}
                onDeleteToolCall={onDeleteToolCall}
                onFullscreenVisual={onFullscreenVisual}
                suppressVisual={pillLayout.hoistedVisualSegment}
                supersededVisualSegments={pillLayout.supersededVisualSegments}
                showWorkspacePeers={showWorkspacePeers}
              />
            ) : null}
            {pillLayout.hoistedVisual ? (
              <div className="w-full">
                <VisualCard visual={pillLayout.hoistedVisual} onFullscreen={onFullscreenVisual} />
              </div>
            ) : null}
            {pillLayout.hoistedImageUrls.length > 0 ? (
              <GeneratedImageStrip urls={pillLayout.hoistedImageUrls} />
            ) : null}
            {pillLayout.finalTextOut ? (
              <div className="w-full">
                <StreamText text={pillLayout.finalTextOut.text} live={false} />
              </div>
            ) : null}
          </>
        ) : (
          <>
            {segmentsView.length ? (
          (() => {
            const lastVisualSegmentById = buildLastVisualSegmentMap(segmentsView);
            return segmentsView.map((segment, index) => {
              const rowKey = segment.id;
              return segment.type === 'text' ? (
                segment.text ? (
                  <div key={rowKey} className="w-full">
                    <StreamText
                      text={segment.text}
                      live={isLast && streaming && index === segmentsView.length - 1}
                    />
                  </div>
                ) : null
              ) : segment.type === 'reasoning' ? (
                <ReasoningBlock
                  key={rowKey}
                  turnId={turn.id}
                  segmentId={segment.id}
                  text={segment.text}
                  live={segment.status === 'streaming'}
                  keepOpen={keepReasoningOpen}
                  showCat={
                    isEffectivelyLast &&
                    segmentsView.findIndex((entry) => entry.type === 'reasoning') === index
                  }
                  onDelete={!streaming ? () => onClearReasoning(turn.id) : undefined}
                />
              ) : segment.type === 'steer' ? (
                <SteerBubble key={segment.id} entry={segment} offset={0} />
              ) : segment.type === 'compaction' ? (
                <CompactionStepRow key={segment.id} segment={segment} />
              ) : segment.type === 'tool' ? (
                <div key={rowKey} className="w-full min-w-0">
                  <ToolCallCard
                    call={segment}
                    running={isLast && streaming && segment.summary === undefined}
                    onDelete={
                      !turnRunning
                        ? () => onDeleteToolCall(turn.id, segment.id, segment.toolCallId)
                        : undefined
                    }
                  />
                  {segment.visual && !isSupersededVisual(segment, lastVisualSegmentById) ? (
                    <VisualCard visual={segment.visual} onFullscreen={onFullscreenVisual} />
                  ) : segment.visual && isSupersededVisual(segment, lastVisualSegmentById) ? (
                    <div
                      style={{
                        marginTop: 6,
                        fontSize: 11,
                        fontStyle: 'italic',
                        color: 'var(--faint)',
                      }}
                    >
                      Visual updated in place
                    </div>
                  ) : null}
                </div>
              ) : null;
            });
          })()
        ) : turn.content ? (
          <StreamText text={turn.content} live={isLast && streaming} />
        ) : null}
          </>
        )}

        {unemittedTurnSteers(turn).map((entry, index) => (
          <SteerBubble key={entry.id} entry={entry} offset={index * 2} />
        ))}

        {turn.finishReason && FINISH_NOTES[turn.finishReason] ? (
          <div
            className="card"
            style={{
              width: '100%',
              padding: '10px 16px',
              borderColor: 'rgb(var(--c-warn) / 0.38)',
              background: 'color-mix(in srgb, rgb(var(--c-warn)) 10%, rgb(var(--c-field)))',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
              <Info
                className="ic"
                style={{ marginTop: 2, color: 'rgb(var(--c-warn))' }}
                aria-hidden="true"
              />
              <p style={{ margin: 0, flex: 1, minWidth: 0, fontSize: 13, lineHeight: 1.375, color: 'var(--muted)' }}>
                {FINISH_NOTES[turn.finishReason]}
              </p>
              {!turn.error && isEffectivelyLast && !streaming ? (
                <button
                  type="button"
                  onClick={onContinue}
                  className="btn sm"
                  style={{ marginLeft: 8, flexShrink: 0, fontSize: 12 }}
                  aria-label="Continue generation"
                >
                  <CornerDownLeft className="ic" aria-hidden="true" />
                  Continue
                </button>
              ) : null}
            </div>
            {!turn.error && isEffectivelyLast && !streaming && autoContinuePending ? (
              <AutoContinueCountdownBar
                pending={autoContinuePending}
                onCancel={onCancelAutoContinue}
              />
            ) : null}
          </div>
        ) : null}

        {streaming && isLast && runActive ? <LiveProcessingTimer withIcon /> : null}

        {turn.error ? (
          <div
            className="card"
            style={{
              width: '100%',
              padding: '12px 16px',
              borderColor: 'rgb(var(--c-danger) / 0.44)',
              background: 'color-mix(in srgb, rgb(var(--c-danger)) 10%, rgb(var(--c-field)))',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
              <AlertTriangle
                className="ic"
                style={{ marginTop: 2, color: 'rgb(var(--c-danger))' }}
                aria-hidden="true"
              />
              <div style={{ minWidth: 0, flex: 1 }}>
                <p
                  style={{
                    margin: 0,
                    fontSize: 14,
                    fontWeight: 500,
                    color: 'rgb(var(--c-danger))',
                  }}
                >
                  Generation failed
                </p>
                <p
                  style={{
                    margin: '4px 0 0',
                    whiteSpace: 'pre-line',
                    overflowWrap: 'break-word',
                    fontSize: 13,
                    color: 'var(--muted)',
                  }}
                >
                  {turn.error}
                </p>
              </div>
              {isEffectivelyLast && !streaming ? (
                <button
                  type="button"
                  onClick={onContinue}
                  className="btn sm"
                  style={{ marginLeft: 8, flexShrink: 0, fontSize: 12 }}
                  aria-label="Continue the failed generation"
                >
                  <CornerDownLeft className="ic" aria-hidden="true" />
                  Continue
                </button>
              ) : null}
            </div>
            {isEffectivelyLast && !streaming && autoContinuePending ? (
              <AutoContinueCountdownBar
                pending={autoContinuePending}
                onCancel={onCancelAutoContinue}
              />
            ) : null}
          </div>
        ) : null}

        {showCaret ? (
          <img
            src={brandLoadingSvgUrl}
            alt="Moriko is thinking"
            draggable={false}
            width={56}
            height={56}
            style={{ width: 56, height: 56, userSelect: 'none' }}
          />
        ) : null}

        {!(streaming && isLast) &&
        (turn.content || turn.reasoning || turn.segments?.length || turn.error) ? (
          <div className="m-acts bar-row">
            {turn.content && !editing ? <CopyButton text={turn.content} /> : null}
            {turn.content && !editing ? (
              <button
                type="button"
                onClick={startEdit}
                className="ib sm"
                aria-label="Edit this response"
              >
                <Pencil className="ic" aria-hidden="true" />
              </button>
            ) : null}
            {turn.content || turn.segments?.length || turn.error ? (
              <button
                type="button"
                onClick={() => onClearOutput(turn.id)}
                className="ib sm"
                aria-label="Delete this output"
              >
                <Trash2 className="ic" aria-hidden="true" />
              </button>
            ) : null}
            <button
              type="button"
              onClick={() => onBranchTurn(turn.id)}
              className="ib sm"
              aria-label="Branch the conversation from this response"
            >
              <GitBranch className="ic" aria-hidden="true" />
            </button>
            {isEffectivelyLast ? (
              <button
                type="button"
                onClick={onRegenerate}
                className="ib sm"
                aria-label="Regenerate this response"
              >
                <RotateCcw className="ic" aria-hidden="true" />
              </button>
            ) : null}
            {turn.usage?.totalTokens ? (
              <Tip
                label={
                  turn.usage.promptTokens !== undefined
                    ? `Prompt ${turn.usage.promptTokens.toLocaleString()} · Output ${turn.usage.completionTokens?.toLocaleString() ?? '?'}`
                    : undefined
                }
              >
                <span
                  style={{
                    marginLeft: 4,
                    fontSize: 12.5,
                    fontVariantNumeric: 'tabular-nums',
                    color: 'var(--faint)',
                  }}
                >
                  {turn.usage.totalTokens.toLocaleString()} tokens
                  {turn.usage.promptTokens && turn.usage.cacheReadTokens ? (
                    <Tip label="Provider prompt-cache hits">
                      <span style={{ marginLeft: 8, color: 'rgb(var(--c-ok) / 0.8)' }}>
                        ·{' '}
                        {Math.min(
                          100,
                          Math.round((turn.usage.cacheReadTokens / turn.usage.promptTokens) * 100),
                        )}
                        % cache
                      </span>
                    </Tip>
                  ) : null}
                </span>
              </Tip>
            ) : null}
            {typeof turn.tokensPerSec === 'number' && turn.tokensPerSec > 0 ? (
              <Tip
                label={
                  typeof turn.ttftMs === 'number'
                    ? `Average generation speed · TTFT ${turn.ttftMs >= 1000 ? `${(turn.ttftMs / 1000).toFixed(2)}s` : `${Math.round(turn.ttftMs)}ms`}`
                    : 'Average generation speed (tokens per second)'
                }
              >
                <span
                  style={{
                    marginLeft: 6,
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 3,
                    fontSize: 12.5,
                    fontWeight: 500,
                    fontVariantNumeric: 'tabular-nums',
                    color: 'rgb(var(--c-accent))',
                  }}
                >
                  <Zap className="ic" style={{ width: 12, height: 12 }} aria-hidden="true" />
                  {turn.tokensPerSec.toFixed(1)} tok/s
                </span>
              </Tip>
            ) : null}
            {(() => {
              const live = streaming && isLast && runActive;
              if (live) return <LiveProcessingTimer />;
              const settled = typeof turn.processingMs === 'number' && turn.processingMs >= 0;
              if (!settled) return null;
              return (
                <Tip label="Total processing time for this response">
                  <span
                    style={{
                      marginLeft: 4,
                      fontSize: 12.5,
                      fontVariantNumeric: 'tabular-nums',
                      color: 'var(--faint)',
                    }}
                  >
                    {formatProcessingMs(turn.processingMs ?? 0)}
                  </span>
                </Tip>
              );
            })()}
            {(() => {
              let added = 0;
              let removed = 0;
              const files = new Set<string>();
              for (const segment of turn.segments ?? []) {
                if (segment.type !== 'tool') continue;
                const stat = segment.diffstat ?? (segment.diff ? diffStat(segment.diff) : null);
                if (!stat) continue;
                added += stat.added;
                removed += stat.removed;
                const match = /--- a\/(.+)$/m.exec(segment.diff ?? '');
                if (match) files.add(match[1].trim());
              }
              if (added === 0 && removed === 0) return null;
              const scope =
                files.size > 0 ? ` across ${files.size} file${files.size === 1 ? '' : 's'}` : '';
              return (
                <Tip
                  label={`${added.toLocaleString()} line(s) added, ${removed.toLocaleString()} removed${scope} — click to inspect in the Diff panel`}
                  align="end"
                  className="ml-auto"
                >
                  <button
                    type="button"
                    onClick={() => useStore.getState().openDiffPanel(turn.id)}
                    style={{
                      display: 'inline-flex',
                      cursor: 'pointer',
                      alignItems: 'center',
                      gap: 8,
                      borderRadius: 'var(--r-md)',
                      padding: '2px 4px',
                      fontSize: 12.5,
                      fontWeight: 500,
                      fontVariantNumeric: 'tabular-nums',
                    }}
                    aria-label="Open the diff panel for this turn"
                  >
                    <span style={{ color: '#7DFFC2' }}>+ {added.toLocaleString()} Lines</span>
                    {removed > 0 ? (
                      <span style={{ color: '#FF9DA2' }}>− {removed.toLocaleString()} Lines</span>
                    ) : null}
                  </button>
                </Tip>
              );
            })()}
          </div>
        ) : null}

        {editing ? (
          <div style={{ width: '100%', display: 'flex', flexDirection: 'column', gap: 8 }}>
            <textarea
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
                  event.preventDefault();
                  saveEdit();
                }
                if (event.key === 'Escape') setEditing(false);
              }}
              rows={Math.min(16, Math.max(4, draft.split('\n').length + 1))}
              autoFocus
              className="field"
              style={{
                width: '100%',
                resize: 'vertical',
                fontFamily: 'var(--f-mono)',
                fontSize: 13,
              }}
            />
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
              <button type="button" onClick={() => setEditing(false)} className="btn ghost xs">
                <X className="ic" aria-hidden="true" />
                Cancel
              </button>
              {turn.role === 'assistant' ? (
                <button
                  type="button"
                  onClick={() => {
                    saveEdit();
                    onRegenerateFrom(turn.id);
                  }}
                  disabled={!draft.trim()}
                  className="btn xs"
                  style={{ borderColor: 'rgb(var(--c-accent) / 0.5)' }}
                >
                  <Tip label="Save this edit, drop everything after it, and re-run from here">
                    <RotateCcw className="ic" aria-hidden="true" />
                  </Tip>
                  Save &amp; regenerate from here
                </button>
              ) : null}
              <button
                type="button"
                onClick={saveEdit}
                disabled={!draft.trim()}
                className="btn primary xs"
              >
                <Check className="ic" aria-hidden="true" />
                Save
              </button>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
});
