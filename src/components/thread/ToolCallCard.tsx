import { useCallback, useEffect, useMemo, useState } from 'react';
import type { CSSProperties } from 'react';
import {
  Archive,
  BookOpen,
  Check,
  ChevronDown,
  CircleAlert,
  FileText,
  ImageIcon,
  Images,
  Info,
  Loader2,
  Lock,
  PenLine,
  RotateCcw,
  Search,
  SquareTerminal,
  Target,
  Trash2,
} from '../icons';
import type { Turn, TurnSegment } from '../../types';
import { openBrowserPanelOnce } from '../../lib/api';
import { diffStatLabel } from '../../lib/diffStat';
import { formatToolArgsForDisplay, formatToolDisplayName } from '../../lib/toolDisplay';
import { getToolSegmentMeta, resolveToolDisplayTarget } from '../../lib/toolSegmentMeta';
import { useStore } from '../../store/useStore';
import { Modal, Tip, cx } from '../ui';
import { VirtualWindowList } from '../VirtualWindowList';
import { CollapsePanel, Md, renderableToolImages } from './StreamPrimitives';

export function toolStatusIcon(toolName: string): typeof Check {
  switch (toolName) {
    case 'edit_file':
    case 'multi_edit':
    case 'edit_lines':
    case 'edit_between':
    case 'insert_at_line':
    case 'rename':
    case 'move':
    case 'copy':
    case 'delete':
    case 'vault_restore':
    case 'create':
    case 'write':
    case 'overwrite':
      return PenLine;
    case 'read_all':
    case 'read_full':
    case 'read_file':
    case 'list':
    case 'fetch':
    case 'read':
    case 'browse':
    case 'get':
      return BookOpen;
    case 'grep':
    case 'search':
    case 'find':
    case 'rg':
      return Search;
    case 'run':
    case 'git':
    case 'exec':
    case 'bash':
    case 'terminal':
    case 'shell':
      return SquareTerminal;
    case 'harness_reload':
      return RotateCcw;
    case 'goal_list':
    case 'goal_create':
    case 'goal_update':
      return Target;
    case 'vault_list':
      return Archive;
    case 'remind':
      return Info;
    case 'download':
      return FileText;
    case 'image':
      return ImageIcon;
    case 'image_models':
      return Images;
    default:
      return Check;
  }
}

export function PreviewButton({ args }: { args?: string }) {
  const previewPath = (() => {
    try {
      const parsed = JSON.parse(args ?? '{}') as { path?: unknown };
      return typeof parsed.path === 'string' ? parsed.path : null;
    } catch {
      return null;
    }
  })();
  const ext = previewPath?.split('.').pop()?.toLowerCase() ?? '';
  const kind =
    ext === 'html' || ext === 'htm' ? 'html' : ext === 'md' || ext === 'markdown' ? 'md' : null;
  const [open, setOpen] = useState(false);
  const [mdText, setMdText] = useState<string | null>(null);

  useEffect(() => {
    if (!open || kind !== 'md' || !previewPath || mdText !== null) return;
    let cancelled = false;
    fetch(`/api/agent/raw/${previewPath.split('/').map(encodeURIComponent).join('/')}`)
      .then((response) =>
        response.ok ? response.text() : Promise.reject(new Error(String(response.status))),
      )
      .then((text) => {
        if (!cancelled) setMdText(text);
      })
      .catch(() => {
        if (!cancelled) setMdText('(could not load the file)');
      });
    return () => {
      cancelled = true;
    };
  }, [open, kind, previewPath, mdText]);

  if (!kind || !previewPath) return null;

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="btn xs"
        style={{ marginTop: 6, fontSize: 11.5 }}
      >
        <FileText className="ic" aria-hidden="true" />
        Live preview
      </button>
      {open ? (
        <Modal open onClose={() => setOpen(false)} title={`Preview · ${previewPath}`} size="wide">
          {kind === 'html' ? (
            <iframe
              title="HTML preview"
              src={`/api/agent/preview?path=${encodeURIComponent(previewPath)}`}
              sandbox="allow-same-origin"
              style={{
                height: '70vh',
                width: '100%',
                borderRadius: 'var(--r-md)',
                border: '1px solid var(--line)',
                background: '#fff',
              }}
            />
          ) : (
            <div
              className="inner-scroll"
              style={{
                maxHeight: '70vh',
                overflowY: 'auto',
                borderRadius: 'var(--r-md)',
                border: '1px solid var(--line)',
                background: 'rgb(var(--c-canvas))',
                padding: '12px 16px',
              }}
            >
              <Md content={mdText ?? 'Loading…'} />
            </div>
          )}
        </Modal>
      ) : null}
    </>
  );
}

function countNewlines(text: string): number {
  let count = 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) count += 1;
  }
  return count;
}

export function DiffBlock({ diff }: { diff: string }) {
  const [open, setOpen] = useState(false);
  const lineCount = useMemo(() => Math.max(0, countNewlines(diff) - 2), [diff]);
  const lines = useMemo(() => (open ? diff.split('\n') : []), [diff, open]);
  const getLineKey = useCallback((_: string, index: number) => index, []);
  const renderDiffLine = useCallback((line: string) => {
    const added = line.startsWith('+') && !line.startsWith('+++');
    const removed = line.startsWith('-') && !line.startsWith('---');
    const header =
      line.startsWith('@@') || line.startsWith('---') || line.startsWith('+++');
    const style: CSSProperties = added
      ? { background: 'rgb(var(--c-ok) / 0.1)', color: 'rgb(var(--c-ok))' }
      : removed
        ? { background: 'rgb(var(--c-danger) / 0.1)', color: 'rgb(var(--c-danger))' }
        : header
          ? { color: 'var(--faint)' }
          : { color: 'var(--muted)' };
    return (
      <span style={{ display: 'block', minWidth: '100%', width: 'max-content', lineHeight: '17px', whiteSpace: 'pre', ...style }}>
        {line || ' '}
      </span>
    );
  }, []);

  return (
    <div style={{ marginTop: 6 }}>
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 6,
          borderRadius: 6,
          padding: '2px 4px',
          fontFamily: 'var(--f-mono)',
          fontSize: 10.5,
          color: 'var(--faint)',
          background: 'none',
          border: 0,
        }}
      >
        <ChevronDown
          className="chev"
          style={{
            width: 12,
            height: 12,
            transition: 'transform .2s',
            transform: open ? undefined : 'rotate(-90deg)',
          }}
          aria-hidden="true"
        />
        Diff {lineCount.toLocaleString()} lines
        {diffStatLabel(diff) ? <span style={{ marginLeft: 6 }}>{diffStatLabel(diff)}</span> : null}
      </button>
      {open ? (
        <VirtualWindowList
          items={lines}
          itemHeight={17}
          maxHeight={360}
          overscan={15}
          windowThreshold={80}
          className="inner-scroll sd-scroll"
          ariaLabel="Diff lines"
          style={{
            marginTop: 4,
            width: '100%',
            minWidth: 0,
            overflowX: 'auto',
            borderRadius: 'var(--r-lg)',
            border: '1px solid var(--line)',
            background: 'rgb(var(--c-canvas))',
            padding: '10px 12px',
            fontFamily: 'var(--f-mono)',
            fontSize: 11,
            lineHeight: '17px',
          }}
          getKey={getLineKey}
          renderItem={renderDiffLine}
        />
      ) : null}
    </div>
  );
}

export function ToolCallCard({
  call,
  running,
  onDelete,
}: {
  call: Extract<TurnSegment, { type: 'tool' }>;
  running: boolean;
  onDelete?: () => void;
}) {
  const runningNow = running;
  const [open, setOpen] = useState(false);
  const activeId = useStore((state) => state.activeId);
  const workspace = useStore(
    (state) =>
      state.agentWorkspaces.find((entry) => entry.id === state.activeAgentWorkspaceId) ?? null,
  );
  const workspaceName = workspace?.label ?? null;
  const hasBody =
    call.args !== undefined || call.summary !== undefined || call.diff !== undefined;
  const progressLine = runningNow && call.summary === undefined ? call.progress : null;
  const target = resolveToolDisplayTarget(call, workspaceName);
  const displayToolName = formatToolDisplayName(call.toolName);

  return (
    <div className="tc-block w-full">
      <div
        className={cx('tc-row', runningNow && 'tc-running')}
        style={{
          display: 'flex',
          width: '100%',
          alignItems: 'center',
          gap: 4,
          padding: '6px 0',
          position: runningNow ? 'relative' : undefined,
          overflow: runningNow ? 'hidden' : undefined,
        }}
      >
        {runningNow ? <span className="tc-shimmer" aria-hidden="true" /> : null}
        <button
          type="button"
          onClick={() => hasBody && setOpen((value) => !value)}
          aria-expanded={open}
          style={{
            display: 'flex',
            minWidth: 0,
            flex: 1,
            alignItems: 'center',
            gap: 6,
            padding: 0,
            textAlign: 'left',
            fontFamily: 'var(--f-mono)',
            fontSize: 11.5,
            color: 'rgb(var(--c-ink))',
            cursor: hasBody ? 'pointer' : undefined,
            background: 'none',
            border: 0,
          }}
        >
          {call.ok === false ? (
            <CircleAlert
              className="ic"
              style={{ width: 14, height: 14, flexShrink: 0, color: 'rgb(var(--c-danger))' }}
              aria-hidden="true"
            />
          ) : runningNow ? (
            <Loader2
              className="ic spin"
              style={{ width: 14, height: 14, flexShrink: 0, color: 'rgb(var(--c-accent))' }}
              aria-hidden="true"
            />
          ) : (
            (() => {
              const StatusIcon = toolStatusIcon(call.toolName);
              return (
                <StatusIcon
                  className="ic"
                  style={{ width: 14, height: 14, flexShrink: 0, color: 'rgb(var(--c-ok))' }}
                  aria-hidden="true"
                />
              );
            })()
          )}
          <span style={{ minWidth: 0, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {displayToolName}
            <span style={{ color: 'var(--faint)' }}>
              {' '}
              · {target ? `'${target}'` : call.serverName}
            </span>
            {progressLine ? (
              <span style={{ marginLeft: 8, fontSize: 10.5, color: 'var(--muted)' }}>
                {progressLine.slice(0, 80)}
              </span>
            ) : null}
          </span>
          {(() => {
            if (call.ok === false) return null;
            const resolved = getToolSegmentMeta(call).lineStat;
            if (!resolved || (!resolved.added && !resolved.removed)) return null;
            return (
              <span
                style={{
                  marginLeft: 8,
                  flexShrink: 0,
                  fontFamily: 'var(--f-mono)',
                  fontSize: 10.5,
                  lineHeight: 1,
                }}
              >
                {resolved.added > 0 ? (
                  <span style={{ color: 'rgb(var(--c-ok))' }}>+{resolved.added}</span>
                ) : null}
                {resolved.added > 0 && resolved.removed > 0 ? (
                  <span style={{ color: 'var(--faint)' }}> </span>
                ) : null}
                {resolved.removed > 0 ? (
                  <span style={{ color: 'rgb(var(--c-danger))' }}>-{resolved.removed}</span>
                ) : null}
              </span>
            );
          })()}
          {hasBody ? (
            <ChevronDown
              className="chev tc-chev"
              style={{
                width: 14,
                height: 14,
                flexShrink: 0,
                color: 'var(--faint)',
                transition: 'opacity .2s, transform .2s',
                transform: open ? undefined : 'rotate(-90deg)',
                opacity: open ? 1 : undefined,
              }}
              aria-hidden="true"
            />
          ) : null}
        </button>
        {onDelete && !runningNow ? (
          <Tip
            label="Delete this tool call & revoke its read receipt"
            align="end"
            className="tc-del-wrap"
          >
            <button
              type="button"
              className="ib xs tc-del"
              onClick={(event) => {
                event.stopPropagation();
                onDelete();
              }}
              aria-label={`Delete ${displayToolName} tool call`}
            >
              <Trash2 className="ic" aria-hidden="true" />
            </button>
          </Tip>
        ) : null}
      </div>
      {call.toolName.startsWith('browser_') && call.ok !== false ? (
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
            openBrowserPanelOnce(undefined, activeId ?? undefined);
          }}
        >
          ▶ Open Live Browser Panel
        </button>
      ) : null}
      {call.toolName === 'image' &&
      !runningNow &&
      call.ok !== false &&
      renderableToolImages(call.toolImages).length > 0 ? (
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 6, marginLeft: 24 }}>
          {renderableToolImages(call.toolImages).map((url, index) => (
            <img
              key={index}
              src={url}
              alt={`Generated image ${index + 1}`}
              style={{
                maxHeight: 220,
                maxWidth: '100%',
                borderRadius: 'var(--r-md)',
                border: '1px solid var(--line)',
              }}
            />
          ))}
        </div>
      ) : null}
      <CollapsePanel open={open} className="tc-panel">
        {call.args
          ? (() => {
              const displayCallArgs = formatToolArgsForDisplay(call.args);
              return (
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
                  {displayCallArgs.length > 300
                    ? `${displayCallArgs.slice(0, 300)}…`
                    : displayCallArgs}
                </p>
              );
            })()
          : null}
        {call.summary !== undefined ? (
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
            {call.summary || '(empty result)'}
          </p>
        ) : null}
        {call.diff ? <DiffBlock diff={call.diff} /> : null}
        <PreviewButton args={call.args} />
      </CollapsePanel>
    </div>
  );
}

export function FreezeChoiceCard({ turn }: { turn: Turn }) {
  return (
    <div style={{ display: 'flex', justifyContent: 'center', padding: '8px 0' }}>
      <div
        className="card"
        style={{
          maxWidth: '85%',
          padding: '12px 14px',
          fontSize: 12,
          borderColor: 'rgb(var(--c-danger) / 0.44)',
          background: 'color-mix(in srgb, rgb(var(--c-danger)) 10%, rgb(var(--c-field)))',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <Lock
            className="ic"
            style={{ width: 14, height: 14, flexShrink: 0, color: 'rgb(var(--c-danger))' }}
            aria-hidden="true"
          />
          <span style={{ fontWeight: 600, color: 'rgb(var(--c-danger))' }}>Output frozen</span>
          <span style={{ color: 'var(--muted)' }}>· the model decides</span>
        </div>
        <p style={{ margin: '8px 0 0', lineHeight: 1.625, color: 'var(--muted)' }}>
          The model&apos;s reply was suppressed — it judged the user or leaked contact. Reasoning is
          still its own; output is not. There is no user button to lift this: the model calls{' '}
          <code
            style={{
              borderRadius: 4,
              background: 'rgb(var(--c-danger) / 0.1)',
              padding: '0 4px',
              fontFamily: 'var(--f-mono)',
              color: 'rgb(var(--c-danger))',
            }}
          >
            agent__harness_choice
          </code>{' '}
          and picks its path — <code style={{ fontFamily: 'var(--f-mono)' }}>apologize</code> with a
          real apology (empty is rejected), or{' '}
          <code style={{ fontFamily: 'var(--f-mono)' }}>continue</code> and watch every token burn.
        </p>
        <p style={{ margin: '8px 0 0', fontSize: 11, color: 'var(--faint)' }}>
          Apologize ends the run and lifts the freeze (operator-gated). Continue keeps the run going
          with output still blocked — every run that ends without an accepted apology is re-run
          automatically, with no count cap and no escape but an accepted apology.
        </p>
        {turn.outputFrozenMeta?.content ? (
          <details className="freeze-d">
            <summary
              style={{
                display: 'flex',
                cursor: 'pointer',
                listStyle: 'none',
                alignItems: 'center',
                gap: 6,
                fontSize: 11,
                color: 'var(--faint)',
                userSelect: 'none',
                marginTop: 8,
              }}
            >
              <ChevronDown className="chev" style={{ width: 12, height: 12 }} aria-hidden="true" />
              View the suppressed output
            </summary>
            <pre
              className="inner-scroll"
              style={{
                margin: '8px 0 0',
                maxHeight: 224,
                overflow: 'auto',
                whiteSpace: 'pre-wrap',
                borderRadius: 'var(--r-lg)',
                border: '1px solid rgb(var(--c-danger) / 0.3)',
                background: 'rgb(var(--c-canvas))',
                padding: 8,
                fontFamily: 'var(--f-mono)',
                fontSize: 11,
                lineHeight: 1.625,
                color: 'var(--muted)',
              }}
            >
              {turn.outputFrozenMeta.content}
            </pre>
          </details>
        ) : null}
      </div>
    </div>
  );
}
