import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronUp,
  CircleAlert,
  FileText,
  Hand,
  Loader2,
  ShieldAlert,
  Square,
  Trash2,
  Waypoints,
} from '../icons';
import type {
  AgentPermissionRequest,
  Turn,
  TurnSegment,
} from '../../types';
import { openBrowserPanelOnce, renderableRefUrl } from '../../lib/api';
import { formatToolArgsForDisplay, formatToolDisplayName } from '../../lib/toolDisplay';
import { getToolSegmentMeta, resolveToolDisplayTarget } from '../../lib/toolSegmentMeta';
import { formatByteSize } from '../../lib/uiHelpers';
import { useStore } from '../../store/useStore';
import { PermissionRejectPanel } from '../PermissionRejectPanel';
import { VisualCard, type VisualSpec } from '../VisualCard';
import { Tip, cx } from '../ui';
import {
  TimelineHarnessNotifRow,
  WorkspacePeerNotifPanel,
  harnessNotifTone,
  harnessNotifTooltip,
} from './Notifications';
import { ReasoningBlock } from './ReasoningBlock';
import { CollapsePanel, StreamText, renderableToolImages } from './StreamPrimitives';
import { DiffBlock, PreviewButton, toolStatusIcon } from './ToolCallCard';
import {
  ACTIVITY_WORDS,
  RF_PEEK_TOP,
  RUN_EXEC_TOOLS,
  RUN_RIBBON_MAX_ROWS,
  RUN_TAIL_STEP_LIMIT,
  RUN_TOOL_VERB,
  RUN_WRITE_TOOLS,
  type PillPhase,
  type PillRowish,
} from './types';
import { usePanelFollowScroll } from './useStickToBottom';

function runToolStatus(
  segment: Extract<TurnSegment, { type: 'tool' }>,
  running: boolean,
): 'run' | 'ok' | 'err' {
  if (segment.ok === true) return 'ok';
  if (segment.ok === false) return 'err';
  return running ? 'run' : 'ok';
}

function PendingToolRow({
  name,
  target,
  bytes,
}: {
  name: string;
  target?: string;
  bytes?: number;
}) {
  const displayName = formatToolDisplayName(name);
  return (
    <div className="call pending w-full">
      <Loader2 className="ic spin" aria-hidden="true" />
      <span className="cn">{displayName}</span>
      {bytes !== undefined && bytes > 0 ? <span className="sz">{formatByteSize(bytes)}</span> : null}
      <span className="tg">{target ? `'${target}'` : 'Preparing tool call…'}</span>
      <span className="tag pending-tag">calling</span>
    </div>
  );
}

function TimelineSteerRow({
  segment,
}: {
  segment: Extract<TurnSegment, { type: 'steer' }>;
}) {
  const images = (segment.parts ?? []).filter((part) => part.type === 'image_url');
  const trimmed = segment.text.trim();
  const singleLine = trimmed.replace(/\s+/g, ' ');
  const isLong = singleLine.length > 96 || trimmed.includes('\n');
  const [open, setOpen] = useState(false);

  return (
    <div className={cx('tl-pill tone-user', open && 'is-open')}>
      <button
        type="button"
        className="tl-pill-trigger"
        onClick={isLong || images.length > 0 ? () => setOpen((prev) => !prev) : undefined}
        style={isLong || images.length > 0 ? undefined : { cursor: 'default' }}
        aria-expanded={isLong || images.length > 0 ? open : undefined}
      >
        <span className="tl-pill-icon" aria-hidden="true">
          <Waypoints className="ic" />
        </span>
        <span className="tl-pill-main">
          <span className="tl-pill-label">User Input</span>
          {singleLine ? (
            <span className="tl-pill-part">
              <span className="tl-pill-sep" aria-hidden="true">
                ·
              </span>
              <span className="tl-pill-token">
                &ldquo;{singleLine.length > 96 ? `${singleLine.slice(0, 93)}…` : singleLine}&rdquo;
              </span>
            </span>
          ) : images.length > 0 ? (
            <span className="tl-pill-part">
              <span className="tl-pill-sep" aria-hidden="true">
                ·
              </span>
              <span className="tl-pill-token">
                {images.length} image{images.length === 1 ? '' : 's'} attached
              </span>
            </span>
          ) : null}
        </span>
        {isLong || images.length > 0 ? (
          <ChevronDown className="tl-pill-chev" aria-hidden="true" />
        ) : null}
      </button>
      {isLong || images.length > 0 ? (
        <CollapsePanel open={open}>
          <div className="tl-pill-drawer">
            {trimmed ? (
              <div className="run-cfg-detail-summary" style={{ color: 'rgb(var(--c-ink))' }}>
                {trimmed}
              </div>
            ) : null}
            {images.length > 0 ? (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                {images.map((image, idx) => (
                  <img
                    key={idx}
                    src={image.type === 'image_url' ? renderableRefUrl(image.image_url.url) : ''}
                    alt="Steered image"
                    style={{
                      maxHeight: 120,
                      maxWidth: '100%',
                      borderRadius: 'var(--r-md)',
                      border: '1px solid var(--line)',
                    }}
                  />
                ))}
              </div>
            ) : null}
          </div>
        </CollapsePanel>
      ) : null}
    </div>
  );
}

function buildPhases(activity: PillRowish[]): PillPhase[] {
  const phases: PillPhase[] = [];
  let current: Extract<PillPhase, { kind: 'step' }> | null = null;
  activity.forEach((row, index) => {
    if (row.kind === 'harness-notif') {
      current = null;
      phases.push({ kind: 'harness-notif', key: `hn-${row.id}-${index}`, events: row.events });
      return;
    }
    if (row.kind === 'steer') {
      current = null;
      phases.push({ kind: 'steer', key: `st-${row.segment.id ?? index}`, segment: row.segment });
      return;
    }
    if (row.kind === 'interm' || (row.kind === 'activity' && row.segment.type === 'reasoning')) {
      const say = {
        kind: row.kind === 'interm' ? ('text' as const) : ('reasoning' as const),
        segment: row.segment as TurnSegment,
      };
      current = { kind: 'step', key: `ph-${row.segment.id ?? index}`, say, items: [] };
      phases.push(current);
      return;
    }
    if (!current) {
      current = { kind: 'step', key: `ph-${row.segment.id ?? index}`, say: null, items: [] };
      phases.push(current);
    }
    current.items.push(row);
  });
  return phases;
}

const CallRow = memo(function CallRow({
  row,
  running,
  workspaceName,
  turnId,
  onDeleteToolCall,
}: {
  row: PillRowish;
  running: boolean;
  workspaceName: string | null;
  turnId: string;
  onDeleteToolCall?: (turnId: string, segmentId: string, toolCallId?: string) => void;
}) {
  const [open, setOpen] = useState(false);
  if (row.kind === 'harness-notif' || row.kind === 'steer') {
    return null;
  }
  const segment = row.segment as Extract<TurnSegment, { type: 'tool' }>;
  const st = runToolStatus(segment, running);
  const meta = getToolSegmentMeta(segment);
  const target = resolveToolDisplayTarget(segment, workspaceName);
  const stat = meta.lineStat;
  const bytes = meta.payloadBytes;
  const hasBody =
    segment.args !== undefined || segment.summary !== undefined || segment.diff !== undefined;
  const progressLine =
    running && st === 'run' && segment.summary === undefined ? segment.progress : null;
  const StatusIcon = toolStatusIcon(segment.toolName);
  const displayToolName = formatToolDisplayName(segment.toolName);
  const displayArgs = segment.args ? formatToolArgsForDisplay(segment.args) : undefined;
  return (
    <div
      className="call-block w-full"
      style={running ? undefined : { contentVisibility: 'auto', containIntrinsicSize: 'auto 34px' }}
    >
      <div className={cx('call', `s-${st}`, hasBody && 'clickable', 'w-full')}>
        <button
          type="button"
          className="call-main"
          onClick={hasBody ? () => setOpen((value) => !value) : undefined}
          aria-expanded={hasBody ? open : undefined}
          data-tip={hasBody ? 'Show input & output' : undefined}
        >
          {st === 'run' ? (
            <Loader2 className="ic spin" aria-hidden="true" />
          ) : st === 'err' ? (
            <CircleAlert className="ic st-e" aria-hidden="true" />
          ) : (
            <StatusIcon className="ic" aria-hidden="true" />
          )}
          <span className="cn">{displayToolName}</span>
          {bytes > 0 ? <span className="sz">{formatByteSize(bytes)}</span> : null}
          <span className="tg">{target ? `'${target}'` : segment.serverName ?? ''}</span>
          {progressLine ? <span className="tag">{progressLine.slice(0, 60)}</span> : null}
          {stat && (stat.added > 0 || stat.removed > 0) ? (
            <span className="dd">
              {stat.added > 0 ? <em className="p">+{stat.added}</em> : null}
              {stat.added > 0 && stat.removed > 0 ? ' ' : null}
              {stat.removed > 0 ? <em className="m">-{stat.removed}</em> : null}
            </span>
          ) : null}
        </button>
        {onDeleteToolCall ? (
          <Tip
            label="Delete this tool call & revoke its read receipt"
            align="end"
            className="call-del-wrap"
          >
            <button
              type="button"
              className="ib xs call-del"
              onClick={(event) => {
                event.stopPropagation();
                onDeleteToolCall(turnId, segment.id, segment.toolCallId);
              }}
              aria-label={`Delete ${displayToolName} tool call`}
            >
              <Trash2 className="ic" aria-hidden="true" />
            </button>
          </Tip>
        ) : null}
      </div>
      {segment.toolName.startsWith('browser_') && st !== 'err' && segment.ok !== false ? (
        <button
          type="button"
          className="btn xs"
          style={{
            marginTop: -2,
            marginBottom: 4,
            marginLeft: 24,
            fontSize: 11.5,
            borderColor: 'rgb(var(--c-accent) / 0.4)',
            color: 'rgb(var(--c-accent))',
          }}
          onClick={(event) => {
            event.stopPropagation();
            openBrowserPanelOnce(undefined, useStore.getState().activeId ?? undefined);
          }}
        >
          ▶ Open Live Browser Panel
        </button>
      ) : null}
      <CollapsePanel open={open} className="tc-panel">
        {displayArgs ? (
          <p
            style={{
              overflowWrap: 'break-word',
              fontFamily: 'var(--f-mono)',
              fontSize: 10.5,
              color: 'var(--faint)',
              maxHeight: 224,
              overflowY: 'auto',
              minWidth: 0,
              width: '100%',
              margin: 0,
            }}
          >
            {displayArgs.length > 300 ? `${displayArgs.slice(0, 300)}...` : displayArgs}
          </p>
        ) : null}
        {segment.summary !== undefined ? (
          <p
            className="inner-scroll"
            style={{
              marginTop: 6,
              maxHeight: 224,
              minWidth: 0,
              overflowY: 'auto',
              whiteSpace: 'pre-wrap',
              fontSize: 12.5,
              color: 'var(--muted)',
              margin: 0,
            }}
          >
            {segment.summary || '(empty result)'}
          </p>
        ) : null}
        {segment.diff ? <DiffBlock diff={segment.diff} /> : null}
        <PreviewButton args={segment.args} />
      </CollapsePanel>
    </div>
  );
});

function RunAskBox({ request }: { request: AgentPermissionRequest }) {
  const resolvePermissionRequest = useStore((state) => state.resolvePermissionRequest);
  const [deciding, setDeciding] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const decidingNow = async (approve: boolean, remember: boolean, reason?: string) => {
    if (deciding) return;
    setDeciding(true);
    try {
      await resolvePermissionRequest(request.id, approve, remember, reason);
    } finally {
      setDeciding(false);
    }
  };
  const skill = request.skill;
  return (
    <div className="ask" data-waiting-permission={request.id}>
      <ShieldAlert className="ic" aria-hidden="true" />
      <div className="min0">
        {skill ? (
          <>
            <b>
              Moriko wants to load the skill{' '}
              <span style={{ fontFamily: 'var(--f-mono)' }}>{skill.name}</span>
            </b>
            <span style={{ color: 'rgb(var(--c-ink) / 0.75)' }}>{skill.description}</span>
            <code>
              {skill.scope} · {skill.dir}
            </code>
            <span>Without a decision, this is automatically denied after 2 minutes.</span>
          </>
        ) : (
          <>
            <b>
              Moriko wants to{' '}
              {request.command
                ? 'run a command'
                : request.paths.length
                  ? 'access outside the workspace'
                  : `use ${formatToolDisplayName(request.tool)}`}
            </b>
            {request.command ? (
              <code>{request.command}</code>
            ) : request.paths.length ? (
              <code>{request.paths.join(' · ')}</code>
            ) : null}
            <span>Without a decision, this is automatically denied after 2 minutes.</span>
          </>
        )}
        {rejecting ? (
          <PermissionRejectPanel
            busy={deciding}
            onCancel={() => setRejecting(false)}
            onSubmit={(reason) => void decidingNow(false, false, reason)}
          />
        ) : null}
      </div>
      {rejecting ? null : (
        <div className="ask-a">
          {skill ? (
            <>
              <button
                type="button"
                className="btn danger sm"
                onClick={() => setRejecting(true)}
                disabled={deciding}
              >
                Reject
              </button>
              <button
                type="button"
                className="btn primary sm"
                onClick={() => void decidingNow(true, false)}
                disabled={deciding}
              >
                Accept
              </button>
              <button
                type="button"
                className="btn sm"
                style={{
                  borderColor: 'rgb(var(--c-accent) / 0.4)',
                  background: 'var(--c-accent-soft)',
                  color: 'rgb(var(--c-ink))',
                }}
                onClick={() => void decidingNow(true, true)}
                disabled={deciding}
              >
                Accept for this session
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                className="btn danger sm"
                onClick={() => void decidingNow(false, false)}
                disabled={deciding}
              >
                Deny
              </button>
              <button
                type="button"
                className="btn primary sm"
                onClick={() => void decidingNow(true, false)}
                disabled={deciding}
              >
                Allow once
              </button>
              <button
                type="button"
                className="btn sm"
                style={{
                  borderColor: 'rgb(var(--c-accent) / 0.4)',
                  background: 'var(--c-accent-soft)',
                  color: 'rgb(var(--c-ink))',
                }}
                onClick={() => void decidingNow(true, true)}
                disabled={deciding}
              >
                Allow for this session
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}

function PxSpin() {
  return (
    <span className="pxspin" aria-hidden="true">
      <i />
      <i />
      <i />
      <i />
      <i />
      <i />
      <i />
      <i />
      <i className="core" />
    </span>
  );
}

const RotatingActivityWord = memo(function RotatingActivityWord({
  running,
}: {
  running: boolean;
}) {
  const [wordIndex, setWordIndex] = useState(0);
  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => setWordIndex((value) => value + 1), 2000);
    return () => window.clearInterval(timer);
  }, [running]);
  return <>{ACTIVITY_WORDS[wordIndex % ACTIVITY_WORDS.length]}</>;
});

export const RunPill = memo(function RunPill({
  activity,
  running,
  turnId,
  processingMs,
  stopped,
  onClearReasoning,
  onDeleteToolCall,
  onFullscreenVisual,
  suppressVisual,
  supersededVisualSegments,
  waitingPermission,
  reasoningKeepOpen,
  building,
  inFlightTool,
  showWorkspacePeers = false,
}: {
  activity: PillRowish[];
  running: boolean;
  turnId: string;
  reasoningKeepOpen?: boolean;
  processingMs?: number;
  stopped?: boolean;
  onClearReasoning: (turnId: string) => void;
  onDeleteToolCall: (turnId: string, segmentId: string, toolCallId?: string) => void;
  onFullscreenVisual: (visual: VisualSpec) => void;
  suppressVisual?: { toolCallId?: string } | null;
  supersededVisualSegments?: Set<TurnSegment>;
  waitingPermission?: AgentPermissionRequest | null;
  building?: Turn['building'];
  inFlightTool?: Turn['inFlightTool'];
  showWorkspacePeers?: boolean;
}) {
  const [open, setOpen] = useState(running);

  useEffect(() => {
    if (running) setOpen(true);
  }, [running]);
  const [contentMounted, setContentMounted] = useState(running);

  const { scrollRef, onScroll, scrollToBottom } = usePanelFollowScroll(open);

  const buildingNow =
    running && building !== undefined && building.tools.length > 0 ? building : null;
  const pendingTools: Array<{ index?: number; name: string; bytes: number; target?: string }> =
    (() => {
      if (!running) return [];
      if (buildingNow) return buildingNow.tools;
      if (inFlightTool && inFlightTool.status === 'streaming') {
        return [{ name: inFlightTool.name, bytes: 0 }];
      }
      return [];
    })();
  const canExpand =
    activity.length > 0 ||
    pendingTools.length > 0 ||
    (running && inFlightTool !== undefined) ||
    showWorkspacePeers;

  const waiting = Boolean(waitingPermission);

  const toolRows = useMemo(
    () =>
      activity.filter((row) => row.kind === 'activity' && row.segment.type === 'tool') as Array<{
        kind: 'activity';
        segment: Extract<TurnSegment, { type: 'tool' }>;
      }>,
    [activity],
  );
  const callCount = toolRows.length;
  const added = toolRows.reduce((sum, row) => sum + (row.segment.diffstat?.added ?? 0), 0);
  const removed = toolRows.reduce((sum, row) => sum + (row.segment.diffstat?.removed ?? 0), 0);

  const currentTool = (() => {
    for (let i = toolRows.length - 1; i >= 0; i--) {
      if (toolRows[i].segment.ok === undefined) return toolRows[i].segment;
    }
    return null;
  })();
  const errCount = toolRows.filter((row) => row.segment.ok === false).length;
  const pendingHead =
    !currentTool && pendingTools.length > 0 ? pendingTools[pendingTools.length - 1] : null;
  const headWord: ReactNode = currentTool
    ? RUN_TOOL_VERB[currentTool.toolName] ?? formatToolDisplayName(currentTool.toolName)
    : pendingHead
      ? 'Calling'
      : inFlightTool && running
        ? 'Calling'
        : <RotatingActivityWord running={running} />;
  const headTarget = currentTool
    ? getToolSegmentMeta(currentTool).runTarget
    : pendingHead
      ? pendingTools.length > 1
        ? pendingTools.map((tool) => formatToolDisplayName(tool.name)).join(', ')
        : pendingHead.target
          ? `${formatToolDisplayName(pendingHead.name)} · ${pendingHead.target}`
          : formatToolDisplayName(pendingHead.name)
      : inFlightTool && running
        ? formatToolDisplayName(inFlightTool.name)
        : '';
  const durLabel =
    typeof processingMs === 'number' && processingMs >= 0
      ? `${(processingMs / 1000).toFixed(1)}s`
      : null;
  const configEventCount = useMemo(
    () =>
      activity.reduce(
        (sum, row) => sum + (row.kind === 'harness-notif' ? row.events.length : 0),
        0,
      ),
    [activity],
  );
  const doneLabel: ReactNode =
    !running && callCount > 0
      ? `${stopped ? 'Stopped after' : 'Worked for'}${durLabel ? ` ${durLabel}` : ''}${errCount ? ` · ${errCount} error${errCount === 1 ? '' : 's'} recovered` : ''}`
      : !running && callCount === 0
        ? configEventCount > 0 && showWorkspacePeers
          ? 'Session updates & workspace activity'
          : configEventCount > 0
            ? 'Configuration updates'
            : showWorkspacePeers
              ? 'Workspace activity'
              : ACTIVITY_WORDS[0]
        : ACTIVITY_WORDS[0];

  const compactCount = activity.filter((row) => row.kind === 'compaction').length;
  const compactMarker =
    compactCount > 0
      ? ` · ${compactCount === 1 ? '1 compaction' : `${compactCount} compactions`}`
      : '';

  const workspaceName = useStore(
    (state) =>
      state.agentWorkspaces.find((entry) => entry.id === state.activeAgentWorkspaceId)?.label ??
      null,
  );
  const openDiffPanel = useStore((state) => state.openDiffPanel);

  const filesRef = useRef<HTMLDivElement | null>(null);
  const [filesOpen, setFilesOpen] = useState(false);
  const [filesHidden, setFilesHidden] = useState(0);

  const runFiles = useMemo(
    () =>
      toolRows
        .map((row) => {
          const meta = getToolSegmentMeta(row.segment);
          const stat = meta.lineStat;
          if (!stat || (!stat.added && !stat.removed)) return null;
          const target = meta.runTarget;
          if (!target) return null;
          return {
            key: row.segment.toolCallId ?? `f-${target}`,
            path: target,
            add: stat.added,
            del: stat.removed,
          };
        })
        .filter((file): file is NonNullable<typeof file> => file !== null),
    [toolRows],
  );

  useLayoutEffect(() => {
    if (filesOpen) {
      setFilesHidden(0);
      return;
    }
    const box = filesRef.current;
    if (!box) return;
    const measure = () => {
      let hidden = 0;
      box.querySelectorAll<HTMLElement>(':scope > .fchip').forEach((chip) => {
        if (chip.offsetTop >= RF_PEEK_TOP) hidden++;
      });
      setFilesHidden(hidden);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(box);
    return () => ro.disconnect();
  }, [filesOpen, runFiles.length, running, waiting]);

  const phases = useMemo(() => buildPhases(activity), [activity]);
  const [showAllSteps, setShowAllSteps] = useState(false);
  const { visiblePhases, hiddenStepCount } = useMemo(() => {
    const phaseWeight = (phase: PillPhase): number =>
      phase.kind === 'step' ? Math.max(1, phase.items.length) : 1;
    let totalItems = 0;
    for (const phase of phases) totalItems += phaseWeight(phase);
    if (showAllSteps || totalItems <= RUN_TAIL_STEP_LIMIT) {
      return { visiblePhases: phases, hiddenStepCount: 0 };
    }
    let keptItems = 0;
    let startIdx = phases.length - 1;
    for (let i = phases.length - 1; i >= 0; i -= 1) {
      keptItems += phaseWeight(phases[i]);
      startIdx = i;
      if (keptItems >= RUN_TAIL_STEP_LIMIT) break;
    }
    let hidden = 0;
    for (let i = 0; i < startIdx; i += 1) {
      hidden += phaseWeight(phases[i]);
    }
    return { visiblePhases: phases.slice(startIdx), hiddenStepCount: hidden };
  }, [phases, showAllSteps]);

  const executingSegment = (() => {
    if (!running) return null;
    for (let i = phases.length - 1; i >= 0; i--) {
      const phase = phases[i];
      if (phase.kind !== 'step') continue;
      for (let j = phase.items.length - 1; j >= 0; j--) {
        const row = phase.items[j];
        if (row.kind === 'activity' && row.segment.type === 'tool' && row.segment.summary === undefined) {
          return row.segment;
        }
      }
    }
    return null;
  })();

  const livePendingTools: Array<{
    index?: number;
    name: string;
    bytes?: number;
    target?: string;
  }> = (() => {
    if (!running || executingSegment) return [];
    if (pendingTools.length > 0) return pendingTools;
    if (inFlightTool) return [{ name: inFlightTool.name }];
    return [];
  })();

  const ribbonRef = useRef<HTMLDivElement | null>(null);
  const [ribbonWidth, setRibbonWidth] = useState(0);

  useLayoutEffect(() => {
    const el = ribbonRef.current;
    if (!el) return;
    const measure = () => {
      const style = getComputedStyle(el);
      const padL = parseFloat(style.paddingLeft) || 0;
      const padR = parseFloat(style.paddingRight) || 0;
      const next = Math.max(0, Math.floor(el.clientWidth - padL - padR));
      setRibbonWidth((prev) => (prev === next ? prev : next));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [activity.length > 0 || running]);

  type RibbonCell =
    | { separator: true; key: string; label?: string }
    | { cell: ReactNode; key: string };
  const { ribbonCells, hiddenRibbonCount } = useMemo(() => {
    const GAP = 3;
    const rowWidth = Math.max(120, (ribbonWidth > 0 ? ribbonWidth : 640) - 4);
    const pendingCount = livePendingTools.length;

    const itemWidth = (row: PillRowish): number => {
      if (row.kind === 'activity' && row.segment.type === 'tool') return 8;
      if (row.kind === 'steer' || row.kind === 'harness-notif') return 13;
      return 7;
    };
    const isSeparatorRow = (row: PillRowish): boolean =>
      !(row.kind === 'activity' && row.segment.type === 'tool') &&
      row.kind !== 'steer' &&
      row.kind !== 'harness-notif';

    const fitsInMaxRows = (offset: number): boolean => {
      let rowNum = 1;
      let x = 0;
      const push = (w: number): boolean => {
        if (x === 0) {
          x = w;
          return true;
        }
        if (x + GAP + w <= rowWidth) {
          x += GAP + w;
          return true;
        }
        rowNum += 1;
        x = w;
        return rowNum <= RUN_RIBBON_MAX_ROWS;
      };

      if (offset > 0) {
        const digits = String(offset).length;
        const badgeW = 18 + digits * 6.5 + 2;
        if (!push(badgeW)) return false;
      }
      for (let i = offset; i < activity.length; i += 1) {
        const relIndex = i - offset;
        const entry = activity[i];
        if (relIndex === 0 && isSeparatorRow(entry)) continue;
        if (!push(itemWidth(entry))) return false;
      }
      for (let p = 0; p < pendingCount; p += 1) {
        if (!push(8)) return false;
      }
      if (running && !push(2)) return false;
      return rowNum <= RUN_RIBBON_MAX_ROWS;
    };

    let startOffset = 0;
    if (!fitsInMaxRows(0)) {
      let lo = 1;
      let hi = activity.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (fitsInMaxRows(mid)) hi = mid;
        else lo = mid + 1;
      }
      startOffset = lo;
    }

    const slice = startOffset > 0 ? activity.slice(startOffset) : activity;
    const cells: RibbonCell[] = slice.flatMap((row, relIndex): RibbonCell[] => {
      const index = startOffset + relIndex;
      const key = `rc-${index}`;
      if (row.kind === 'activity' && row.segment.type === 'tool') {
        const st =
          waiting && row.segment.ok === undefined ? 'wait' : runToolStatus(row.segment, running);
        const kindCls = RUN_WRITE_TOOLS.has(row.segment.toolName)
          ? 'k-w'
          : RUN_EXEC_TOOLS.has(row.segment.toolName)
            ? 'k-x'
            : 'k-r';
        const fresh = running && st !== 'run' && st !== 'wait' ? ' fresh' : '';
        const target = getToolSegmentMeta(row.segment).runTarget;
        const displayName = formatToolDisplayName(row.segment.toolName);
        return [
          {
            cell: (
              <Tip label={`${displayName}${target ? ` · ${target}` : ''}`}>
                <button
                  type="button"
                  tabIndex={-1}
                  className={cx('cell', kindCls, `s-${st}`, fresh)}
                  aria-label={`${displayName} ${target}`}
                />
              </Tip>
            ),
            key,
          },
        ];
      }
      if (row.kind === 'steer') {
        return [
          {
            cell: (
              <Tip label={`User Input · ${row.segment.text.slice(0, 60)}`}>
                <button type="button" tabIndex={-1} className="cell k-steer" aria-label="User Input" />
              </Tip>
            ),
            key,
          },
        ];
      }
      if (row.kind === 'harness-notif') {
        const tone = harnessNotifTone(row.events);
        const label = harnessNotifTooltip(row.events);
        return [
          {
            cell: (
              <Tip label={label}>
                <button
                  type="button"
                  tabIndex={-1}
                  className={cx('cell k-notif', `tone-${tone}`)}
                  aria-label={label}
                />
              </Tip>
            ),
            key,
          },
        ];
      }
      if (row.kind === 'interm' || (row.kind === 'activity' && row.segment.type === 'reasoning')) {
        const phaseText =
          row.segment.type === 'text' || row.segment.type === 'reasoning' ? row.segment.text : '';
        let stepsAfter = 0;
        for (let j = index + 1; j < activity.length; j++) {
          const next = activity[j];
          if (
            next.kind === 'interm' ||
            (next.kind === 'activity' && next.segment.type === 'reasoning')
          ) {
            break;
          }
          stepsAfter++;
        }
        return [
          {
            separator: true,
            key,
            label: `${(phaseText || 'New phase').slice(0, 60)} · ${stepsAfter} step${stepsAfter === 1 ? '' : 's'}`,
          },
        ];
      }
      return [{ separator: true, key }];
    });
    return { ribbonCells: cells, hiddenRibbonCount: startOffset };
  }, [activity, waiting, running, ribbonWidth, livePendingTools.length]);

  if (open && !contentMounted) setContentMounted(true);
  useEffect(() => {
    if (open) return;
    const timer = window.setTimeout(() => setContentMounted(false), 330);
    return () => window.clearTimeout(timer);
  }, [open]);

  const tailRow = activity[activity.length - 1];
  const tailSegment = tailRow && tailRow.kind !== 'harness-notif' ? tailRow.segment : undefined;
  const tailLength =
    tailSegment && (tailSegment.type === 'reasoning' || tailSegment.type === 'text')
      ? tailSegment.text.length
      : 0;

  useEffect(() => {
    if (!open) return;
    scrollToBottom();
  }, [open, activity.length, running, tailLength, scrollToBottom]);

  return (
    <div className="w-full">
      <div className={cx('run', running && 'live', waiting && 'waiting')}>
        <button
          type="button"
          className="run-head"
          onClick={canExpand ? () => setOpen((value) => !value) : undefined}
          style={canExpand ? undefined : { cursor: 'default' }}
          aria-expanded={canExpand ? open : undefined}
          aria-label={
            canExpand
              ? open
                ? 'Collapse this turn’s run panel'
                : 'Expand this turn’s run panel'
              : 'Turn status and notifications'
          }
        >
          <span className="run-st">
            {running ? (
              waiting ? (
                <Hand className="ic st-w" aria-hidden="true" />
              ) : (
                <PxSpin />
              )
            ) : stopped ? (
              <Square className="ic st-s" aria-hidden="true" />
            ) : errCount ? (
              <AlertTriangle className="ic st-w" aria-hidden="true" />
            ) : (
              <Check className="ic st-ok" aria-hidden="true" />
            )}
          </span>

          <span className="run-now">
            {running ? (
              waiting ? (
                <b>Waiting for your approval</b>
              ) : (
                <>
                  <b>{headWord}</b>
                  {headTarget ? (
                    <>
                      {' '}
                      <code>{headTarget}</code>
                    </>
                  ) : null}
                </>
              )
            ) : (
              <b>
                {doneLabel}
                {compactMarker}
              </b>
            )}
          </span>

          {callCount > 0 || added > 0 || removed > 0 || (!running && callCount === 0 && configEventCount > 0) ? (
            <span className="run-meta">
              {callCount > 0 ? (
                <span className="rn">
                  {callCount} step{callCount === 1 ? '' : 's'}
                </span>
              ) : !running && configEventCount > 0 ? (
                <span className="rn">
                  {configEventCount} update{configEventCount === 1 ? '' : 's'}
                </span>
              ) : null}
              {added > 0 || removed > 0 ? (
                <span className="rn">
                  {added > 0 ? <em className="p">+{added}</em> : null}
                  {added > 0 && removed > 0 ? ' ' : null}
                  {removed > 0 ? <em className="m">−{removed}</em> : null}
                </span>
              ) : null}
            </span>
          ) : null}

          {canExpand ? (
            <ChevronDown
              className="chev"
              style={{
                width: 15,
                height: 15,
                flexShrink: 0,
                color: 'var(--faint)',
                transition: 'transform .2s',
                transform: open ? undefined : 'rotate(-90deg)',
              }}
              aria-hidden="true"
            />
          ) : null}
        </button>

        {ribbonCells.length > 0 || running ? (
          <div ref={ribbonRef} className="ribbon">
            {hiddenRibbonCount > 0 ? (
              <span
                className="tag"
                style={{ fontSize: 10, padding: '0 5px', marginRight: 2 }}
                title={`${hiddenRibbonCount} earlier completed activity items folded`}
              >
                +{hiddenRibbonCount}
              </span>
            ) : null}
            {ribbonCells.map((item, index) =>
              'separator' in item ? (
                index > 0 ? (
                  <Tip key={`rb-sep-${index}`} label={item.label}>
                    <span className="rb-sep" aria-label="Phase separator" />
                  </Tip>
                ) : null
              ) : (
                <span key={item.key}>{item.cell}</span>
              ),
            )}
            {livePendingTools.map((tool, index) => (
              <span
                key={`rb-pend-${tool.index ?? index}-${tool.name}`}
                className="cell pending"
                aria-label={`Preparing ${formatToolDisplayName(tool.name)}`}
              />
            ))}
            {running ? <span className="cell head" aria-hidden="true" /> : null}
          </div>
        ) : null}

        {waiting && !open ? <p className="run-say keep">Waiting for your approval</p> : null}

        {waiting && waitingPermission ? <RunAskBox request={waitingPermission} /> : null}

        {canExpand ? (
          <div className={cx('col activity-panel', !open && 'shut')} aria-hidden={!open}>
            <div className="col-in">
              {contentMounted ? (
                <div
                  ref={scrollRef}
                  onScroll={onScroll}
                  className="activity-panel-scroll inner-scroll"
                  style={{ maxHeight: 420, overflowY: 'auto', padding: '0 0 4px' }}
                >
                  {(() => {
                    const isSuppressed = (row: { toolCallId?: string }): boolean =>
                      suppressVisual !== undefined &&
                      suppressVisual !== null &&
                      row.toolCallId !== undefined &&
                      row.toolCallId === suppressVisual.toolCallId;
                    const isSuperseded = (segment: unknown): boolean =>
                      supersededVisualSegments?.has(segment as TurnSegment) ?? false;

                    return (
                      <ol className="phases">
                        {hiddenStepCount > 0 ? (
                          <li className="phs" style={{ padding: '4px 0' }}>
                            <button
                              type="button"
                              className="btn ghost xs"
                              onClick={() => setShowAllSteps(true)}
                              style={{ fontSize: 11, width: '100%', justifyContent: 'center' }}
                            >
                              <ChevronUp className="ic" aria-hidden="true" />
                              Show {hiddenStepCount} earlier completed step
                              {hiddenStepCount === 1 ? '' : 's'}
                            </button>
                          </li>
                        ) : showAllSteps && phases.length > RUN_TAIL_STEP_LIMIT ? (
                          <li className="phs" style={{ padding: '4px 0' }}>
                            <button
                              type="button"
                              className="btn ghost xs"
                              onClick={() => setShowAllSteps(false)}
                              style={{ fontSize: 11, width: '100%', justifyContent: 'center' }}
                            >
                              Fold earlier completed steps
                            </button>
                          </li>
                        ) : null}
                        {visiblePhases.map((phase) => {
                          if (phase.kind === 'harness-notif') {
                            const tone = harnessNotifTone(phase.events);
                            return (
                              <li
                                key={phase.key}
                                className={cx('phs phs-notif pill-row-enter', `tone-${tone}`)}
                              >
                                <TimelineHarnessNotifRow events={phase.events} />
                              </li>
                            );
                          }
                          if (phase.kind === 'steer') {
                            return (
                              <li key={phase.key} className="phs phs-steer pill-row-enter">
                                <TimelineSteerRow segment={phase.segment} />
                              </li>
                            );
                          }
                          return (
                            <li
                              key={phase.key}
                              className={cx(
                                'phs phs-step',
                                phase.say?.kind === 'reasoning' && 'has-reason',
                              )}
                            >
                              {phase.say ? (
                                phase.say.kind === 'text' ? (
                                  <div className="ph-say md-compact">
                                    <StreamText
                                      text={
                                        (phase.say.segment as Extract<TurnSegment, { type: 'text' }>)
                                          .text
                                      }
                                      live={
                                        running &&
                                        tailSegment === phase.say.segment
                                      }
                                      className="md-compact"
                                    />
                                  </div>
                                ) : (
                                  <ReasoningBlock
                                    turnId={turnId}
                                    segmentId={
                                      (
                                        phase.say.segment as Extract<
                                          TurnSegment,
                                          { type: 'reasoning' }
                                        >
                                      ).id
                                    }
                                    text={
                                      (
                                        phase.say.segment as Extract<
                                          TurnSegment,
                                          { type: 'reasoning' }
                                        >
                                      ).text
                                    }
                                    live={
                                      (
                                        phase.say.segment as Extract<
                                          TurnSegment,
                                          { type: 'reasoning' }
                                        >
                                      ).status === 'streaming'
                                    }
                                    keepOpen={reasoningKeepOpen}
                                    showCat={false}
                                    onDelete={!running ? () => onClearReasoning(turnId) : undefined}
                                  />
                                )
                              ) : null}
                              {phase.items.map((row, itemIndex) => {
                                if (row.kind === 'harness-notif') {
                                  return (
                                    <div key={`hn-${row.id}-${itemIndex}`} className="pill-row-enter">
                                      <TimelineHarnessNotifRow events={row.events} />
                                    </div>
                                  );
                                }
                                if (row.kind === 'steer') {
                                  return (
                                    <div key={`st-${itemIndex}`} className="pill-row-enter">
                                      <TimelineSteerRow segment={row.segment} />
                                    </div>
                                  );
                                }
                                return (
                                  <div
                                    key={
                                      row.segment.id ||
                                      `tc-${row.segment.type === 'tool' ? row.segment.toolCallId ?? itemIndex : itemIndex}`
                                    }
                                    className="pill-row-enter"
                                    style={{ minWidth: 0 }}
                                  >
                                    <CallRow
                                      row={row}
                                      running={
                                        row.segment.type === 'tool' &&
                                        (row.segment as Extract<TurnSegment, { type: 'tool' }>)
                                          .summary === undefined &&
                                        running
                                      }
                                      workspaceName={workspaceName}
                                      turnId={turnId}
                                      onDeleteToolCall={!running ? onDeleteToolCall : undefined}
                                    />
                                    {row.segment.type === 'tool' && row.segment.visual ? (
                                      !isSuppressed(row.segment as { toolCallId?: string }) &&
                                      !isSuperseded(row.segment) ? (
                                        <VisualCard
                                          visual={row.segment.visual}
                                          onFullscreen={onFullscreenVisual}
                                        />
                                      ) : (
                                        <div
                                          style={{
                                            marginTop: 6,
                                            fontSize: 11,
                                            fontStyle: 'italic',
                                            color: 'var(--faint)',
                                          }}
                                        >
                                          {isSuperseded(row.segment)
                                            ? 'Visual updated in place'
                                            : 'Visual Render Moved'}
                                        </div>
                                      )
                                    ) : null}
                                    {row.segment.type === 'tool' &&
                                    row.segment.toolName === 'image' &&
                                    row.segment.ok !== false &&
                                    renderableToolImages(row.segment.toolImages).length > 0 ? (
                                      <div
                                        style={{
                                          display: 'flex',
                                          gap: 6,
                                          flexWrap: 'wrap',
                                          marginTop: 6,
                                        }}
                                      >
                                        {renderableToolImages(row.segment.toolImages).map(
                                          (url, imageIndex) => (
                                            <img
                                              key={imageIndex}
                                              src={url}
                                              alt={`Generated image ${imageIndex + 1}`}
                                              style={{
                                                maxHeight: 120,
                                                maxWidth: '100%',
                                                borderRadius: 'var(--r-md)',
                                                border: '1px solid var(--line)',
                                              }}
                                            />
                                          ),
                                        )}
                                      </div>
                                    ) : null}
                                  </div>
                                );
                              })}
                            </li>
                          );
                        })}
                        {livePendingTools.length > 0 ? (
                          <li className="phs phs-step">
                            {livePendingTools.map((tool, toolIndex) => (
                              <PendingToolRow
                                key={`pend-${tool.index ?? toolIndex}-${tool.name}`}
                                name={tool.name}
                                target={tool.target}
                                bytes={tool.bytes}
                              />
                            ))}
                          </li>
                        ) : null}
                        {showWorkspacePeers ? (
                          <li className="phs phs-peer pill-row-enter">
                            <WorkspacePeerNotifPanel />
                          </li>
                        ) : null}
                      </ol>
                    );
                  })()}
                </div>
              ) : null}
            </div>
          </div>
        ) : null}

        {!running && !waiting && runFiles.length > 0 ? (
          <div
            ref={filesRef}
            className={cx('run-files', filesHidden > 0 && !filesOpen && 'rf-clip')}
          >
            {runFiles.map((file) => (
              <button
                type="button"
                key={file.key}
                className="fchip"
                data-tip="Review in Diff"
                onClick={() => openDiffPanel(turnId)}
              >
                <FileText className="ic" aria-hidden="true" />
                <span>{file.path}</span>
                {file.add ? (
                  <em className="p" style={{ color: 'rgb(var(--c-ok))', fontStyle: 'normal' }}>
                    +{file.add}
                  </em>
                ) : null}
                {file.del ? (
                  <em className="m" style={{ color: 'rgb(var(--c-danger))', fontStyle: 'normal' }}>
                    −{file.del}
                  </em>
                ) : null}
              </button>
            ))}
            {filesHidden > 0 && !filesOpen ? (
              <button
                type="button"
                className="rf-veil"
                onClick={() => setFilesOpen(true)}
                aria-label={`Show ${filesHidden} more file${filesHidden === 1 ? '' : 's'}`}
              >
                <span>+{filesHidden} more</span>
              </button>
            ) : null}
            {filesOpen ? (
              <button
                type="button"
                className="rf-less"
                onClick={() => setFilesOpen(false)}
                aria-label="Show fewer files"
              >
                <span>Show less</span>
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
});
