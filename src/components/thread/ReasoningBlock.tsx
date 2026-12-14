import { memo, useEffect, useMemo } from 'react';
import type { CSSProperties } from 'react';
import { ChevronDown, Trash2 } from '../icons';
import { brandCatSvgUrl, brandLoadingSvgUrl, brandReasoningLoopSvg } from '../../lib/brandAssets';
import { reasoningDisclosureOpen } from '../../lib/turns';
import { useStore } from '../../store/useStore';
import { Tip, cx } from '../ui';
import { CollapsePanel } from './StreamPrimitives';
import { usePanelFollowScroll } from './useStickToBottom';

const REASON_CHUNK_LINES = 18;

function chunkReasoningText(text: string): string[] {
  if (!text) return [];
  const chunks: string[] = [];
  let start = 0;
  let lineCount = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '\n') {
      lineCount += 1;
      if (lineCount >= REASON_CHUNK_LINES) {
        chunks.push(text.slice(start, i + 1));
        start = i + 1;
        lineCount = 0;
      }
    }
  }
  if (start < text.length) chunks.push(text.slice(start));
  return chunks;
}

const ReasonChunk = memo(function ReasonChunk({ text }: { text: string }) {
  let breaks = 0;
  for (let i = 0; i < text.length; i += 1) if (text[i] === '\n') breaks += 1;
  const lines = Math.max(1, breaks + (text.endsWith('\n') ? 0 : 1));
  return (
    <div
      className="reason-chunk"
      style={{ containIntrinsicSize: `auto ${Math.max(lines, 1) * 21}px` } as CSSProperties}
    >
      {text}
    </div>
  );
});

function ReasoningLoop({ live }: { live: boolean }) {
  return (
    <span
      className={cx('reasoning-loop', !live && 'is-idle')}
      aria-hidden="true"
      dangerouslySetInnerHTML={{ __html: brandReasoningLoopSvg }}
    />
  );
}

export function ReasoningBlock({
  turnId,
  segmentId,
  text,
  live,
  keepOpen,
  showCat,
  onDelete,
}: {
  turnId: string;
  segmentId: string;
  text: string;
  live: boolean;
  keepOpen?: boolean;
  showCat: boolean;
  onDelete?: () => void;
}) {
  const disclosureKey = `${turnId}:${segmentId}`;
  const pinned = useStore((state) => state.reasoningOpen[disclosureKey]);
  const setReasoningOpen = useStore((state) => state.setReasoningOpen);
  const open = reasoningDisclosureOpen(pinned, live, keepOpen === true);
  const chunks = useMemo(() => chunkReasoningText(text), [text]);
  const { scrollRef, onScroll, scrollToBottom } = usePanelFollowScroll(open);

  useEffect(() => {
    if (!open) return;
    scrollToBottom();
  }, [text, open, scrollToBottom]);

  return (
    <div className="rs-row" style={{ width: '100%' }}>
      <div style={{ display: 'flex', width: '100%', alignItems: 'center', gap: 4 }}>
        <button
          type="button"
          onClick={() => setReasoningOpen(disclosureKey, !open)}
          aria-expanded={open}
          style={{
            display: 'flex',
            minWidth: 0,
            flex: 1,
            alignItems: 'center',
            gap: 10,
            textAlign: 'left',
            background: 'none',
            border: 0,
            padding: 0,
            color: 'inherit',
          }}
        >
          {showCat ? (
            <img
              src={live ? brandLoadingSvgUrl : brandCatSvgUrl}
              alt=""
              draggable={false}
              width={56}
              height={56}
              style={{ width: 56, height: 56, flexShrink: 0, userSelect: 'none' }}
            />
          ) : null}
          <span
            style={{
              display: 'flex',
              minWidth: 0,
              flex: 1,
              alignItems: 'center',
              gap: 6,
              fontSize: 12,
              fontWeight: 500,
              color: 'var(--muted)',
            }}
          >
            <ReasoningLoop live={live} />
            {live ? 'Thinking…' : 'Reasoning'}
          </span>
          <ChevronDown
            className="chev rs-chev"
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
        </button>
        {onDelete ? (
          <Tip label="Delete this reasoning (keeps the output)" align="end">
            <button
              type="button"
              onClick={onDelete}
              aria-label="Delete this reasoning"
              className="ib sm rs-del"
              style={{ flexShrink: 0, color: 'var(--faint)' }}
            >
              <Trash2 className="ic" aria-hidden="true" />
            </button>
          </Tip>
        ) : null}
      </div>

      <CollapsePanel open={open} className="rs-panel">
        <div
          ref={scrollRef}
          onScroll={onScroll}
          className="inner-scroll"
          style={{
            whiteSpace: 'pre-wrap',
            fontSize: 13,
            color: 'var(--muted)',
            maxHeight: 224,
            overflowY: 'auto',
            paddingRight: 4,
          }}
        >
          {chunks.map((chunk, index) => (
            <ReasonChunk key={index} text={chunk} />
          ))}
        </div>
      </CollapsePanel>
    </div>
  );
}
