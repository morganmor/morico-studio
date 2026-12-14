import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  Bell,
  Check,
  CheckSquare,
  ChevronDown,
  Download,
  Folder,
  MoreHorizontal,
  PanelRightOpen,
  Pencil,
  Plus,
  Share2,
  Trash2,
  Upload,
} from './icons';

import { NoticeCenter, cx } from './ui';
import { DIcon } from './designIcons';
import { Popover } from './Popover';
import { ProcessPanel } from './ProcessPanel';
import { AddonTopbarButtons } from './AddonTopbarButtons';
import { useStore } from '../store/useStore';
import { isSubSession } from '../store/useStore';
import { fetchAgentTasks } from '../lib/api';
import { getCompactionCheckpoints, isCompactionCheckpointInjected } from '../lib/compaction';
interface TopBarProps {
  title: string;
  onShare: () => void;
  
  onOpenNav: () => void;
  
  onPickWorkspace: () => void;
  workspaceLabel?: string;
  onToggleCompactionPanel?: () => void;
  compactionPanelOpen?: boolean;
}


function EditableTitle({ title }: { title: string }) {
  const activeId = useStore((state) => state.activeId);
  const renameConversation = useStore((state) => state.renameConversation);

  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(title);
  const inputRef = useRef<HTMLInputElement>(null);

  
  useEffect(() => {
    if (!activeId) return;
    const onRetitle = () => {
      setDraft(title);
      setEditing(true);
    };
    window.addEventListener('moriko:retitle', onRetitle);
    return () => window.removeEventListener('moriko:retitle', onRetitle);
  }, [activeId, title]);

  useEffect(() => {
    if (!editing) return;
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [editing]);

  const commit = () => {
    setEditing(false);
    if (activeId && draft.trim() && draft.trim() !== title) {
      renameConversation(activeId, draft);
    }
  };

  if (editing) {
    return (
      <input
        ref={inputRef}
        type="text"
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            commit();
          }
          if (event.key === 'Escape') setEditing(false);
        }}
        aria-label="Rename this chat"
        className="title"
        style={{ minWidth: 0, flex: 1, maxWidth: 'min(340px, 50vw)' }}
      />
    );
  }

  return (
    <div style={{ minWidth: 0, overflow: 'hidden' }}>
      <button
        type="button"
        onClick={() => {
          setDraft(title);
          setEditing(true);
        }}
        className="title"
        style={{ minWidth: 0, maxWidth: 'min(340px, 50vw)', display: 'flex', alignItems: 'center', gap: 6, textAlign: 'left' }}
      >
      <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{title}</span>
      <Pencil
        className="ic"
        style={{ width: 12, height: 12, flexShrink: 0, color: 'var(--faint)' }}
        aria-hidden="true"
      />
      </button>
    </div>
  );
}


function CouncilSwitcher() {
  const activeId = useStore((state) => state.activeId);
  const conversations = useStore((state) => state.conversations);
  const selectConversation = useStore((state) => state.selectConversation);
  const setView = useStore((state) => state.setView);
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLDivElement>(null);

  const councilId = conversations.find((entry) => entry.id === activeId)?.councilId ?? null;
  const members = useMemo(() => {
    if (!councilId) return [];
    return conversations
      .filter((entry) => entry.councilId === councilId && !isSubSession(entry))
      .concat(conversations.filter((entry) => isSubSession(entry) && entry.councilId === councilId))
      .sort((a, b) => (a.councilRole === 'main' ? -1 : 1) - (b.councilRole === 'main' ? -1 : 1)
        || a.createdAt - b.createdAt);
  }, [conversations, councilId]);

  if (!councilId) {
    return (
      <div className="council-switch-wrap">
        <button
          type="button"
          className="council-switch"
          onClick={() => window.dispatchEvent(new Event('moriko:council-create'))}
        >
          <Plus className="ic" aria-hidden="true" />
          <span className="council-switch-label">Turn into council</span>
        </button>
      </div>
    );
  }
  if (members.length === 0) return null;
  const current = members.find((member) => member.id === activeId);
  const label = current
    ? (current.councilRole === 'main' ? 'Main Session' : current.title)
    : 'Main Session';

  return (
    <div ref={anchorRef} className="council-switch-wrap">
      <button
        type="button"
        className="council-switch"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="council-dot" aria-hidden="true" />
        <span className="council-switch-label">{label}</span>
        <ChevronDown className="ic" aria-hidden="true" />
      </button>
      <Popover
        open={open}
        onClose={() => setOpen(false)}
        anchorRef={anchorRef}
        label="Council sessions"
        placement="bottom-start"
        width={250}
      >
        <p className="pop-h">Council sessions</p>
        {members.map((member, index) => (
          <button
            key={member.id}
            type="button"
            role="menuitemradio"
            aria-checked={member.id === activeId}
            className="mi"
            onClick={() => {
              selectConversation(member.id);
              setOpen(false);
            }}
          >
            {member.councilRole === 'main' ? <Folder className="ic" aria-hidden="true" /> : null}
            <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {member.councilRole === 'main' ? 'Main Session' : (member.title || `Sub Session ${index}`)}
            </span>
            {member.id === activeId ? <Check className="ic mck" aria-hidden="true" /> : null}
          </button>
        ))}
        <div className="sep" />
        <button
          type="button"
          role="menuitem"
          className="mi"
          onClick={() => {
            setOpen(false);
            setView('addon:council/panel' as never);
          }}
        >
          <Plus className="ic" aria-hidden="true" />
          <span>Manage council…</span>
        </button>
      </Popover>
    </div>
  );
}



export function TopBar({ title, onShare, onOpenNav, onPickWorkspace, workspaceLabel, onToggleCompactionPanel, compactionPanelOpen = false }: TopBarProps) {
  const settingsOpen = useStore((state) => state.settingsOpen);
  const rightPanelMode = useStore((state) => state.rightPanelMode);
  const toggleSettings = useStore((state) => state.toggleSettings);
  const pendingReviewCount = useStore((state) => state.pendingReviews.length);
  const activeCompaction = useStore((state) => state.activeConversation()?.compaction);
  const compactionCheckpoints = useMemo(() => getCompactionCheckpoints(activeCompaction), [activeCompaction]);
  const injectedCompactionCount = useMemo(
    () => compactionCheckpoints.filter((cp) => isCompactionCheckpointInjected(cp)).length,
    [compactionCheckpoints],
  );
  const reviewWindowOpen = useStore((state) => state.reviewWindowOpen);
  const reviewWindowCollapsed = useStore((state) => state.reviewWindowCollapsed);
  const setReviewWindowOpen = useStore((state) => state.setReviewWindowOpen);
  const setReviewWindowCollapsed = useStore((state) => state.setReviewWindowCollapsed);
  const sidebarCollapsed = useStore((state) => state.sidebarCollapsed);
  const toggleSidebar = useStore((state) => state.toggleSidebar);
  const newConversation = useStore((state) => state.newConversation);
  const importConversation = useStore((state) => state.importConversation);
  const showNotice = useStore((state) => state.showNotice);
  const view = useStore((state) => state.view);
  const hasActiveChat = useStore((state) => state.activeConversation() !== undefined);
  const notices = useStore((state) => state.notices);
  const noticeHistory = useStore((state) => state.noticeHistory);
  const noticeHistoryExpanded = useStore((state) => state.noticeHistoryExpanded);
  const dismissNotice = useStore((state) => state.dismissNotice);
  const toggleNoticeHistory = useStore((state) => state.toggleNoticeHistory);
  const clearNoticeHistory = useStore((state) => state.clearNoticeHistory);
  
  const activeId = useStore((state) => state.activeId);
  const activeWorkspaceId = useStore((state) => state.activeConversation()?.workspaceId);
  const agentWorkspaces = useStore((state) => state.agentWorkspaces);
  const patchConversation = useStore((state) => state.patchConversation);
  const deleteConversation = useStore((state) => state.deleteConversation);
  const [wsMenuOpen, setWsMenuOpen] = useState(false);
  const wsMenuRef = useRef<HTMLDivElement>(null);

  
  const editableTitle = view === 'playground' && hasActiveChat;
  const fileInputRef = useRef<HTMLInputElement>(null);
  
  const bellRef = useRef<HTMLButtonElement>(null);

  
  const [dropOpen, setDropOpen] = useState(false);
  const dropRef = useRef<HTMLDivElement>(null);

  
  const [processesOpen, setProcessesOpen] = useState(false);
  const processesButtonRef = useRef<HTMLButtonElement>(null);
  // Live count for the terminal badge: running processes from every session,
  // so a dev server left behind by another chat is never invisible.
  const [runningProcesses, setRunningProcesses] = useState(0);

  useEffect(() => {
    let cancelled = false;
    const poll = async () => {
      try {
        const tasks = await fetchAgentTasks(activeId || undefined);
        if (!cancelled) setRunningProcesses(tasks.filter((task) => task.running).length);
      } catch {
      }
    };
    void poll();
    const timer = window.setInterval(() => void poll(), 5000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [activeId]);

  
  useEffect(() => {
    const onImportChat = () => fileInputRef.current?.click();
    window.addEventListener('moriko:import-chat', onImportChat);
    return () => window.removeEventListener('moriko:import-chat', onImportChat);
  }, []);

  
  const exportActiveChat = () => {
    const conversation = useStore.getState().activeConversation();
    if (!conversation) return;
    void (async () => {
      const { buildConversationExport, downloadJson, hydrateConversationPayloads } = await import('../lib/api');
      await hydrateConversationPayloads([conversation]);
      const slug =
        conversation.title
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-+|-+$/g, '')
          .slice(0, 40) || 'chat';
      downloadJson(
        `moriko-chat-${slug}-${new Date().toISOString().slice(0, 10)}.json`,
        buildConversationExport(conversation),
      );
      showNotice('export.conversationDone');
    })();
  };

  
  const importChatFile = async (file: File) => {
    try {
      const parsed = JSON.parse(await file.text()) as {
        kind?: string;
        conversation?: unknown;
      };
      if (parsed.kind !== 'moriko-conversation-export') {
        showNotice('export.notConversation');
        return;
      }
      const { sanitizeConversation } = await import('../lib/importExport');
      const conversation = sanitizeConversation(parsed.conversation);
      if (!conversation) {
        showNotice('export.noConversation');
        return;
      }
      importConversation(conversation);
      showNotice('export.imported', { title: conversation.title });
    } catch (error) {
      showNotice('export.importFailed', undefined, {
        detail: error instanceof Error ? error.message : undefined,
      });
    }
  };

  return (
    <header id="moriko-session-bar" className="topbar">
      {}
      <ProcessPanel
        open={processesOpen}
        onClose={() => setProcessesOpen(false)}
        anchorRef={processesButtonRef}
        sessionId={activeId || undefined}
      />

      <NoticeCenter
        entries={notices}
        history={noticeHistory}
        expanded={noticeHistoryExpanded}
        anchorRef={bellRef}
        onToggleExpanded={toggleNoticeHistory}
        onDismiss={dismissNotice}
        onClearHistory={clearNoticeHistory}
      />
      {}
      <button
        type="button"
        data-demo-toggle="rail"
        className={cx('ib sm', !sidebarCollapsed && 'on')}
        onClick={() => {
          if (window.matchMedia('(min-width: 768px)').matches) {
            toggleSidebar();
          } else {
            onOpenNav();
          }
        }}
        aria-label={sidebarCollapsed ? 'Show sidebar' : 'Hide sidebar'}
        aria-pressed={!sidebarCollapsed}
      >
        <DIcon name="panel-l" className="ic" aria-hidden="true" />
      </button>

      {}
      {editableTitle ? (
        <div className="tb-title-col">
          <EditableTitle title={title} />
          <CouncilSwitcher />
        </div>
      ) : (
        <div className="tb-title-col">
          <h1 style={{ minWidth: 0, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 15, fontWeight: 600, color: 'rgb(var(--c-ink))' }}>{title}</h1>
          <CouncilSwitcher />
        </div>
      )}

      {}
      <AddonTopbarButtons />

      {}
      <div ref={wsMenuRef} style={{ position: 'relative', marginLeft: 4, maxWidth: 220, flexShrink: 0 }}>
        <button
          type="button"
          onClick={() => setWsMenuOpen((value) => !value)}
          title="Move to workspace"
          aria-haspopup="menu"
          aria-expanded={wsMenuOpen}
          className="crumb"
          style={{ maxWidth: 220 }}
        >
          <Folder className="ic" aria-hidden="true" />
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{workspaceLabel ?? 'No workspace'}</span>
          <ChevronDown className="ic" aria-hidden="true" />
        </button>
        <Popover
          open={wsMenuOpen}
          onClose={() => setWsMenuOpen(false)}
          anchorRef={wsMenuRef}
          label="Move to workspace"
          placement="bottom-start"
          width={230}
        >
            <p className="pop-h">Move to workspace</p>
            {agentWorkspaces.map((workspace) => (
              <button
                key={workspace.id}
                type="button"
                role="menuitemradio"
                aria-checked={workspace.id === activeWorkspaceId}
                onClick={() => {
                  if (activeId) {
                    patchConversation(activeId, { workspaceId: workspace.id });
                    showNotice('workspace.moved', { label: workspace.label });
                  }
                  setWsMenuOpen(false);
                }}
                className="mi"
              >
                <Folder className="ic" aria-hidden="true" />
                <span>{workspace.label}</span>
                {workspace.id === activeWorkspaceId ? <Check className="ic mck" aria-hidden="true" /> : null}
              </button>
            ))}
            <button
              type="button"
              role="menuitemradio"
              aria-checked={!activeWorkspaceId}
              onClick={() => {
                if (activeId) {
                  patchConversation(activeId, { workspaceId: undefined });
                  showNotice('workspace.moved', { label: 'No workspace' });
                }
                setWsMenuOpen(false);
              }}
              className="mi"
            >
              <span>No workspace</span>
              {!activeWorkspaceId ? <Check className="ic mck" aria-hidden="true" /> : null}
            </button>
            <div className="sep" />
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setWsMenuOpen(false);
                onPickWorkspace();
              }}
              className="mi"
            >
              <Folder className="ic" aria-hidden="true" />
              <span>Bind a folder…</span>
            </button>
        </Popover>
      </div>

      {}
      <div style={{ display: 'flex', flexShrink: 0, alignItems: 'center', gap: 6 }}>
        <button
          type="button"
          className="ib"
          onClick={() => newConversation()}
          aria-label="New chat"
        >
          <Plus className="ic" aria-hidden="true" />
        </button>

      {}
      <button
        type="button"
        ref={bellRef}
        className="ib bell"
        onClick={toggleNoticeHistory}
        aria-label="Notices"
        aria-haspopup="dialog"
        aria-expanded={noticeHistoryExpanded}
      >
        <Bell className="ic" aria-hidden="true" />
        {notices.length > 0 ? (
          <span className="badge">
            {notices.length}
          </span>
        ) : null}
      </button>

      {}
      <button
        type="button"
        ref={processesButtonRef}
        className="ib"
        onClick={() => setProcessesOpen((value) => !value)}
        aria-label="Processes"
        aria-haspopup="dialog"
        aria-expanded={processesOpen}
        style={{ position: 'relative' }}
      >
        <DIcon name="term" className="ic" aria-hidden="true" />
        {runningProcesses > 0 ? (
          <span
            className="badge"
            style={{ position: 'absolute', top: -3, right: -3, minWidth: 15, height: 15, padding: '0 4px', fontSize: 9.5, lineHeight: '15px' }}
          >
            {runningProcesses}
          </span>
        ) : null}
      </button>

      <button
        type="button"
        className={cx(
          'ib',
          (reviewWindowOpen || (settingsOpen && rightPanelMode === 'review')) && 'on',
        )}
        onClick={() => {
          if (reviewWindowOpen && reviewWindowCollapsed) {
            setReviewWindowCollapsed(false);
          } else {
            setReviewWindowOpen(!reviewWindowOpen);
          }
        }}
        title={
          pendingReviewCount > 0
            ? `Review User (${pendingReviewCount} pending)`
            : 'Open Review User panel'
        }
        aria-label="Review User"
        aria-expanded={reviewWindowOpen}
        style={{ position: 'relative' }}
      >
        <CheckSquare
          className="ic"
          style={pendingReviewCount > 0 ? { color: 'rgb(var(--c-accent))' } : undefined}
          aria-hidden="true"
        />
        {pendingReviewCount > 0 ? (
          <span
            className="badge"
            style={{ position: 'absolute', top: -3, right: -3, minWidth: 15, height: 15, padding: '0 4px', fontSize: 9.5, lineHeight: '15px' }}
          >
            {pendingReviewCount}
          </span>
        ) : null}
      </button>

      {hasActiveChat ? (
        <button
          type="button"
          data-compaction-toggle
          className={cx('ib', compactionCheckpoints.length > 0 && 'ib-counter', compactionPanelOpen && 'on')}
          onClick={() => {
            if (onToggleCompactionPanel) {
              onToggleCompactionPanel();
            } else {
              window.dispatchEvent(new CustomEvent('moriko:toggle-compaction-panel'));
            }
          }}
          title={
            compactionCheckpoints.length > 0
              ? `Compaction Summaries (${injectedCompactionCount}/${compactionCheckpoints.length} injected)`
              : 'Open Compaction Summaries'
          }
          aria-label={
            compactionCheckpoints.length > 0
              ? `Compaction Summaries (${injectedCompactionCount} of ${compactionCheckpoints.length} injected)`
              : 'Compaction Summaries'
          }
          aria-expanded={compactionPanelOpen}
        >
          <Archive
            className="ic"
            style={compactionCheckpoints.length > 0 ? { color: 'rgb(var(--c-accent))' } : undefined}
            aria-hidden="true"
          />
          {compactionCheckpoints.length > 0 ? (
            <span className="ib-counter-num" aria-hidden="true">
              <span className={cx('ib-counter-active', injectedCompactionCount === 0 && 'zero')}>
                {injectedCompactionCount}
              </span>
              <span className="ib-counter-sep">/</span>
              <span className="ib-counter-total">{compactionCheckpoints.length}</span>
            </span>
          ) : null}
        </button>
      ) : null}

      <div ref={dropRef} style={{ position: 'relative' }}>
        <button
          type="button"
          className={cx('ib', dropOpen && 'on')}
          onClick={() => setDropOpen((value) => !value)}
          aria-expanded={dropOpen}
          aria-haspopup="menu"
          aria-label="More actions"
        >
          <MoreHorizontal className="ic" aria-hidden="true" />
        </button>

        <Popover
          open={dropOpen}
          onClose={() => setDropOpen(false)}
          anchorRef={dropRef}
          label="More actions"
          placement="bottom-end"
          width={220}
        >
            <button
              type="button"
              role="menuitem"
              className="mi"
              onClick={() => {
                setDropOpen(false);
                onShare();
              }}
            >
              <Share2 className="ic" aria-hidden="true" />
              <span>Share this chat</span>
            </button>

            <button
              type="button"
              role="menuitem"
              className="mi"
              onClick={() => {
                setDropOpen(false);
                fileInputRef.current?.click();
              }}
            >
              <Upload className="ic" aria-hidden="true" />
              <span>Import a chat</span>
            </button>

            {view === 'playground' && hasActiveChat ? (
              <button
                type="button"
                role="menuitem"
                className="mi"
                onClick={() => {
                  setDropOpen(false);
                  exportActiveChat();
                }}
              >
                <Download className="ic" aria-hidden="true" />
                <span>Export this chat</span>
              </button>
            ) : null}

            <button
              type="button"
              role="menuitem"
              className="mi"
              onClick={() => {
                setDropOpen(false);
                void import('../lib/exportImport').then((module) => module.exportAll());
              }}
            >
              <Download className="ic" aria-hidden="true" />
              <span>Export all chats</span>
            </button>

            <div className="sep" />

            <button
              type="button"
              role="menuitem"
              className="mi"
              onClick={() => {
                setDropOpen(false);
                window.dispatchEvent(new CustomEvent('moriko:retitle'));
              }}
            >
              <Pencil className="ic" aria-hidden="true" />
              <span>Rename</span>
              <kbd>F2</kbd>
            </button>

            <button
              type="button"
              role="menuitem"
              className="mi danger"
              onClick={() => {
                setDropOpen(false);
                const id = useStore.getState().activeId;
                if (id) deleteConversation(id);
              }}
            >
              <Trash2 className="ic" aria-hidden="true" />
              <span>Delete chat</span>
            </button>
        </Popover>
      </div>

      {}
      <input
        ref={fileInputRef}
        type="file"
        accept="application/json,.json"
        hidden
        aria-hidden="true"
        tabIndex={-1}
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = '';
          if (file) void importChatFile(file);
        }}
      />

      {}
      <button
        type="button"
        className={cx('ib', settingsOpen && 'on')}
        onClick={toggleSettings}
        aria-label="Show configuration"
        aria-expanded={settingsOpen}
      >
        <PanelRightOpen className="ic" aria-hidden="true" />
      </button>
      </div>
    </header>
  );
}
