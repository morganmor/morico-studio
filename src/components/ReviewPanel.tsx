import { useEffect, useMemo, useRef, useState } from 'react';
import { create } from 'zustand';
import {
  Check,
  CheckSquare,
  ChevronDown,
  ChevronUp,
  Loader2,
  Maximize2,
  Minus,
  PanelRight,
  X,
} from './icons';

import { fetchPendingReviews } from '../lib/api';
import { useStore } from '../store/useStore';
import type { ReviewUserHistoryEntry, ReviewUserRequest } from '../types';
import { Markdown } from './Markdown';
import { RightDockCloseButton, RightDockSlot } from './ui';

interface ReviewDraftState {
  drafts: Record<string, string>;
  setDraft: (id: string, value: string) => void;
  clearDraft: (id: string) => void;
}

const useReviewDrafts = create<ReviewDraftState>((set) => ({
  drafts: {},
  setDraft: (id, value) =>
    set((state) => ({
      drafts: { ...state.drafts, [id]: value },
    })),
  clearDraft: (id) =>
    set((state) => {
      if (!(id in state.drafts)) return state;
      const next = { ...state.drafts };
      delete next[id];
      return { drafts: next };
    }),
}));

function formatTimeAgo(ts: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 10) return 'just now';
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  return `${diffHr}h ago`;
}

function ReviewInteractiveBody({
  compact = false,
}: {
  compact?: boolean;
}) {
  const pendingReviews = useStore((state) => state.pendingReviews);
  const reviewHistory = useStore((state) => state.reviewHistory);
  const activeId = useStore((state) => state.activeId);
  const conversations = useStore((state) => state.conversations);
  const selectConversation = useStore((state) => state.selectConversation);
  const resolveReviewRequest = useStore((state) => state.resolveReviewRequest);

  const orderedPending = useMemo(() => {
    const activeFirst: ReviewUserRequest[] = [];
    const others: ReviewUserRequest[] = [];
    for (const req of pendingReviews) {
      if (req.sessionId && req.sessionId === activeId) activeFirst.push(req);
      else others.push(req);
    }
    return [...activeFirst, ...others];
  }, [pendingReviews, activeId]);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [decidingId, setDecidingId] = useState<string | null>(null);

  const current = useMemo(
    () => orderedPending.find((entry) => entry.id === selectedId) ?? orderedPending[0] ?? null,
    [orderedPending, selectedId],
  );

  const draft = useReviewDrafts((state) => (current ? state.drafts[current.id] ?? '' : ''));
  const setDraft = useReviewDrafts((state) => state.setDraft);
  const clearDraft = useReviewDrafts((state) => state.clearDraft);

  const scopedHistory = useMemo((): ReviewUserHistoryEntry[] => {
    if (!activeId) return reviewHistory.slice(0, 8);
    const matching = reviewHistory.filter((entry) => !entry.sessionId || entry.sessionId === activeId);
    return (matching.length > 0 ? matching : reviewHistory).slice(0, 8);
  }, [reviewHistory, activeId]);

  const sessionTitleFor = (sessionId?: string): string | null => {
    if (!sessionId) return null;
    return conversations.find((conv) => conv.id === sessionId)?.title ?? 'Chat session';
  };

  const handleDecision = async (status: 'accepted' | 'declined') => {
    if (!current || decidingId) return;
    const targetId = current.id;
    const reasonText = draft.trim();
    setDecidingId(targetId);
    try {
      await resolveReviewRequest(targetId, status, reasonText);
      clearDraft(targetId);
    } finally {
      setDecidingId(null);
    }
  };

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 12,
        padding: compact ? '10px 12px 12px' : '12px',
        overflowY: 'auto',
        minHeight: 0,
        flex: 1,
      }}
    >
      {orderedPending.length > 1 ? (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
          {orderedPending.map((req, index) => {
            const active = req.id === current?.id;
            const label = sessionTitleFor(req.sessionId) ?? `Review #${index + 1}`;
            return (
              <button
                key={req.id}
                type="button"
                className="btn xs"
                onClick={() => setSelectedId(req.id)}
                style={{
                  maxWidth: 160,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                  borderColor: active ? 'rgb(var(--c-accent) / 0.55)' : undefined,
                  background: active ? 'rgb(var(--c-accent) / 0.12)' : undefined,
                  color: active ? 'rgb(var(--c-ink))' : 'var(--muted)',
                }}
              >
                {index + 1}. {label}
              </button>
            );
          })}
        </div>
      ) : null}

      {current ? (
        <div
          className="card"
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
            padding: 12,
            border: '1px solid rgb(var(--c-accent) / 0.35)',
            background: 'rgb(var(--c-elev) / 0.65)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
              <span
                aria-hidden="true"
                style={{
                  width: 8,
                  height: 8,
                  borderRadius: '50%',
                  background: 'rgb(var(--c-accent))',
                  boxShadow: '0 0 0 3px rgb(var(--c-accent) / 0.18)',
                  flexShrink: 0,
                }}
              />
              <span style={{ fontSize: 12, fontWeight: 600, color: 'rgb(var(--c-ink))' }}>
                Awaiting your approval
              </span>
            </div>
            <span style={{ fontSize: 11, color: 'var(--faint)', flexShrink: 0 }}>
              {formatTimeAgo(current.createdAt)}
            </span>
          </div>

          {current.sessionId && current.sessionId !== activeId ? (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
                borderRadius: 'var(--r-md)',
                background: 'rgb(var(--c-canvas))',
                border: '1px solid var(--line)',
                padding: '6px 8px',
                fontSize: 11.5,
              }}
            >
              <span
                style={{
                  minWidth: 0,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                  color: 'var(--muted)',
                }}
              >
                Chat: <strong style={{ color: 'rgb(var(--c-ink))' }}>{sessionTitleFor(current.sessionId)}</strong>
              </span>
              <button
                type="button"
                className="btn xs ghost"
                onClick={() => {
                  if (current.sessionId) selectConversation(current.sessionId);
                }}
              >
                Open chat
              </button>
            </div>
          ) : null}

          {current.summary ? (
            <div
              style={{
                maxHeight: compact ? 168 : 260,
                overflowY: 'auto',
                borderRadius: 'var(--r-md)',
                border: '1px solid var(--line)',
                background: 'rgb(var(--c-canvas))',
                padding: '8px 10px',
                fontSize: 12.5,
                lineHeight: 1.5,
              }}
            >
              <Markdown content={current.summary} />
            </div>
          ) : (
            <p style={{ margin: 0, fontSize: 12, color: 'var(--muted)' }}>
              All todos are marked complete. Inspect the output and choose whether to accept and finish the turn, or decline with revision notes.
            </p>
          )}

          {current.checklist && current.checklist.length > 0 ? (
            <div
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: 4,
                borderRadius: 'var(--r-md)',
                border: '1px solid var(--line)',
                background: 'rgb(var(--c-canvas))',
                padding: '7px 10px',
              }}
            >
              <span style={{ fontSize: 10.5, fontWeight: 600, letterSpacing: '0.04em', textTransform: 'uppercase', color: 'var(--faint)' }}>
                Verification checklist
              </span>
              {current.checklist.map((item, idx) => (
                <div key={idx} style={{ display: 'flex', alignItems: 'flex-start', gap: 6, fontSize: 12, color: 'rgb(var(--c-ink))' }}>
                  <Check className="ic" style={{ width: 13, height: 13, marginTop: 2, color: 'rgb(var(--c-ok))', flexShrink: 0 }} aria-hidden="true" />
                  <span>{item}</span>
                </div>
              ))}
            </div>
          ) : null}

          <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
            <label
              htmlFor={`review-reason-${compact ? 'win' : 'dock'}`}
              style={{ fontSize: 11.5, fontWeight: 500, color: 'var(--muted)' }}
            >
              Reason / revision feedback (sent to model on Decline)
            </label>
            <textarea
              id={`review-reason-${compact ? 'win' : 'dock'}`}
              rows={compact ? 2 : 3}
              value={draft}
              onChange={(event) => setDraft(current.id, event.target.value)}
              onKeyDown={(event) => {
                if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
                  event.preventDefault();
                  void handleDecision(draft.trim() ? 'declined' : 'accepted');
                }
              }}
              placeholder="Contoh: Bintang di pinggir masih kurang padat, perbaiki lalu cek ulang..."
              className="field"
              style={{ width: '100%', resize: 'vertical', fontSize: 12.5, lineHeight: 1.45 }}
              disabled={decidingId === current.id}
            />
          </div>

          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginTop: 2 }}>
            <span style={{ fontSize: 11, color: 'var(--faint)', lineHeight: 1.3 }}>
              No timeout · stream stays alive
            </span>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
              <button
                type="button"
                className="btn danger sm"
                disabled={decidingId === current.id}
                onClick={() => void handleDecision('declined')}
              >
                {decidingId === current.id ? (
                  <Loader2 className="ic spin" style={{ width: 13, height: 13 }} aria-hidden="true" />
                ) : (
                  <X className="ic" style={{ width: 13, height: 13 }} aria-hidden="true" />
                )}
                Decline
              </button>
              <button
                type="button"
                className="btn primary sm"
                disabled={decidingId === current.id}
                onClick={() => void handleDecision('accepted')}
              >
                {decidingId === current.id ? (
                  <Loader2 className="ic spin" style={{ width: 13, height: 13 }} aria-hidden="true" />
                ) : (
                  <Check className="ic" style={{ width: 13, height: 13 }} aria-hidden="true" />
                )}
                Accept
              </button>
            </div>
          </div>
        </div>
      ) : (
        <div
          style={{
            borderRadius: 'var(--r-md)',
            border: '1px dashed var(--line)',
            padding: '14px 12px',
            textAlign: 'center',
            color: 'var(--faint)',
            fontSize: 12,
            lineHeight: 1.5,
          }}
        >
          No pending <code style={{ fontSize: 11.5 }}>review_user</code> request right now.
          <div style={{ marginTop: 4, fontSize: 11 }}>
            When the agent finishes all todos, its review request will appear here and in the navbar.
          </div>
        </div>
      )}

      {scopedHistory.length > 0 ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <span
            style={{
              fontSize: 10.5,
              fontWeight: 600,
              letterSpacing: '0.04em',
              textTransform: 'uppercase',
              color: 'var(--faint)',
              padding: '0 2px',
            }}
          >
            Recent decisions
          </span>
          {scopedHistory.map((item) => {
            const accepted = item.status === 'accepted';
            return (
              <div
                key={`${item.id}-${item.decidedAt}`}
                style={{
                  borderRadius: 'var(--r-md)',
                  border: '1px solid var(--line)',
                  background: 'rgb(var(--c-elev) / 0.35)',
                  padding: '8px 10px',
                  fontSize: 11.5,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 4,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <span
                    style={{
                      fontWeight: 600,
                      color: accepted ? 'rgb(var(--c-ok))' : 'rgb(var(--c-danger))',
                    }}
                  >
                    {accepted ? 'Accepted' : 'Declined'}
                  </span>
                  <span style={{ fontSize: 10.5, color: 'var(--faint)' }}>{formatTimeAgo(item.decidedAt)}</span>
                </div>
                {item.reason ? (
                  <p style={{ margin: 0, color: 'rgb(var(--c-ink))', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                    {item.reason}
                  </p>
                ) : item.summary ? (
                  <p
                    style={{
                      margin: 0,
                      color: 'var(--muted)',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {item.summary}
                  </p>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

export function ReviewDockPanel({ width: _width }: { width?: number }) {
  const rightPanelMode = useStore((state) => state.rightPanelMode);
  const setRightPanelMode = useStore((state) => state.setRightPanelMode);
  const setReviewWindowOpen = useStore((state) => state.setReviewWindowOpen);
  const pendingCount = useStore((state) => state.pendingReviews.length);

  return (
    <div className="dock-card" style={{ display: 'flex', height: '100%', minWidth: 0, flexDirection: 'column' }}>
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          columnGap: 8,
          rowGap: 6,
          borderBottom: '1px solid var(--line)',
          padding: '10px 12px',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
          <RightDockSlot mode={rightPanelMode} onChange={setRightPanelMode} />
          {pendingCount > 0 ? (
            <span className="badge" style={{ flexShrink: 0 }}>
              {pendingCount}
            </span>
          ) : null}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          <button
            type="button"
            className="ib"
            title="Pop out into floating window"
            aria-label="Open review in floating window"
            onClick={() => {
              setRightPanelMode('config');
              setReviewWindowOpen(true);
            }}
          >
            <Maximize2 className="ic" style={{ width: 14, height: 14 }} aria-hidden="true" />
          </button>
          <RightDockCloseButton />
        </div>
      </div>

      <ReviewInteractiveBody compact={false} />
    </div>
  );
}

export function AgentReviewWindow() {
  const pendingReviews = useStore((state) => state.pendingReviews);
  const setPendingReviews = useStore((state) => state.setPendingReviews);
  const reviewWindowOpen = useStore((state) => state.reviewWindowOpen);
  const reviewWindowCollapsed = useStore((state) => state.reviewWindowCollapsed);
  const setReviewWindowOpen = useStore((state) => state.setReviewWindowOpen);
  const setReviewWindowCollapsed = useStore((state) => state.setReviewWindowCollapsed);
  const openReviewPanelInDock = useStore((state) => state.openReviewPanelInDock);

  const [offset, setOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const dragRef = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(null);

  useEffect(() => {
    let cancelled = false;
    const sync = async () => {
      const startedAt = Date.now();
      try {
        const fetched = await fetchPendingReviews();
        if (cancelled) return;
        const state = useStore.getState();
        const arrivedDuring = state.pendingReviews.filter((entry) => entry.createdAt >= startedAt - 1_500);
        const merged = [
          ...fetched,
          ...arrivedDuring.filter((entry) => !fetched.some((item) => item.id === entry.id)),
        ];
        setPendingReviews(merged);
      } catch {
      }
    };
    void sync();
    const onVisibility = () => {
      if (document.visibilityState === 'visible') void sync();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [setPendingReviews]);

  if (!reviewWindowOpen) return null;

  const pendingCount = pendingReviews.length;

  const onHeaderPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement | null;
    if (target?.closest('button')) return;
    dragRef.current = {
      startX: event.clientX,
      startY: event.clientY,
      origX: offset.x,
      origY: offset.y,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const onHeaderPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    const dx = event.clientX - dragRef.current.startX;
    const dy = event.clientY - dragRef.current.startY;
    const maxLeft = Math.max(0, window.innerWidth - 260);
    const maxUp = Math.max(0, window.innerHeight - 80);
    setOffset({
      x: Math.max(-maxLeft, Math.min(12, dragRef.current.origX + dx)),
      y: Math.max(-maxUp, Math.min(12, dragRef.current.origY + dy)),
    });
  };

  const onHeaderPointerUp = () => {
    dragRef.current = null;
  };

  return (
    <section
      role="region"
      aria-label="Review User panel"
      style={{
        position: 'fixed',
        right: 16,
        bottom: 16,
        width: reviewWindowCollapsed ? 286 : 'min(392px, calc(100vw - 24px))',
        maxHeight: reviewWindowCollapsed ? undefined : 'min(540px, calc(100vh - 84px))',
        transform: `translate3d(${offset.x}px, ${offset.y}px, 0)`,
        zIndex: 35,
        display: 'flex',
        flexDirection: 'column',
        borderRadius: 'var(--r-lg)',
        border: pendingCount > 0 ? '1px solid rgb(var(--c-accent) / 0.45)' : '1px solid var(--line)',
        background: 'rgb(var(--c-canvas))',
        boxShadow: 'var(--sh2)',
        overflow: 'hidden',
        pointerEvents: 'auto',
      }}
    >
      <div
        onPointerDown={onHeaderPointerDown}
        onPointerMove={onHeaderPointerMove}
        onPointerUp={onHeaderPointerUp}
        onPointerCancel={onHeaderPointerUp}
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          padding: '8px 10px 8px 12px',
          borderBottom: reviewWindowCollapsed ? 'none' : '1px solid var(--line)',
          background: 'rgb(var(--c-elev) / 0.65)',
          cursor: 'grab',
          userSelect: 'none',
          flexShrink: 0,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
          <CheckSquare
            className="ic"
            style={{
              width: 15,
              height: 15,
              color: pendingCount > 0 ? 'rgb(var(--c-accent))' : 'var(--muted)',
              flexShrink: 0,
            }}
            aria-hidden="true"
          />
          <span
            style={{
              fontSize: 12.5,
              fontWeight: 600,
              color: 'rgb(var(--c-ink))',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            Review User
          </span>
          {pendingCount > 0 ? (
            <span className="badge" style={{ flexShrink: 0 }}>
              {pendingCount}
            </span>
          ) : null}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 3, flexShrink: 0 }}>
          <button
            type="button"
            className="ib"
            style={{ width: 26, height: 26 }}
            onClick={() => setReviewWindowCollapsed(!reviewWindowCollapsed)}
            title={reviewWindowCollapsed ? 'Expand review body' : 'Collapse to compact bar'}
            aria-label={reviewWindowCollapsed ? 'Expand review panel' : 'Collapse review panel'}
          >
            {reviewWindowCollapsed ? (
              <ChevronUp className="ic" style={{ width: 14, height: 14 }} aria-hidden="true" />
            ) : (
              <ChevronDown className="ic" style={{ width: 14, height: 14 }} aria-hidden="true" />
            )}
          </button>
          <button
            type="button"
            className="ib"
            style={{ width: 26, height: 26 }}
            onClick={openReviewPanelInDock}
            title="Buka di Sidebar Kanan"
            aria-label="Dock review panel to right sidebar"
          >
            <PanelRight className="ic" style={{ width: 14, height: 14 }} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="ib"
            style={{ width: 26, height: 26 }}
            onClick={() => setReviewWindowOpen(false)}
            title="Sembunyikan panel (tool review tetap aktif — buka lagi dari Navbar atau Sidebar kanan)"
            aria-label="Hide review window without cancelling review"
          >
            <Minus className="ic" style={{ width: 14, height: 14 }} aria-hidden="true" />
          </button>
        </div>
      </div>

      {!reviewWindowCollapsed ? <ReviewInteractiveBody compact /> : null}
    </section>
  );
}
