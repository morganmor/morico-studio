import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, Loader2 } from './icons';

import { fetchAgentTasks, stopAgentTask, type AgentTaskDto } from '../lib/api';
import { useStore } from '../store/useStore';
import { Popover } from './Popover';


export function ProcessPanel({
  open,
  onClose,
  anchorRef,
  sessionId,
}: {
  open: boolean;
  onClose: () => void;
  anchorRef: React.RefObject<HTMLButtonElement | null>;
  sessionId?: string;
}) {
  const [tasks, setTasks] = useState<AgentTaskDto[]>([]);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [stopping, setStopping] = useState<string | null>(null);
  const showNotice = useStore((state) => state.showNotice);
  const wasOpenRef = useRef(false);

  const refresh = useCallback(async () => {
    try {
      const next = await fetchAgentTasks(sessionId);
      next.sort(
        (a, b) =>
          b.startedAt - a.startedAt || b.id.localeCompare(a.id, undefined, { numeric: true }),
      );
      setTasks(next);
    } catch {
    }
  }, [sessionId]);

  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      return;
    }
    if (!wasOpenRef.current) {
      wasOpenRef.current = true;
      setExpanded(null);
    }
    void refresh();
    const timer = window.setInterval(() => void refresh(), 2000);
    return () => window.clearInterval(timer);
  }, [open, refresh]);

  const stop = async (task: AgentTaskDto) => {
    if (stopping) return;
    setStopping(task.id);
    try {
      await stopAgentTask(task.id, sessionId);
      await refresh();
    } catch (error) {
      showNotice('tasks.stopFailed', undefined, {
        detail: error instanceof Error ? error.message : undefined,
      });
    } finally {
      setStopping(null);
    }
  };

  const currentTasks = useMemo(
    () => tasks.filter((task) => task.inCurrentSession),
    [tasks],
  );
  const otherTasks = useMemo(
    () => tasks.filter((task) => !task.inCurrentSession),
    [tasks],
  );
  const runningCount = tasks.filter((task) => task.running).length;
  const otherRunningCount = otherTasks.filter((task) => task.running).length;

  const renderTask = (task: AgentTaskDto) => {
    const statusColor = task.running
      ? 'rgb(var(--c-accent))'
      : task.endedBy && !task.endedBy.includes('exit')
        ? 'rgb(var(--c-warn))'
        : (task.exitCode ?? 1) === 0
          ? 'rgb(var(--c-ink) / 0.4)'
          : 'rgb(var(--c-warn))';
    return (
      <div
        key={task.id}
        className="card"
        style={{ display: 'flex', flexDirection: 'column', gap: 5, borderRadius: 'var(--r-md)', padding: '8px 10px' }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
          <span
            aria-hidden="true"
            style={{ width: 8, height: 8, borderRadius: 999, flexShrink: 0, background: statusColor }}
          />
          <code style={{ flex: 1, minWidth: 0, fontFamily: 'var(--f-mono)', fontSize: 12, overflowWrap: 'anywhere', color: 'rgb(var(--c-ink))' }}>
            {task.command}
          </code>
          {task.running ? (
            <button
              type="button"
              className="btn danger xs"
              onClick={() => void stop(task)}
              disabled={stopping === task.id}
            >
              {stopping === task.id ? <Loader2 className="ic spin" aria-hidden="true" /> : 'Stop'}
            </button>
          ) : (
            <span style={{ fontSize: 11, color: 'var(--faint)', flexShrink: 0 }}>
              {task.endedBy ?? `exit ${task.exitCode ?? '?'}`}
            </span>
          )}
        </div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, fontSize: 11, color: 'var(--faint)' }}>
          <span>{task.running ? 'running' : 'exited'} · {task.kind === 'run' ? 'run' : 'task'} · pid {task.pid ?? 'n/a'} · {fmtElapsed(task.elapsedSec)}</span>
          <span style={{ fontFamily: 'var(--f-mono)' }}>{task.cwd}</span>
          {!task.inCurrentSession ? (
            <span style={{ fontFamily: 'var(--f-mono)' }}>session {task.sessionId.slice(0, 8)}</span>
          ) : null}
          {task.outputBytes > 0 ? <span>{task.outputBytes} B out</span> : null}
          {task.logFile ? <span style={{ fontFamily: 'var(--f-mono)' }}>log: {task.logFile}</span> : null}
        </div>
        {task.tail ? (
          <>
            <button
              type="button"
              className="btn xs ghost"
              style={{ alignSelf: 'flex-start', height: 22, padding: '0 6px', fontSize: 11 }}
              onClick={() => setExpanded((current) => (current === task.id ? null : task.id))}
              aria-expanded={expanded === task.id}
            >
              {expanded === task.id ? <ChevronDown className="ic" aria-hidden="true" /> : <ChevronRight className="ic" aria-hidden="true" />}
              Output
            </button>
            {expanded === task.id ? (
              <pre
                style={{
                  margin: 0,
                  maxHeight: 180,
                  overflow: 'auto',
                  whiteSpace: 'pre-wrap',
                  fontFamily: 'var(--f-mono)',
                  fontSize: 11,
                  lineHeight: 1.5,
                  color: 'rgb(var(--c-ink) / 0.85)',
                  background: 'rgb(var(--c-canvas))',
                  borderRadius: 'var(--r-sm)',
                  padding: '6px 8px',
                }}
              >
                {task.tail}
              </pre>
            ) : null}
          </>
        ) : null}
      </div>
    );
  };

  return (
    <Popover
      open={open}
      onClose={onClose}
      anchorRef={anchorRef}
      label="Processes"
      role="dialog"
      placement="bottom-end"
      width={430}
      className="wide"
    >
      <div className="pop-h">
        <span>Processes</span>
        <span style={{ fontSize: 10.5, fontWeight: 500, color: 'var(--faint)' }}>
          {runningCount} running
          {otherRunningCount > 0
            ? ` · ${otherRunningCount} in other session${otherRunningCount === 1 ? '' : 's'}`
            : sessionId
              ? ' · this session'
              : ' · all sessions'}
        </span>
      </div>
      {tasks.length === 0 ? (
        <p className="pop-empty">
          No processes — background tasks and run commands the agent starts (dev servers, long builds) appear here.
        </p>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10, padding: '2px 0 6px' }}>
          <section style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {currentTasks.length > 0 ? (
              currentTasks.map(renderTask)
            ) : (
              <p className="pop-empty">No processes in this session.</p>
            )}
          </section>
          {otherTasks.length > 0 ? (
            <section style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  fontSize: 10.5,
                  fontWeight: 600,
                  letterSpacing: '.06em',
                  textTransform: 'uppercase',
                  color: 'var(--faint)',
                }}
              >
                <span>Other sessions</span>
                <span style={{ fontWeight: 500, letterSpacing: 0, textTransform: 'none' }}>
                  {otherRunningCount} running
                </span>
              </div>
              {otherTasks.map(renderTask)}
            </section>
          ) : null}
        </div>
      )}
    </Popover>
  );
}

function fmtElapsed(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${Math.round(seconds % 60)}s`;
}
