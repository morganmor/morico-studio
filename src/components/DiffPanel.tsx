import { useCallback, useEffect, useMemo, useState } from 'react';

import { RightDockCloseButton, RightDockSlot, cx } from './ui';
import { SplitDiff } from './SplitDiff';
import { VirtualWindowList } from './VirtualWindowList';
import { useStore } from '../store/useStore';
import { summarizeUnifiedDiffFiles } from '../lib/diffParse';
import { diffStat } from '../lib/diffStat';
import type { Turn } from '../types';

export type FileStatus = 'created' | 'edited' | 'deleted';

export interface FileChangeRow {
  key: string;
  turnId: string;
  turnNumber: number;
  path: string;
  status: FileStatus;
  added: number;
  removed: number;
  diff?: string;
}

function turnNumberAt(turns: Turn[], index: number): number {
  let counter = 0;
  for (let i = 0; i <= index; i += 1) {
    const turn = turns[i];
    if (turn.kind !== undefined) continue;
    if (turn.role === 'user') counter += 1;
  }
  return counter;
}

export function collectFileChanges(turns: Turn[]): FileChangeRow[] {
  const rows: FileChangeRow[] = [];
  turns.forEach((turn, index) => {
    if (turn.kind !== undefined || turn.role !== 'assistant') return;
    const turnNumber = turnNumberAt(turns, index);
    (turn.segments ?? []).forEach((segment, segmentIndex) => {
      if (segment.type !== 'tool') return;
      const summary = segment.summary ?? '';
      // Pre-pass / preview results never touched the disk.
      if (summary.startsWith('dryRun')) return;

      if (segment.diff && segment.diff.includes('--- a/')) {
        const status: FileStatus = /^Created /.test(summary)
          ? 'created'
          : /^Deleted /.test(summary)
            ? 'deleted'
            : 'edited';
        for (const file of summarizeUnifiedDiffFiles(segment.diff)) {
          rows.push({
            key: `${turn.id}:${segmentIndex}:${file.path}`,
            turnId: turn.id,
            turnNumber,
            path: file.path,
            status,
            added: file.added,
            removed: file.removed,
            diff: segment.diff,
          });
        }
        return;
      }
      if (summary.startsWith('Deleted ')) {
        const rest = summary.slice('Deleted '.length).split(/ Previous version| NOT vaulted/)[0];
        const path = rest.replace(/ \(directory, recursive\)\.$/, '').replace(/\.$/, '').trim();
        if (path) {
          rows.push({
            key: `${turn.id}:${segmentIndex}:${path}`,
            turnId: turn.id,
            turnNumber,
            path,
            status: 'deleted',
            added: 0,
            removed: segment.diffstat?.removed ?? 0,
          });
        }
        return;
      }
      const stat = segment.diffstat ?? (segment.diff ? diffStat(segment.diff) : null);
      if (!stat) return;
      const match = /--- a\/(.+)$/m.exec(segment.diff ?? '');
      const path = match?.[1]?.trim() ?? summary.slice(0, 60);
      rows.push({
        key: `${turn.id}:${segmentIndex}:${path}`,
        turnId: turn.id,
        turnNumber,
        path,
        status: 'edited',
        added: stat.added,
        removed: stat.removed,
      });
    });
  });
  return rows;
}

const STATUS_DOT: Record<FileStatus, string> = {
  created: 'rgb(var(--c-ok))',
  edited: 'rgb(var(--c-accent))',
  deleted: 'rgb(var(--c-danger))',
};
const STATUS_LABEL: Record<FileStatus, string> = {
  created: 'created',
  edited: 'edited',
  deleted: 'deleted',
};

export function DiffPanel({ width: _width }: { width?: number }) {
  const conversation = useStore((state) => state.activeConversation());
  const rightPanelMode = useStore((state) => state.rightPanelMode);
  const setRightPanelMode = useStore((state) => state.setRightPanelMode);
  const diffPanelTurnId = useStore((state) => state.diffPanelTurnId);
  const setDiffPanelTurnId = useStore((state) => state.setDiffPanelTurnId);

  const turns = useMemo(() => conversation?.turns ?? [], [conversation?.turns]);
  const changes = useMemo(() => collectFileChanges(turns), [turns]);
  const turnOptions = useMemo(() => {
    const byTurn = new Map<string, { turnId: string; turnNumber: number; added: number; removed: number; count: number }>();
    for (const row of changes) {
      const existing = byTurn.get(row.turnId);
      if (existing) {
        existing.added += row.added;
        existing.removed += row.removed;
        existing.count += 1;
      } else {
        byTurn.set(row.turnId, {
          turnId: row.turnId,
          turnNumber: row.turnNumber,
          added: row.added,
          removed: row.removed,
          count: 1,
        });
      }
    }
    return [...byTurn.values()];
  }, [changes]);

  const [scope, setScope] = useState<string>(diffPanelTurnId ?? 'all');
  const [selectedKey, setSelectedKey] = useState<string | null>(null);

  useEffect(() => {
    if (diffPanelTurnId) setScope(diffPanelTurnId);
  }, [diffPanelTurnId]);

  const scopedRows = useMemo(
    () => (scope === 'all' ? changes : changes.filter((row) => row.turnId === scope)),
    [changes, scope],
  );
  const selected = useMemo(
    () => scopedRows.find((row) => row.key === selectedKey) ?? scopedRows[0] ?? null,
    [scopedRows, selectedKey],
  );

  const getRowKey = useCallback((row: FileChangeRow) => row.key, []);

  const renderFileRow = useCallback(
    (row: FileChangeRow) => {
      const isSelected = selected?.key === row.key;
      return (
        <button
          type="button"
          onClick={() => setSelectedKey(row.key)}
          className={cx(isSelected && 'on')}
          style={{
            display: 'flex',
            width: '100%',
            height: 26,
            alignItems: 'center',
            gap: 8,
            borderRadius: 'var(--r-sm)',
            padding: '0 6px',
            textAlign: 'left',
            fontSize: 11.5,
            color: isSelected ? 'rgb(var(--c-ink))' : 'var(--muted)',
            background: isSelected ? 'rgb(var(--c-elev))' : undefined,
          }}
        >
          <span
            style={{ width: 6, height: 6, flexShrink: 0, borderRadius: '50%', background: STATUS_DOT[row.status] }}
            aria-hidden="true"
          />
          <span
            title={row.path}
            style={{ minWidth: 0, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontFamily: 'var(--f-mono)', fontSize: 11 }}
          >
            {row.path}
          </span>
          <span style={{ flexShrink: 0, fontSize: 10, color: 'var(--faint)' }}>{STATUS_LABEL[row.status]}</span>
          <span style={{ flexShrink: 0, fontSize: 10, fontWeight: 500, fontVariantNumeric: 'tabular-nums' }}>
            <span style={{ color: 'rgb(var(--c-ok))' }}>+{row.added}</span>{' '}
            <span style={{ color: 'rgb(var(--c-danger))' }}>−{row.removed}</span>
          </span>
        </button>
      );
    },
    [selected?.key],
  );

  return (
    <div className="dock-card" style={{ display: 'flex', height: '100%', minWidth: 0, flexDirection: 'column' }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', columnGap: 8, rowGap: 6, borderBottom: '1px solid var(--line)', padding: '10px 12px' }}>
        <RightDockSlot mode={rightPanelMode} onChange={setRightPanelMode} />
        <RightDockCloseButton />
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '12px 12px 0' }}>
        <select
          value={scope}
          onChange={(event) => {
            setScope(event.target.value);
            setDiffPanelTurnId(event.target.value === 'all' ? null : event.target.value);
            setSelectedKey(null);
          }}
          className="field"
          style={{ width: '100%', fontSize: 12 }}
          aria-label="Diff scope"
        >
          <option value="all">All turns · {changes.length} change{changes.length === 1 ? '' : 's'}</option>
          {turnOptions.map((item) => (
            <option key={item.turnId} value={item.turnId}>
              Turn {item.turnNumber || '?'} · +{item.added} −{item.removed} · {item.count} file
              {item.count === 1 ? '' : 's'}
            </option>
          ))}
        </select>
      </div>

      <div style={{ flexShrink: 0, padding: '8px 12px' }}>
        {scopedRows.length === 0 ? (
          <p style={{ margin: 0, padding: '8px 4px', fontSize: 11.5, lineHeight: 1.375, color: 'var(--faint)' }}>
            No file changes recorded for this scope yet.
          </p>
        ) : (
          <VirtualWindowList
            items={scopedRows}
            itemHeight={26}
            gap={2}
            maxHeight={208}
            overscan={6}
            windowThreshold={20}
            className="thin-scroll"
            ariaLabel="Changed files"
            getKey={getRowKey}
            renderItem={renderFileRow}
          />
        )}
      </div>

      {selected ? (
        <div style={{ display: 'flex', minHeight: 0, flex: 1, flexDirection: 'column', borderTop: '1px solid var(--line)', overflow: 'hidden' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 12px', flexShrink: 0, borderBottom: '1px solid rgb(var(--c-line) / 0.5)' }}>
            <span
              title={selected.path}
              style={{ minWidth: 0, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontFamily: 'var(--f-mono)', fontSize: 11, color: 'rgb(var(--c-ink))' }}
            >
              {selected.path}
            </span>
            <span style={{ flexShrink: 0, fontSize: 11, fontWeight: 500, fontVariantNumeric: 'tabular-nums' }}>
              <span style={{ color: 'rgb(var(--c-ok))' }}>+{selected.added}</span>{' '}
              <span style={{ color: 'rgb(var(--c-danger))' }}>−{selected.removed}</span>
            </span>
          </div>
          <SplitDiff diff={selected.diff} onlyPath={selected.path} fillHeight />
        </div>
      ) : (
        <div style={{ display: 'flex', minHeight: 0, flex: 1, alignItems: 'center', justifyContent: 'center', padding: '0 24px' }}>
          <p style={{ margin: 0, textAlign: 'center', fontSize: 11.5, lineHeight: 1.375, color: 'var(--faint)' }}>
            Select a file above to inspect its changes line by line.
          </p>
        </div>
      )}
    </div>
  );
}
