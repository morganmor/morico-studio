import { memo, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Bell,
  Check,
  ChevronDown,
  Eye,
  FileText,
  Filter,
  Gauge,
  Lock,
  PlugZap,
  SquareTerminal,
  VolumeX,
  Waypoints,
} from '../icons';
import type {
  HarnessConfigEventMeta,
  TurnHarnessEvent,
  WorkspacePeerSession,
} from '../../types';
import { formatToolDisplayName } from '../../lib/toolDisplay';
import { useStore } from '../../store/useStore';
import { Tip, cx } from '../ui';
import { CollapsePanel } from './StreamPrimitives';

export type NotifTone = 'info' | 'warn' | 'block';

export function configEventIcon(kind: HarnessConfigEventMeta['kind']): typeof FileText {
  switch (kind) {
    case 'system_prompt':
      return FileText;
    case 'tools_bucket':
      return PlugZap;
    case 'probation':
      return Gauge;
    case 'enforcement':
      return Lock;
    case 'read_only':
      return Eye;
    case 'mute_output':
      return VolumeX;
    case 'workflow':
      return Waypoints;
    case 'classifier':
      return Filter;
    case 'shell_list':
      return SquareTerminal;
  }
}

function categoryLabelForKind(kind: HarnessConfigEventMeta['kind'] | undefined, addonId: string): string {
  switch (kind) {
    case 'probation':
      return 'Probation Notification';
    case 'enforcement':
      return 'Enforcement Notification';
    case 'tools_bucket':
      return 'Tools Bucket';
    case 'mute_output':
      return 'Mute Output';
    case 'read_only':
      return 'Read-Only Mode';
    case 'system_prompt':
      return 'System Prompt';
    case 'workflow':
      return 'Workflow';
    case 'classifier':
      return 'Classifier';
    case 'shell_list':
      return 'Shell List';
    default:
      return addonId && addonId !== 'harness-config'
        ? `Harness · ${addonId}`
        : 'Harness Notification';
  }
}

export function harnessNotifTone(events: TurnHarnessEvent[]): NotifTone {
  for (const ev of events) {
    if (ev.level === 'block' || (ev.configMeta?.seizedTools?.length ?? 0) > 0) return 'block';
  }
  for (const ev of events) {
    if (ev.level === 'warn') return 'warn';
  }
  return 'info';
}

function formatEventTime(at?: number): string {
  if (!at) return '';
  return new Date(at).toLocaleTimeString(undefined, {
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatEventTimeFull(at?: number): string {
  if (!at) return '';
  return new Date(at).toLocaleTimeString(undefined, {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function buildCompactBatchTokens(
  events: TurnHarnessEvent[],
  leadKind: HarnessConfigEventMeta['kind'] | undefined,
): string[] {
  // Collapse consecutive transitions of the same kind (e.g. Tier 1->2, 2->3, 3->4 => Tier 1 -> Tier 4)
  type CollapsedGroup = {
    kind?: HarnessConfigEventMeta['kind'];
    first: TurnHarnessEvent;
    last: TurnHarnessEvent;
    seizedCount: number;
    restoredCount: number;
    seizedSample?: string;
    restoredSample?: string;
  };
  const groups: CollapsedGroup[] = [];
  for (const ev of events) {
    const kind = ev.configMeta?.kind;
    const prev = groups[groups.length - 1];
    if (kind && prev && prev.kind === kind && kind !== 'system_prompt') {
      prev.last = ev;
      prev.seizedCount += ev.configMeta?.seizedTools?.length ?? 0;
      prev.restoredCount += ev.configMeta?.restoredTools?.length ?? 0;
      if (!prev.seizedSample && ev.configMeta?.seizedTools?.[0]) {
        prev.seizedSample = formatToolDisplayName(ev.configMeta.seizedTools[0]);
      }
      if (!prev.restoredSample && ev.configMeta?.restoredTools?.[0]) {
        prev.restoredSample = formatToolDisplayName(ev.configMeta.restoredTools[0]);
      }
      continue;
    }
    groups.push({
      kind,
      first: ev,
      last: ev,
      seizedCount: ev.configMeta?.seizedTools?.length ?? 0,
      restoredCount: ev.configMeta?.restoredTools?.length ?? 0,
      seizedSample: ev.configMeta?.seizedTools?.[0]
        ? formatToolDisplayName(ev.configMeta.seizedTools[0])
        : undefined,
      restoredSample: ev.configMeta?.restoredTools?.[0]
        ? formatToolDisplayName(ev.configMeta.restoredTools[0])
        : undefined,
    });
  }

  const tokens: string[] = [];
  for (const group of groups) {
    const firstMeta = group.first.configMeta;
    const lastMeta = group.last.configMeta;
    if (group.kind === 'probation') {
      const start = firstMeta?.prevValue;
      const end = lastMeta?.nextValue;
      const prefix = leadKind === 'probation' ? '' : 'Probation ';
      if (start !== undefined && end !== undefined) {
        tokens.push(`${prefix}${String(start)} → ${String(end)}`);
      } else if (lastMeta?.title) {
        tokens.push(lastMeta.title);
      }
      continue;
    }
    if (group.kind === 'enforcement') {
      const start = firstMeta?.prevValue;
      const end = lastMeta?.nextValue;
      const prefix = leadKind === 'enforcement' ? '' : 'Enforcement ';
      if (start !== undefined && end !== undefined) {
        tokens.push(`${prefix}${String(start)} → ${String(end)}`);
      } else if (lastMeta?.title) {
        tokens.push(lastMeta.title);
      }
      continue;
    }
    if (group.kind === 'tools_bucket') {
      if (group.seizedCount > 0) {
        tokens.push(
          group.seizedCount === 1 && group.seizedSample
            ? `Seized ${group.seizedSample}`
            : `${group.seizedCount} Tools Seized`,
        );
      }
      if (group.restoredCount > 0) {
        tokens.push(
          group.restoredCount === 1 && group.restoredSample
            ? `Restored ${group.restoredSample}`
            : `${group.restoredCount} Tools Restored`,
        );
      }
      if (group.seizedCount === 0 && group.restoredCount === 0 && lastMeta?.title) {
        tokens.push(lastMeta.title);
      }
      continue;
    }
    if (group.kind === 'mute_output') {
      const on = lastMeta?.nextValue === true;
      tokens.push(leadKind === 'mute_output' ? (on ? 'ON' : 'OFF') : on ? 'Mute Output ON' : 'Mute Output OFF');
      continue;
    }
    if (group.kind === 'read_only') {
      const on = lastMeta?.nextValue === true;
      tokens.push(leadKind === 'read_only' ? (on ? 'ON' : 'OFF') : on ? 'Read-Only ON' : 'Read-Only OFF');
      continue;
    }
    if (group.kind === 'system_prompt') {
      tokens.push(
        leadKind === 'system_prompt'
          ? lastMeta?.title?.replace(/^System Prompt\s*/i, '') || 'Updated'
          : lastMeta?.title || 'System Prompt Updated',
      );
      continue;
    }
    if (group.kind === 'workflow') {
      const start = firstMeta?.prevValue;
      const end = lastMeta?.nextValue;
      if (start !== undefined && end !== undefined) {
        tokens.push(`${leadKind === 'workflow' ? '' : 'Workflow '}${String(start)} → ${String(end)}`);
      } else if (lastMeta?.title) {
        tokens.push(lastMeta.title);
      }
      continue;
    }
    if (group.kind === 'classifier') {
      tokens.push(leadKind === 'classifier' ? 'System Injection' : 'Classifier Injection');
      continue;
    }
    if (group.kind === 'shell_list') {
      const start = firstMeta?.prevValue;
      const end = lastMeta?.nextValue;
      if (start !== undefined && end !== undefined) {
        tokens.push(`${leadKind === 'shell_list' ? '' : 'Shell List '}${String(start)} → ${String(end)}`);
      } else if (lastMeta?.title) {
        tokens.push(lastMeta.title.replace(/^Shell List\s*·\s*/i, ''));
      }
      continue;
    }
    const clean = group.last.text.trim();
    if (clean) {
      tokens.push(clean.length > 56 ? `${clean.slice(0, 53)}…` : clean);
    }
  }
  return tokens;
}

function summarizeBatch(events: TurnHarnessEvent[]): {
  tone: NotifTone;
  leadLabel: string;
  leadKind?: HarnessConfigEventMeta['kind'];
  tokens: string[];
  time: string;
} {
  const tone = harnessNotifTone(events);
  // Pick the highest-priority event for the headline category (block > warn > first configMeta > first)
  const lead =
    events.find((ev) => ev.configMeta?.kind === 'probation' || ev.configMeta?.kind === 'enforcement') ??
    events.find((ev) => ev.level === 'block') ??
    events.find((ev) => ev.level === 'warn') ??
    events.find((ev) => ev.configMeta !== undefined) ??
    events[0];
  const leadKind = lead?.configMeta?.kind;
  const leadLabel = lead ? categoryLabelForKind(leadKind, lead.addonId) : 'Harness Notification';
  const tokens = buildCompactBatchTokens(events, leadKind);
  const lastAt = events[events.length - 1]?.at;
  return { tone, leadLabel, leadKind, tokens, time: formatEventTime(lastAt) };
}

export function harnessNotifTooltip(events: TurnHarnessEvent[]): string {
  if (events.length === 0) return 'Harness Notification';
  const { leadLabel, tokens } = summarizeBatch(events);
  return tokens.length > 0 ? `${leadLabel} · ${tokens.slice(0, 3).join(' · ')}` : leadLabel;
}

function RunConfigEventDetail({ entry }: { entry: TurnHarnessEvent }) {
  const [diffOpen, setDiffOpen] = useState(false);
  const meta = entry.configMeta;
  const Icon = meta ? configEventIcon(meta.kind) : Bell;
  const seized = meta?.seizedTools ?? [];
  const restored = meta?.restoredTools ?? [];
  const hasValueTransition =
    meta !== undefined && meta.prevValue !== undefined && meta.nextValue !== undefined;
  const hasPromptDiff =
    meta?.kind === 'system_prompt' &&
    (meta.promptPreview !== undefined || meta.prevPromptPreview !== undefined);
  const timeFull = formatEventTimeFull(entry.at);
  const toneCls =
    entry.level === 'block' ? 'tone-block' : entry.level === 'warn' ? 'tone-warn' : undefined;

  return (
    <div className={cx('run-cfg-detail', toneCls)}>
      <div className="run-cfg-detail-head">
        <Icon
          className="ic"
          style={{
            width: 13,
            height: 13,
            flexShrink: 0,
            color:
              entry.level === 'block'
                ? 'rgb(var(--c-danger))'
                : entry.level === 'warn'
                  ? 'rgb(var(--c-warn))'
                  : 'rgb(var(--c-accent))',
          }}
          aria-hidden="true"
        />
        <span className="run-cfg-detail-title">
          {meta?.title ?? `Harness Event · ${entry.addonId}`}
        </span>
        {hasValueTransition && meta ? (
          <span className="run-cfg-badge">
            {String(meta.prevValue)} → {String(meta.nextValue)}
          </span>
        ) : null}
        {meta?.kind === 'tools_bucket' || meta?.kind === 'shell_list' ? (
          <Tip label="Provider tool catalog & system prompt remain intact — blocking is enforced purely at the harness layer so KV-cache discounts are preserved">
            <span className="run-cfg-badge kv-safe">KV-Cache Intact</span>
          </Tip>
        ) : null}
        {timeFull ? <span className="run-cfg-time ml-auto">{timeFull}</span> : null}
      </div>

      {meta?.summary || entry.text ? (
        <div className="run-cfg-detail-summary">{meta?.summary ?? entry.text}</div>
      ) : null}

      {seized.length > 0 || restored.length > 0 ? (
        <div className="hcfg-chips">
          {seized.map((wireName) => (
            <span key={`sz-${wireName}`} className="hcfg-chip seized">
              <Lock className="ic" style={{ width: 11, height: 11 }} aria-hidden="true" />
              Seized: {formatToolDisplayName(wireName)}
            </span>
          ))}
          {restored.map((wireName) => (
            <span key={`rs-${wireName}`} className="hcfg-chip restored">
              <Check className="ic" style={{ width: 11, height: 11 }} aria-hidden="true" />
              Restored: {formatToolDisplayName(wireName)}
            </span>
          ))}
        </div>
      ) : null}

      {hasPromptDiff ? (
        <div>
          <button
            type="button"
            className="btn ghost xs"
            onClick={() => setDiffOpen((prev) => !prev)}
            style={{ fontSize: 11, height: 22, padding: '0 8px' }}
          >
            {diffOpen ? 'Hide prompt diff' : 'View prompt diff'}
          </button>
        </div>
      ) : null}

      {hasPromptDiff && meta ? (
        <CollapsePanel open={diffOpen}>
          <div className="hcfg-diff-grid">
            <div className="hcfg-diff-box inner-scroll">
              <span className="hcfg-diff-label">Before</span>
              {meta.prevPromptPreview ? meta.prevPromptPreview : '(empty)'}
            </div>
            <div className="hcfg-diff-box inner-scroll">
              <span className="hcfg-diff-label">After</span>
              {meta.promptPreview ? meta.promptPreview : '(empty)'}
            </div>
          </div>
        </CollapsePanel>
      ) : null}
    </div>
  );
}

/**
 * Interleaved timeline step pill inside RunPill's `.phases` sequence flow.
 * Consecutive configuration changes at the same step gap collapse into one
 * semantic pill row (e.g. `Probation Notification · Tier 1 → Tier 2 · 31 Tools Seized`)
 * that expands inline on click to inspect full details.
 */
export const TimelineHarnessNotifRow = memo(function TimelineHarnessNotifRow({
  events,
}: {
  events: TurnHarnessEvent[];
}) {
  const [open, setOpen] = useState(false);
  const summary = useMemo(() => summarizeBatch(events), [events]);
  if (events.length === 0) return null;

  const LeadIcon =
    summary.tone === 'block' && summary.leadKind === 'probation'
      ? AlertTriangle
      : summary.leadKind
        ? configEventIcon(summary.leadKind)
        : Bell;
  const visibleTokens = summary.tokens.slice(0, 3);
  const hiddenTokenCount = Math.max(0, summary.tokens.length - visibleTokens.length);

  return (
    <div
      className={cx('tl-pill', `tone-${summary.tone}`, open && 'is-open')}
      role="region"
      aria-label={summary.leadLabel}
    >
      <button
        type="button"
        className="tl-pill-trigger"
        onClick={() => setOpen((prev) => !prev)}
        aria-expanded={open}
      >
        <span className="tl-pill-icon" aria-hidden="true">
          <LeadIcon className="ic" />
        </span>
        <span className="tl-pill-main">
          <span className="tl-pill-label">{summary.leadLabel}</span>
          {visibleTokens.map((tok, idx) => (
            <span key={`${idx}-${tok}`} className="tl-pill-part">
              <span className="tl-pill-sep" aria-hidden="true">
                ·
              </span>
              <span className="tl-pill-token">{tok}</span>
            </span>
          ))}
          {hiddenTokenCount > 0 ? (
            <span className="tl-pill-part">
              <span className="tl-pill-sep" aria-hidden="true">
                ·
              </span>
              <span className="run-cfg-badge">+{hiddenTokenCount} more</span>
            </span>
          ) : null}
        </span>
        {events.length > 1 ? (
          <span className="run-cfg-badge count">{events.length}</span>
        ) : null}
        {summary.time ? <span className="run-cfg-time">{summary.time}</span> : null}
        <ChevronDown className="tl-pill-chev" aria-hidden="true" />
      </button>

      <CollapsePanel open={open}>
        <div className="tl-pill-drawer">
          {events.map((entry) => (
            <RunConfigEventDetail key={entry.id} entry={entry} />
          ))}
        </div>
      </CollapsePanel>
    </div>
  );
});

const EMPTY_WORKSPACE_PEERS: WorkspacePeerSession[] = [];

function normalizeWorkspaceMatchPath(raw: string | undefined): string {
  if (!raw) return '';
  return raw.trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function workspaceBasename(raw: string | undefined): string {
  if (!raw) return '';
  const cleaned = raw.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = cleaned.lastIndexOf('/');
  return idx >= 0 ? cleaned.slice(idx + 1) : cleaned;
}

export function useWorkspacePeersForActiveChat(): WorkspacePeerSession[] {
  const activeId = useStore((state) => state.activeId);
  const activeWorkspaceId = useStore((state) => {
    const conv = state.conversations.find((entry) => entry.id === state.activeId);
    return conv?.workspaceId ?? state.activeAgentWorkspaceId ?? undefined;
  });
  const agentWorkspaces = useStore((state) => state.agentWorkspaces);
  const allPeers = useStore((state) => state.workspacePeerSessions);

  return useMemo(() => {
    if (!activeWorkspaceId || allPeers.length === 0) return EMPTY_WORKSPACE_PEERS;
    const wsEntry = agentWorkspaces.find((entry) => entry.id === activeWorkspaceId);
    const normActivePath = normalizeWorkspaceMatchPath(wsEntry?.path);
    const matched = allPeers.filter((peer) => {
      if (peer.conversationId === activeId || peer.sessionId === activeId) return false;
      if (peer.workspaceId && peer.workspaceId === activeWorkspaceId) return true;
      if (normActivePath && peer.workspacePath) {
        return normalizeWorkspaceMatchPath(peer.workspacePath) === normActivePath;
      }
      return false;
    });
    return matched.length > 0 ? matched : EMPTY_WORKSPACE_PEERS;
  }, [activeId, activeWorkspaceId, agentWorkspaces, allPeers]);
}

function peerShortStatus(peer: WorkspacePeerSession): string {
  if (!peer.running || peer.phase === 'idle') return 'finished a turn';
  if (peer.phase === 'tool') {
    const toolLabel = peer.activeTool ? formatToolDisplayName(peer.activeTool) : 'tool';
    return peer.activeTarget ? `${toolLabel} · ${peer.activeTarget}` : `running ${toolLabel}`;
  }
  if (peer.phase === 'thinking') return 'reasoning…';
  if (peer.phase === 'waiting_user') return 'waiting for input';
  if (peer.phase === 'compacting') return 'compacting context…';
  return 'writing response…';
}

export const WorkspacePeerNotifPanel = memo(function WorkspacePeerNotifPanel({
  standalone = false,
}: {
  standalone?: boolean;
}) {
  const peers = useWorkspacePeersForActiveChat();
  const runningCount = peers.filter((peer) => peer.running).length;
  const [open, setOpen] = useState(false);

  if (peers.length === 0) return null;

  const first = peers[0];
  const wsBadge =
    first.workspaceLabel || workspaceBasename(first.workspacePath) || 'Same workspace';

  const singlePeer = peers.length === 1 ? first : null;
  const headline = singlePeer
    ? singlePeer.title || 'Agent Session'
    : runningCount > 0
      ? `${runningCount} other ${runningCount === 1 ? 'agent' : 'agents'} active`
      : `${peers.length} sessions recently finished`;
  const subline = singlePeer
    ? peerShortStatus(singlePeer)
    : runningCount > 0 && runningCount < peers.length
      ? `${peers.length - runningCount} finished`
      : undefined;

  const pillNode = (
    <div
      className={cx('tl-pill', runningCount > 0 ? 'tone-peer' : 'tone-info', open && 'is-open')}
      role="region"
      aria-label="Activity from other sessions in this workspace"
    >
      <button
        type="button"
        className="tl-pill-trigger"
        onClick={() => setOpen((prev) => !prev)}
        aria-expanded={open}
      >
        <span className="tl-pill-icon" aria-hidden="true">
          <Bell className="ic" />
          <span className={cx('run-peer-live-dot', runningCount === 0 && 'idle')} />
        </span>
        <span className="tl-pill-main">
          <span className="tl-pill-label">Workspace Peer</span>
          <span className="tl-pill-part">
            <span className="tl-pill-sep" aria-hidden="true">
              ·
            </span>
            <span className="tl-pill-token">{headline}</span>
          </span>
          {subline ? (
            <span className="tl-pill-part">
              <span className="tl-pill-sep" aria-hidden="true">
                ·
              </span>
              <span className="tl-pill-token muted">{subline}</span>
            </span>
          ) : null}
        </span>
        <span className="run-cfg-badge ws">{wsBadge}</span>
        {peers.length > 1 ? <span className="run-cfg-badge count">{peers.length}</span> : null}
        <ChevronDown className="tl-pill-chev" aria-hidden="true" />
      </button>

      <CollapsePanel open={open}>
        <div className="tl-pill-drawer">
          {peers.map((peer) => {
            const toolLabel = peer.activeTool ? formatToolDisplayName(peer.activeTool) : '';
            return (
              <div
                key={peer.sessionId}
                className={cx('run-peer-item', !peer.running && 'is-idle')}
              >
                <div className="run-peer-item-head">
                  <span className={cx('ws-peer-dot', !peer.running && 'done')} aria-hidden="true" />
                  <span className="ws-peer-name" title={peer.title}>
                    {peer.title || 'Agent Session'}
                  </span>
                  {peer.model ? (
                    <span className="ws-peer-model" title={peer.model}>
                      {peer.model}
                    </span>
                  ) : null}
                  {peer.stepCount > 0 ? (
                    <span className="run-cfg-badge">
                      {peer.stepCount} {peer.stepCount === 1 ? 'step' : 'steps'}
                    </span>
                  ) : null}
                  {peer.diffAdded > 0 || peer.diffRemoved > 0 ? (
                    <span className="run-cfg-badge">
                      {peer.diffAdded > 0 ? (
                        <em style={{ color: 'rgb(var(--c-ok))', fontStyle: 'normal' }}>
                          +{peer.diffAdded}
                        </em>
                      ) : null}
                      {peer.diffAdded > 0 && peer.diffRemoved > 0 ? ' ' : null}
                      {peer.diffRemoved > 0 ? (
                        <em style={{ color: 'rgb(var(--c-danger))', fontStyle: 'normal' }}>
                          −{peer.diffRemoved}
                        </em>
                      ) : null}
                    </span>
                  ) : null}
                  <button
                    type="button"
                    className="ws-peer-jump"
                    onClick={() => {
                      useStore.getState().selectConversation(peer.conversationId);
                    }}
                  >
                    Open Session →
                  </button>
                </div>
                <div className="ws-peer-phase">
                  {!peer.running || peer.phase === 'idle' ? (
                    <span>Just finished a turn</span>
                  ) : peer.phase === 'tool' ? (
                    <>
                      <span>Running</span>
                      <code>
                        {toolLabel || 'tool'}
                        {peer.activeTarget ? ` · ${peer.activeTarget}` : ''}
                      </code>
                    </>
                  ) : peer.phase === 'thinking' ? (
                    <span>Reasoning…</span>
                  ) : peer.phase === 'waiting_user' ? (
                    <span>Waiting for user approval / input</span>
                  ) : peer.phase === 'compacting' ? (
                    <span>Compacting conversation context…</span>
                  ) : (
                    <span>Writing response…</span>
                  )}
                </div>
                {peer.activeTodo ? (
                  <div className="ws-peer-todo" title={peer.activeTodo}>
                    Active task: {peer.activeTodo}
                  </div>
                ) : null}
                {peer.recentActions.length > 0 ? (
                  <div className="ws-peer-actions">
                    {peer.recentActions.slice(-3).map((act, idx) => (
                      <span
                        key={`${peer.sessionId}-act-${idx}`}
                        className="ws-peer-act"
                        title={act}
                      >
                        {act}
                      </span>
                    ))}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      </CollapsePanel>
    </div>
  );

  if (standalone) {
    return (
      <div className="run run-peer-only">
        <div className="run-peer-standalone-pad">{pillNode}</div>
      </div>
    );
  }
  return pillNode;
});
