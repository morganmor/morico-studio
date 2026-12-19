import { useEffect, useMemo, useRef, useState } from 'react';
import { create } from 'zustand';
import {
  Check,
  CheckSquare,
  ChevronDown,
  ChevronUp,
  History,
  Loader2,
  Maximize2,
  Minus,
  PanelRight,
  Trash2,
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

function InlineCountPill({ count }: { count: number }) {
  if (count <= 0) return null;
  return (
    <span
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        minWidth: 17,
        height: 17,
        padding: '0 5px',
        borderRadius: 999,
        background: 'rgb(var(--c-accent))',
        color: 'rgb(var(--c-accent-ink))',
        fontSize: 10,
        fontWeight: 700,
        lineHeight: 1,
        flexShrink: 0,
      }}
    >
      {count}
    </span>
  );
}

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
  const setPendingReviews = useStore((state) => state.setPendingReviews);
  const reviewHistory = useStore((state) => state.reviewHistory);
  const activeId = useStore((state) => state.activeId);
  const conversations = useStore((state) => state.conversations);
  const selectConversation = useStore((state) => state.selectConversation);
  const resolveReviewRequest = useStore((state) => state.resolveReviewRequest);
  const clearReviewHistory = useStore((state) => state.clearReviewHistory);

  const orderedPending = useMemo(() => {
    const activeFirst: ReviewUserRequest[] = [];
    const others: ReviewUserRequest[] = [];
    for (const req of pendingReviews) {
      if (req.sessionId && req.sessionId === activeId) activeFirst.push(req);
      else others.push(req);
    }
    return [...activeFirst, ...others];
  }, [pendingReviews, activeId]);

  const scopedHistory = useMemo((): ReviewUserHistoryEntry[] => {
    if (!activeId) return reviewHistory.slice(0, 20);
    return reviewHistory
      .filter((entry) => !entry.sessionId || entry.sessionId === activeId)
      .slice(0, 20);
  }, [reviewHistory, activeId]);

  const [tab, setTab] = useState<'pending' | 'history'>('pending');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [decidingId, setDecidingId] = useState<string | null>(null);
  const prevPendingIdsRef = useRef<string>('');

  // Automatically jump back to the Pending tab whenever a new review arrives.
  useEffect(() => {
    const sig = orderedPending.map((item) => item.id).join(',');
    if (sig && sig !== prevPendingIdsRef.current) {
      setTab('pending');
    }
    prevPendingIdsRef.current = sig;
  }, [orderedPending]);

  const current = useMemo(
    () => orderedPending.find((entry) => entry.id === selectedId) ?? orderedPending[0] ?? null,
    [orderedPending, selectedId],
  );

  const currentId = current?.id;
  const effectiveAutoMode = current?.autoDecision ?? 'off';
  const autoDeadlineAt =
    effectiveAutoMode !== 'off' && typeof current?.autoDecisionAt === 'number'
      ? current.autoDecisionAt
      : null;
  const [countdownNow, setCountdownNow] = useState(() => Date.now());
  const resyncedExpiredReviewRef = useRef<string | null>(null);

  useEffect(() => {
    resyncedExpiredReviewRef.current = null;
    setCountdownNow(Date.now());
  }, [currentId, autoDeadlineAt]);

  useEffect(() => {
    if (!current || !currentId || effectiveAutoMode === 'off' || autoDeadlineAt === null) return;
    const tick = () => {
      const now = Date.now();
      setCountdownNow(now);
      if (now >= autoDeadlineAt + 1_500 && resyncedExpiredReviewRef.current !== currentId) {
        resyncedExpiredReviewRef.current = currentId;
        void fetchPendingReviews()
          .then((fetched) => {
            setPendingReviews(fetched);
          })
          .catch(() => undefined);
      }
    };
    tick();
    const timer = window.setInterval(tick, 250);
    return () => window.clearInterval(timer);
  }, [current, currentId, effectiveAutoMode, autoDeadlineAt, setPendingReviews]);

  const remainingAutoSec =
    autoDeadlineAt !== null ? Math.max(0, Math.ceil((autoDeadlineAt - countdownNow) / 1000)) : null;

  const draft = useReviewDrafts((state) => (current ? state.drafts[current.id] ?? '' : ''));
  const setDraft = useReviewDrafts((state) => state.setDraft);
  const clearDraft = useReviewDrafts((state) => state.clearDraft);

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
        flex: '1 1 auto',
        minHeight: 0,
        overflow: 'hidden',
      }}
    >
      {/* Separated Pending vs History tab bar so old & active items NEVER stack together */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 6,
          padding: '6px 10px',
          borderBottom: '1px solid var(--line)',
          background: 'rgb(var(--c-canvas))',
          flexShrink: 0,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          <button
            type="button"
            onClick={() => setTab('pending')}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              height: 26,
              padding: '0 10px',
              borderRadius: 'var(--r-sm)',
              fontSize: 11.5,
              fontWeight: tab === 'pending' ? 600 : 500,
              color: tab === 'pending' ? 'rgb(var(--c-ink))' : 'var(--muted)',
              background: tab === 'pending' ? 'rgb(var(--c-elev))' : 'transparent',
              border: tab === 'pending' ? '1px solid var(--line)' : '1px solid transparent',
            }}
          >
            <span>Pending</span>
            <InlineCountPill count={orderedPending.length} />
          </button>
          <button
            type="button"
            onClick={() => setTab('history')}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
              height: 26,
              padding: '0 10px',
              borderRadius: 'var(--r-sm)',
              fontSize: 11.5,
              fontWeight: tab === 'history' ? 600 : 500,
              color: tab === 'history' ? 'rgb(var(--c-ink))' : 'var(--muted)',
              background: tab === 'history' ? 'rgb(var(--c-elev))' : 'transparent',
              border: tab === 'history' ? '1px solid var(--line)' : '1px solid transparent',
            }}
          >
            <History className="ic" style={{ width: 12.5, height: 12.5 }} aria-hidden="true" />
            <span>History ({scopedHistory.length})</span>
          </button>
        </div>

        {tab === 'history' && scopedHistory.length > 0 ? (
          <button
            type="button"
            className="btn ghost xs"
            onClick={() => clearReviewHistory(activeId ?? undefined)}
            title="Clear review history in this chat"
          >
            <Trash2 className="ic" style={{ width: 12, height: 12 }} aria-hidden="true" />
            Clear
          </button>
        ) : null}
      </div>

      {/* Scrollable middle region — every child has flexShrink: 0 so nothing ever gets crushed */}
      <div
        className="inner-scroll thin-scroll"
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: 10,
          padding: compact ? '10px 12px' : '12px',
          overflowY: 'auto',
          overscrollBehavior: 'contain',
          minHeight: 0,
          flex: '1 1 auto',
        }}
      >
        {tab === 'pending' ? (
          <>
            {orderedPending.length > 1 ? (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, flexShrink: 0 }}>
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
                        maxWidth: 168,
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
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 10,
                  flexShrink: 0,
                  borderRadius: 'var(--r-md)',
                  border: '1px solid rgb(var(--c-accent) / 0.35)',
                  background: 'rgb(var(--c-elev) / 0.5)',
                  padding: 12,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexShrink: 0 }}>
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
                      Waiting for your approval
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
                      flexShrink: 0,
                      borderRadius: 'var(--r-sm)',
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
                      flexShrink: 0,
                      borderRadius: 'var(--r-sm)',
                      border: '1px solid var(--line)',
                      background: 'rgb(var(--c-canvas))',
                      padding: '8px 10px',
                      fontSize: 12.5,
                      lineHeight: 1.55,
                      overflowWrap: 'anywhere',
                    }}
                  >
                    <Markdown content={current.summary} />
                  </div>
                ) : (
                  <p style={{ margin: 0, fontSize: 12, color: 'var(--muted)', lineHeight: 1.5 }}>
                    All todos have been marked done. Please review the results, then choose <strong>Accept</strong> to close the turn or <strong>Decline</strong> with revision notes.
                  </p>
                )}

                {current.checklist && current.checklist.length > 0 ? (
                  <div
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 5,
                      flexShrink: 0,
                      borderRadius: 'var(--r-sm)',
                      border: '1px solid var(--line)',
                      background: 'rgb(var(--c-canvas))',
                      padding: '8px 10px',
                    }}
                  >
                    <span style={{ fontSize: 10.5, fontWeight: 600, letterSpacing: '0.04em', textTransform: 'uppercase', color: 'var(--faint)' }}>
                      Verification checklist
                    </span>
                    {current.checklist.map((item, idx) => (
                      <div key={idx} style={{ display: 'flex', alignItems: 'flex-start', gap: 6, fontSize: 12, color: 'rgb(var(--c-ink))', lineHeight: 1.45 }}>
                        <Check className="ic" style={{ width: 13, height: 13, marginTop: 2, color: 'rgb(var(--c-ok))', flexShrink: 0 }} aria-hidden="true" />
                        <span style={{ overflowWrap: 'anywhere' }}>{item}</span>
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : (
              <div
                style={{
                  flexShrink: 0,
                  borderRadius: 'var(--r-md)',
                  border: '1px dashed var(--line)',
                  padding: '18px 12px',
                  textAlign: 'center',
                  color: 'var(--faint)',
                  fontSize: 12,
                  lineHeight: 1.5,
                }}
              >
                No pending <code style={{ fontSize: 11.5 }}>review_user</code> requests.
                <div style={{ marginTop: 4, fontSize: 11 }}>
                  When the agent completes all todos, approval requests will appear here.
                </div>
              </div>
            )}
          </>
        ) : scopedHistory.length > 0 ? (
          scopedHistory.map((item) => {
            const accepted = item.status === 'accepted';
            return (
              <div
                key={`${item.id}-${item.decidedAt}`}
                style={{
                  flexShrink: 0,
                  borderRadius: 'var(--r-md)',
                  border: '1px solid var(--line)',
                  background: 'rgb(var(--c-elev) / 0.35)',
                  padding: '9px 11px',
                  fontSize: 11.5,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 5,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <span
                    style={{
                      fontWeight: 600,
                      color: accepted ? 'rgb(var(--c-ok))' : 'rgb(var(--c-danger))',
                    }}
                  >
                    {accepted ? '✓ Accepted' : '✕ Declined'}
                  </span>
                  <span style={{ fontSize: 10.5, color: 'var(--faint)' }}>{formatTimeAgo(item.decidedAt)}</span>
                </div>
                {item.reason ? (
                  <p style={{ margin: 0, color: 'rgb(var(--c-ink))', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', lineHeight: 1.45 }}>
                    <strong>Note:</strong> {item.reason}
                  </p>
                ) : null}
                {item.summary ? (
                  <p
                    style={{
                      margin: 0,
                      color: 'var(--muted)',
                      whiteSpace: 'pre-wrap',
                      overflowWrap: 'anywhere',
                      lineHeight: 1.45,
                    }}
                  >
                    {item.summary}
                  </p>
                ) : null}
              </div>
            );
          })
        ) : (
          <div
            style={{
              flexShrink: 0,
              borderRadius: 'var(--r-md)',
              border: '1px dashed var(--line)',
              padding: '18px 12px',
              textAlign: 'center',
              color: 'var(--faint)',
              fontSize: 12,
            }}
          >
            No review decisions recorded in this chat yet.
          </div>
        )}
      </div>

      {/* Sticky Bottom Action Footer — ALWAYS visible & clickable when a Pending review exists */}
      {tab === 'pending' && current ? (
        <div
          style={{
            flexShrink: 0,
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
            padding: compact ? '9px 12px 11px' : '10px 12px 12px',
            borderTop: '1px solid var(--line)',
            background: 'rgb(var(--c-elev) / 0.72)',
          }}
        >
          <textarea
            id={`review-reason-${compact ? 'win' : 'dock'}`}
            rows={2}
            value={draft}
            onChange={(event) => setDraft(current.id, event.target.value)}
            onKeyDown={(event) => {
              if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
                event.preventDefault();
                void handleDecision(draft.trim() ? 'declined' : 'accepted');
              }
            }}
            placeholder="Write a reason or revision notes for Decline (optional for Accept)…"
            aria-label="Review reason or revision notes"
            className="field"
            style={{
              width: '100%',
              minHeight: 52,
              maxHeight: 110,
              resize: 'vertical',
              fontSize: 12.5,
              lineHeight: 1.45,
            }}
            disabled={decidingId === current.id}
          />

          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <span
              style={{
                fontSize: 10.5,
                lineHeight: 1.25,
                color:
                  effectiveAutoMode === 'accept'
                    ? 'rgb(var(--c-ok))'
                    : effectiveAutoMode === 'reject'
                      ? 'rgb(var(--c-warn))'
                      : 'var(--faint)',
              }}
            >
              {effectiveAutoMode === 'accept'
                ? `Auto-Accept in ${remainingAutoSec ?? 60}s`
                : effectiveAutoMode === 'reject'
                  ? `Auto-Decline in ${remainingAutoSec ?? 60}s`
                  : 'No timeout · stream active'}
            </span>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
              <button
                type="button"
                className="btn danger sm"
                style={{ minHeight: 32, padding: '0 12px', cursor: 'pointer' }}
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
                style={{ minHeight: 32, padding: '0 14px', cursor: 'pointer' }}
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
      ) : null}
    </div>
  );
}

export function ReviewDockPanel({ width }: { width?: number }) {
  const rightPanelMode = useStore((state) => state.rightPanelMode);
  const setRightPanelMode = useStore((state) => state.setRightPanelMode);
  const setReviewWindowOpen = useStore((state) => state.setReviewWindowOpen);
  const pendingCount = useStore((state) => state.pendingReviews.length);

  return (
    <aside
      className="dock-in"
      aria-label="Review User"
      style={{
        width: width ?? '100%',
        height: '100%',
        minHeight: 0,
        minWidth: 0,
        overflow: 'hidden',
        display: 'flex',
        flexDirection: 'column',
        flexShrink: 0,
      }}
    >
      <header
        className="dock-head"
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          borderBottom: '1px solid var(--line)',
          padding: '0 8px 0 6px',
          flexShrink: 0,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
          <RightDockSlot mode={rightPanelMode} onChange={setRightPanelMode} />
          <InlineCountPill count={pendingCount} />
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
          <button
            type="button"
            className="ib sm"
            title="Open as floating window"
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
      </header>

      <ReviewInteractiveBody compact={false} />
    </aside>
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
        width: reviewWindowCollapsed ? 286 : 'min(404px, calc(100vw - 24px))',
        maxHeight: reviewWindowCollapsed ? undefined : 'min(500px, calc(100dvh - 88px))',
        transform: `translate3d(${offset.x}px, ${offset.y}px, 0)`,
        zIndex: 35,
        display: 'flex',
        flexDirection: 'column',
        minHeight: 0,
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
          position: 'relative',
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
          <InlineCountPill count={pendingCount} />
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
          <button
            type="button"
            className="ib sm"
            onClick={() => setReviewWindowCollapsed(!reviewWindowCollapsed)}
            title={reviewWindowCollapsed ? 'Expand review panel' : 'Collapse into compact bar'}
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
            className="ib sm"
            onClick={openReviewPanelInDock}
            title="Dock to right sidebar"
            aria-label="Dock review panel to right sidebar"
          >
            <PanelRight className="ic" style={{ width: 14, height: 14 }} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="ib sm"
            onClick={() => setReviewWindowOpen(false)}
            title="Hide window (review tool remains active — reopen from the top bar or right sidebar)"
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
