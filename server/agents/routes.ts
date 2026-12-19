import { existsSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';

import { Router } from 'express';

import { asyncRoute, HttpError } from '../http.js';
import { readAudit } from './audit.js';
import {
  decidePermission,
  listPendingPermissions,
  revokeAllGrants,
} from './permissions.js';
import { listBgTasks, stopBgTaskAsUser } from './tools/bg-task.js';
import { getShellConfigView } from './exec.js';
import { decideGate, listPendingGates } from './operatorGates.js';
import { answerQuestions, extendQuestionTimeout, listPendingQuestions } from './tools/ask.js';
import { decideReviewUser, listPendingReviews } from './tools/reviewUser.js';
import {
  addAllowedDir,
  addWorkspace,
  getActiveWorkspace,
  isInsideRoot,
  listAllowedDirs,
  listWorkspaces,
  removeAllowedDir,
  removeWorkspace,
  setActiveWorkspace,
} from './workspace.js';
import { callAgentTool, listAgentToolDefs } from './tools/index.js';
import { publishBusEvent } from '../addons/bus.js';
import { resolveVisualPick, VISUAL_BUS_TOPICS } from './tools/visual.js';
import { normalizeBrowserEngineMode } from './browser/engine.js';
import { browserManager } from './browser/manager.js';
import { harnessReloadNow } from './reload.js';
import { jobStore, type JobRecord, type RunSummary } from './journal.js';
import { pickNativeFolder } from './nativePick.js';
import { listSnapshots, purgeSnapshot, restoreSnapshot, snapshotFile } from './vault.js';
import { buildUnifiedDiff, diffStatFromOps } from './diff.js';
import {
  dropTree,
  getRules,
  getTree,
  refreshTree,
  setRules,
  subscribeTree,
} from './treeIndex.js';
import type { IgnoreRules } from './treeIndex.js';
import {
  addSessionShellListEntry,
  buildEnforcementConfigEvent,
  buildProbationConfigEvent,
  clearSessionShellListEntries,
  enqueueSessionLiveNotice,
  getAutoDecisionBucket,
  getDisabledTools,
  getGlobalAutoContinueConfig,
  getGlobalGateAutoDecision,
  getGlobalShellKind,
  getHarnessQueueSnapshot,
  getSessionShellList,
  normalizeEnforcementLevel,
  normalizeGateAutoDecision,
  normalizeHarnessPolicyMode,
  normalizeProbationLevel,
  normalizeToolWireName,
  removeSessionShellListEntry,
  setAutoDecisionBucket,
  setAutoDecisionBucketPanel,
  setGlobalAutoContinueConfig,
  setGlobalGateAutoDecision,
  setGlobalShellKind,
  setHarnessPolicyMode,
  setSessionEnforcement,
  setSessionGateAutoDecision,
  setSessionMuteOutput,
  setSessionProbation,
  setSessionReadOnly,
  setSessionShellListEnabled,
  setSessionToolsEnabledBulk,
  updateSessionShellListEntry,
} from './harness-state.js';
import { annotateShellListDanger } from './tools/shellPolicy.js';
import {
  isAutoDecisionMode,
  isAutoDecisionPanelId,
  resolveAutoDecisionBucketEntries,
} from '../../shared/autoDecisionBucket.js';
import { isShellKind } from '../../shared/shellConfig.js';
import {
  AUTO_CONTINUE_MAX_DELAY_SECONDS,
  AUTO_CONTINUE_MAX_MAX_RETRIES,
  AUTO_CONTINUE_MIN_DELAY_SECONDS,
  AUTO_CONTINUE_MIN_MAX_RETRIES,
  type AutoContinueConfig,
} from '../../shared/autoContinueConfig.js';
import { patchConversationConfig } from '../conversationStore.js';
import { broadcastConversationEvent, emitConversationHarnessEvent } from '../streamRegistry.js';
import { isSessionRunning } from './sessionRegistry.js';
import { readReasoningRecon } from './reasoning-recon.js';
import {
  addClassifierWord,
  getClassifierConfig,
  removeClassifierWord,
  saveClassifierConfig,
  updateClassifierWord,
} from '../classifier.js';


function sanitizeTreeRules(input: unknown): IgnoreRules {
  const raw = (input ?? {}) as { dirs?: unknown; patterns?: unknown };
  const pick = (value: unknown): string[] =>
    Array.isArray(value)
      ? value.filter((entry): entry is string => typeof entry === 'string').map((entry) => entry.trim()).filter(Boolean).slice(0, 64)
      : [];
  return { dirs: pick(raw.dirs), patterns: pick(raw.patterns) };
}




interface BrowseEntry {
  name: string;
  path: string;
  kind: 'dir' | 'file' | 'drive';
  mtimeMs?: number;
  size?: number | null;
}


function listRoots(): BrowseEntry[] {
  if (process.platform === 'win32') {
    const roots: BrowseEntry[] = [];
    for (let code = 65; code <= 90; code += 1) {
      const drive = `${String.fromCharCode(code)}:\\`;
      try {
        if (existsSync(drive)) {
          roots.push({ name: drive, path: drive, kind: 'drive', size: null });
        }
      } catch {
      }
    }
    return roots;
  }
  return [{ name: '/', path: '/', kind: 'drive', size: null }];
}


const MAX_LISTED_ENTRIES = 800;

export function agentRouter(): Router {
  const router = Router();

  
  router.get(
    '/browser/panel-url',
    asyncRoute(async (req, res) => {
      const session = String(req.query.session ?? '').trim();
      const query = session ? `?session=${encodeURIComponent(session)}` : '';
      const sid = session || undefined;
      if (browserManager.isWebAccessOn(sid) === false) {
        throw new HttpError(403, 'Web access is OFF — the built-in browser is disabled (Configuration → Tools → Web Access).');
      }
      void browserManager.ensureContext(sid).catch(() => undefined);
      res.json({ panelUrl: `/browser-view.html${query}` });
    }),
  );

  router.post(
    '/browser/web-access',
    asyncRoute(async (req, res) => {
      const body = req.body as { on?: unknown; sessionId?: unknown; session?: unknown };
      const rawSid =
        typeof body?.sessionId === 'string' && body.sessionId.trim()
          ? body.sessionId.trim()
          : typeof body?.session === 'string' && body.session.trim()
            ? body.session.trim()
            : undefined;
      await browserManager.setWebAccess(body?.on === true, rawSid);
      res.json({ ok: true, webAccess: body?.on === true, sessionId: rawSid ?? null });
    }),
  );

  router.get(
    '/browser/engine',
    asyncRoute(async (req, res) => {
      const rawSid =
        typeof req.query.session === 'string' && req.query.session.trim()
          ? req.query.session.trim()
          : typeof req.query.sessionId === 'string' && req.query.sessionId.trim()
            ? req.query.sessionId.trim()
            : undefined;
      res.setHeader('Cache-Control', 'no-store');
      res.json(browserManager.getEngineStatus(rawSid));
    }),
  );

  router.post(
    '/browser/engine',
    asyncRoute(async (req, res) => {
      const body = (req.body ?? {}) as {
        engine?: unknown;
        sessionId?: unknown;
        session?: unknown;
        persistDefault?: unknown;
        relaunch?: unknown;
      };
      const engine = normalizeBrowserEngineMode(body.engine);
      if (!engine) {
        throw new HttpError(400, 'Invalid "engine". Expected "playwright" or "nodriver".');
      }
      const rawSid =
        typeof body.sessionId === 'string' && body.sessionId.trim()
          ? body.sessionId.trim()
          : typeof body.session === 'string' && body.session.trim()
            ? body.session.trim()
            : undefined;
      const status = await browserManager.setEngineMode(engine, {
        sessionId: rawSid,
        persistDefault: body.persistDefault !== false,
        relaunch: body.relaunch !== false,
      });
      res.json({ ok: true, ...status });
    }),
  );

  router.post(
    '/browser/close',
    asyncRoute(async (req, res) => {
      const body = req.body as { sessionId?: unknown; session?: unknown } | undefined;
      const rawSid =
        typeof body?.sessionId === 'string' && body.sessionId.trim()
          ? body.sessionId.trim()
          : typeof body?.session === 'string' && body.session.trim()
            ? body.session.trim()
            : undefined;
      await browserManager.close(rawSid);
      res.json({ ok: true });
    }),
  );

  router.get(
    '/browser/download/:sessionId/:downloadId',
    asyncRoute(async (req, res) => {
      const rawSid = String(req.params.sessionId ?? '').trim();
      const downloadId = String(req.params.downloadId ?? '').trim();
      const entry = browserManager.getDownload(downloadId, rawSid || undefined);
      if (!entry || entry.status !== 'done' || !existsSync(entry.path)) {
        throw new HttpError(404, 'Browser download not found.');
      }
      res.download(entry.path, entry.filename);
    }),
  );

  
  router.get(
    '/runs',
    asyncRoute(async (req, res) => {
      const raw = String(req.query.sessionId ?? '').trim();
      const sessionId = raw || undefined;
      const runs: RunSummary[] = jobStore.listBySession(sessionId);
      res.json({ runs });
    }),
  );

  router.get(
    '/runs/:id',
    asyncRoute(async (req, res) => {
      const run: JobRecord | null = jobStore.getRun(req.params.id);
      if (!run) throw new HttpError(404, `Unknown run "${req.params.id}".`);
      res.json({ run });
    }),
  );

  router.get('/workspaces', (req, res) => {
    const sessionId = typeof req.query.sessionId === 'string' ? req.query.sessionId : '';
    const store = listWorkspaces();
    const activeId = getActiveWorkspace(sessionId || undefined)?.id ?? null;
    res.json({ workspaces: store, activeId });
  });

  
  router.post('/visual/pick', (req, res) => {
    const body = (req.body ?? {}) as {
      visualId?: unknown;
      variantId?: unknown;
      variantIndex?: unknown;
      title?: unknown;
    };
    const resolved = resolveVisualPick(body);
    if (!resolved) {
      throw new HttpError(400, 'visual pick needs "visualId" and "variantId" (strings).');
    }
    void publishBusEvent(VISUAL_BUS_TOPICS.pick, {
      visualId: body.visualId,
      variantId: body.variantId,
      variantIndex: typeof body.variantIndex === 'number' ? body.variantIndex : undefined,
    }, 'visual-pick');
    res.json({ ok: true, steerText: resolved.steerText });
  });

  
  router.get('/visual-vendor/:lib', (req, res) => {
    const allowed = new Set(['three', 'three-addons-orbit', 'pixi', 'matter', 'moriko-gl']);
    const lib = String(req.params.lib ?? '');
    if (!allowed.has(lib)) {
      throw new HttpError(404, `Unknown vendor lib "${lib}".`);
    }
    let content: string | null = null;
    try {
      const { readFileSync } = require('node:fs') as typeof import('node:fs');
      const os = require('node:os') as typeof import('node:os');
      const path = require('node:path') as typeof import('node:path');
      const candidates = [
        path.join(os.homedir(), '.moriko-studio', 'visual-vendor', `${lib}.js`),
      ];
      if (lib === 'moriko-gl') {
        candidates.unshift(path.join(process.cwd(), 'server', 'agents', 'vendor', 'moriko-gl.js'));
      }
      for (const candidate of candidates) {
        try {
          content = readFileSync(candidate, 'utf8');
          break;
        } catch {  }
      }
    } catch {
      content = null;
    }
    if (content === null) {
      throw new HttpError(404, `Vendor bundle "${lib}" not built yet — run: node scripts/build-visual-vendor.mjs`);
    }
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Cache-Control', 'private, max-age=86400');
    res.send(content);
  });

  router.post(
    '/workspaces',
    asyncRoute(async (req, res) => {
      const body = req.body as { path?: unknown; label?: unknown };
      if (typeof body?.path !== 'string' || !body.path.trim()) {
        throw new HttpError(400, 'A directory "path" is required.');
      }
      try {
        const workspace = addWorkspace(body.path, typeof body.label === 'string' ? body.label : undefined);
        res.status(201).json({ workspace });
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : 'Invalid workspace path.');
      }
    }),
  );

  router.delete(
    '/workspaces/:id',
    asyncRoute(async (req, res) => {
      if (!removeWorkspace(req.params.id)) {
        throw new HttpError(404, `Unknown workspace "${req.params.id}".`);
      }
      dropTree(req.params.id);
      res.json({ ok: true });
    }),
  );

  router.put(
    '/workspaces/active',
    asyncRoute(async (req, res) => {
      const body = req.body as { id?: unknown; sessionId?: unknown };
      if (typeof body?.id !== 'string' || !body.id) {
        throw new HttpError(400, 'A workspace "id" is required.');
      }
      // selection is global (legacy behavior, kept for scripts/debugging).
      const sessionId =
        typeof body?.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : undefined;
      try {
        const workspace = setActiveWorkspace(body.id, sessionId);
        res.json({ ok: true, activeId: workspace.id, workspace });
      } catch (error) {
        throw new HttpError(404, error instanceof Error ? error.message : 'Unknown workspace.');
      }
    }),
  );

  
  router.post(
    '/native-pick',
    asyncRoute(async (_req, res) => {
      const picked = await pickNativeFolder();
      res.json({ path: picked });
    }),
  );


  
  const treePayload = (workspaceId: string) => {
    const view = getTree(workspaceId);
    if (!view) return null;
    return {
      workspaceId,
      version: view.version,
      builtAt: view.builtAt,
      stats: view.stats,
      refreshing: view.refreshing,
      root: view.root,
    };
  };

  
  router.get('/tree', (req, res) => {
    const workspaceId = typeof req.query.workspaceId === 'string' ? req.query.workspaceId : '';
    const payload = workspaceId ? treePayload(workspaceId) : null;
    if (!payload) throw new HttpError(404, 'No tree for that workspace (unknown id or folder missing).');
    res.setHeader('Cache-Control', 'no-store');
    res.json(payload);
  });

  
  router.post(
    '/tree/:workspaceId/refresh',
    asyncRoute(async (req, res) => {
      await refreshTree(req.params.workspaceId);
      const payload = treePayload(req.params.workspaceId);
      if (!payload) throw new HttpError(404, 'No tree for that workspace.');
      res.json(payload);
    }),
  );

  router.get('/tree/:workspaceId/rules', (req, res) => {
    res.json({ rules: getRules(req.params.workspaceId) });
  });

  router.put(
    '/tree/:workspaceId/rules',
    asyncRoute(async (req, res) => {
      const body = req.body as { rules?: unknown };
      if (!getTree(req.params.workspaceId)) {
        throw new HttpError(404, 'No tree for that workspace (unknown id or folder missing).');
      }
      const applied = setRules(req.params.workspaceId, sanitizeTreeRules(body?.rules));
      res.json({ rules: applied });
    }),
  );
  
  router.get('/tree/events', (req, res) => {
    const workspaceId = typeof req.query.workspaceId === 'string' ? req.query.workspaceId : '';
    if (!workspaceId || !getTree(workspaceId)) {
      throw new HttpError(404, 'No tree for that workspace (unknown id or folder missing).');
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders?.();

    const write = (payload: unknown): void => {
      if (!res.writableEnded) res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };

    const current = getTree(workspaceId);
    write({
      type: 'tree_hello',
      workspaceId,
      version: current?.version ?? 0,
      refreshing: current?.refreshing === true,
    });

    const unsubscribe = subscribeTree(workspaceId, (event) => {
      write({ type: 'tree_delta', ...event });
    });
    const heartbeat = setInterval(() => {
      if (!res.writableEnded) res.write(': ping\n\n');
    }, 20000);

    const cleanup = (): void => {
      clearInterval(heartbeat);
      unsubscribe();
    };
    req.on('close', cleanup);
    res.on('error', cleanup);
  });

  
  router.post(
    '/harness-reload',
    asyncRoute(async (_req, res) => {
      const outcome = await harnessReloadNow();
      res.status(outcome.ok ? 200 : 409).json(outcome);
    }),
  );

  router.get(
    '/browse',
    asyncRoute(async (req, res) => {
      const raw = String(req.query.path ?? '').trim();

      if (!raw) {
        res.json({ path: null, parent: null, entries: listRoots() });
        return;
      }

      const resolved = path.resolve(raw);
      let stats;
      try {
        stats = statSync(resolved);
      } catch {
        throw new HttpError(400, `"${resolved}" does not exist.`);
      }
      if (!stats.isDirectory()) throw new HttpError(400, `"${resolved}" is not a directory.`);

      let entries: BrowseEntry[] = [];
      try {
        const dirents = readdirSync(resolved, { withFileTypes: true });
        for (const entry of dirents) {
          if (entries.length >= MAX_LISTED_ENTRIES) break;
          const full = path.join(resolved, entry.name);
          if (entry.isDirectory()) {
            entries.push({ name: entry.name, path: full, kind: 'dir', size: null });
          } else if (entry.isFile()) {
            entries.push({ name: entry.name, path: full, kind: 'file', size: null });
          }
        }
        for (const entry of entries) {
          try {
            const entryStats = statSync(entry.path);
            entry.mtimeMs = entryStats.mtimeMs;
            if (entry.kind === 'file') entry.size = entryStats.size;
          } catch {
          }
        }
      } catch (error) {
        throw new HttpError(
          400,
          `Cannot read "${resolved}": ${error instanceof Error ? error.message : 'permission denied'}`,
        );
      }

      const parent = path.dirname(resolved);
      res.json({
        path: resolved,
        parent: parent === resolved ? null : parent,
        entries,
      });
    }),
  );

  
  router.delete(
    '/permissions/grants',
    (_req, res) => {
      revokeAllGrants();
      res.json({ ok: true });
    },
  );

  
  router.post(
    '/call',
    asyncRoute(async (req, res) => {
      const body = req.body as { tool?: unknown; args?: unknown; sessionId?: unknown };
      if (typeof body?.tool !== 'string' || !body.tool.trim()) {
        throw new HttpError(400, 'A "tool" name is required.');
      }
      const callSessionId =
        typeof body?.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : undefined;
      // No-workspace agent mode: the debug call route no longer hard-requires
      const wireName = body.tool.startsWith('agent__') ? body.tool : `agent__${body.tool}`;
      if (!listAgentToolDefs().some((def) => def.wireName === wireName)) {
        throw new HttpError(400, `Unknown agent tool "${wireName}".`);
      }
      const args =
        body.args && typeof body.args === 'object' && !Array.isArray(body.args)
          ? (body.args as Record<string, unknown>)
          : {};
      res.json(
        await callAgentTool(wireName, args, callSessionId ? { sessionId: callSessionId } : {}),
      );
    }),
  );


  
  router.get('/permissions', (_req, res) => {
    res.json({ requests: listPendingPermissions() });
  });

  router.post(
    '/permissions/:id/decision',
    asyncRoute(async (req, res) => {
      const body = req.body as { approve?: unknown; remember?: unknown; reason?: unknown };
      if (typeof body?.approve !== 'boolean') {
        throw new HttpError(400, 'A boolean "approve" is required.');
      }
      const reason = typeof body.reason === 'string' ? body.reason.slice(0, 2000) : undefined;
      const applied = decidePermission(req.params.id, body.approve, body.remember === true, reason);
      if (!applied) {
        throw new HttpError(404, 'Unknown or already-decided permission request.');
      }
      res.json({ ok: true, granted: body.approve });
    }),
  );

  
  router.get('/tasks', (req, res) => {
    const sessionId = typeof req.query.sessionId === 'string' && req.query.sessionId.trim() ? req.query.sessionId.trim() : undefined;
    // This session's processes plus anything still running elsewhere — a dev
    // server from another chat keeps its port busy, so hiding it is a lie.
    res.json({ tasks: listBgTasks(sessionId, { includeOtherRunning: true }) });
  });

  
  router.post(
    '/tasks/:id/stop',
    asyncRoute(async (req, res) => {
      const body = req.body as { sessionId?: unknown } | undefined;
      const sessionId = typeof body?.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : undefined;
      // Resolves only after the whole process tree is dead, so the panel never
      // shows "stopped" while node.exe/vite still holds the port.
      const result = await stopBgTaskAsUser(req.params.id, sessionId);
      if (!result.ok) {
        throw new HttpError(404, result.error ?? 'Unknown task.');
      }
      res.json({ ok: true });
    }),
  );

  
  router.get('/gates', (_req, res) => {
    res.json({ requests: listPendingGates() });
  });

  router.post(
    '/gates/:id/decision',
    asyncRoute(async (req, res) => {
      const body = (req.body ?? {}) as { verdict?: unknown; reason?: unknown; updatedContract?: unknown; updatedContracts?: unknown };
      if (body.verdict !== 'accept' && body.verdict !== 'reject') {
        throw new HttpError(400, 'A "verdict" of "accept" or "reject" is required.');
      }
      const reason = typeof body.reason === 'string' ? body.reason : '';
      const result = decideGate(req.params.id, body.verdict, reason, body.updatedContract, body.updatedContracts);
      if (!result.ok) {
        throw new HttpError(result.status, result.error);
      }
      res.json({ ok: true, verdict: body.verdict });
    }),
  );


  
  router.get('/ask-user', (_req, res) => {
    res.json({ requests: listPendingQuestions() });
  });

  
  router.post('/ask-user/:id/extend', (req, res) => {
    const body = req.body as { ms?: unknown };
    const ms =
      typeof body?.ms === 'number' && Number.isFinite(body.ms)
        ? body.ms
        : 10 * 60 * 1000;
    res.json({ ok: extendQuestionTimeout(req.params.id, ms) });
  });

  router.post(
    '/ask-user/:id/answer',
    asyncRoute(async (req, res) => {
      const body = req.body as { answers?: unknown };
      if (!Array.isArray(body?.answers)) {
        throw new HttpError(400, 'An "answers" array is required (one entry per question, with { id, answer } or { id, skipped: true }).');
      }
      const applied = answerQuestions(req.params.id, body.answers);
      if (!applied) {
        throw new HttpError(404, 'Unknown or already-answered question batch.');
      }
      res.json({ ok: true });
    }),
  );


  router.get('/reviews', (req, res) => {
    const sessionId =
      typeof req.query.sessionId === 'string' && req.query.sessionId.trim()
        ? req.query.sessionId.trim()
        : undefined;
    res.json({ requests: listPendingReviews(sessionId) });
  });

  router.post(
    '/reviews/:id/decision',
    asyncRoute(async (req, res) => {
      const body = (req.body ?? {}) as { status?: unknown; verdict?: unknown; reason?: unknown };
      const rawStatus = body.status ?? body.verdict;
      const status =
        rawStatus === 'accepted' || rawStatus === 'accept'
          ? 'accepted'
          : rawStatus === 'declined' || rawStatus === 'decline' || rawStatus === 'reject'
            ? 'declined'
            : null;
      if (!status) {
        throw new HttpError(400, 'A "status" of "accepted" or "declined" is required.');
      }
      const reason = typeof body.reason === 'string' ? body.reason : '';
      const resolved = decideReviewUser(req.params.id, status, reason);
      if (!resolved) {
        throw new HttpError(404, 'Unknown or already-decided user review request.');
      }
      res.json({ ok: true, status, request: resolved });
    }),
  );


  router.get('/vault', (req, res) => {
    const session = typeof req.query.session === 'string' ? req.query.session : undefined;
    if (!session) throw new HttpError(400, 'A "session" query parameter is required.');
    const query = typeof req.query.q === 'string' ? req.query.q : undefined;
    res.json({ snapshots: listSnapshots(session, query) });
  });

  router.post(
    '/vault/restore',
    asyncRoute(async (req, res) => {
      const body = req.body as { session?: unknown; snapshotId?: unknown; to?: unknown };
      if (typeof body?.session !== 'string' || typeof body?.snapshotId !== 'string') {
        throw new HttpError(400, '"session" and "snapshotId" are required.');
      }
      try {
        res.json({ ok: true, result: restoreSnapshot(body.session, body.snapshotId, typeof body.to === 'string' ? body.to : undefined) });
      } catch (error) {
        throw new HttpError(404, error instanceof Error ? error.message : 'restore failed.');
      }
    }),
  );

  router.delete('/vault/:snapshotId', (req, res) => {
    const session = typeof req.query.session === 'string' ? req.query.session : undefined;
    if (!session) throw new HttpError(400, 'A "session" query parameter is required.');
    const purged = purgeSnapshot(session, req.params.snapshotId);
    if (!purged) throw new HttpError(404, 'Unknown snapshot for this session.');
    res.json({ ok: true });
  });

  
  router.post('/vault/remove-created', (req, res) => {
    const body = req.body as { session?: unknown; path?: unknown };
    if (typeof body?.session !== 'string' || typeof body?.path !== 'string') {
      throw new HttpError(400, '"session" and "path" are required.');
    }
    const workspace = getActiveWorkspace(body.session);
    if (!workspace) throw new HttpError(400, 'No active workspace for this session.');
    const absolute = path.resolve(workspace.path, body.path);
    if (!isInsideRoot(absolute, workspace.path)) {
      throw new HttpError(400, 'Path is outside the workspace root.');
    }
    if (!existsSync(absolute) || !statSync(absolute).isFile()) {
      throw new HttpError(404, 'No such file.');
    }
    const before = readFileSync(absolute, 'utf8');
    const snap = snapshotFile(body.session, absolute, 'remove-created');
    try {
      rmSync(absolute);
    } catch (error) {
      throw new HttpError(500, error instanceof Error ? error.message : 'delete failed.');
    }
    const rel = path.relative(workspace.path, absolute);
    res.json({
      ok: true,
      snapshotId: snap.entry?.id,
      diff: buildUnifiedDiff(before, '', rel),
      diffstat: diffStatFromOps(before, ''),
    });
  });


  router.get('/allowlist', (_req, res) => {
    res.json({ dirs: listAllowedDirs() });
  });


  router.get('/harness', (req, res) => {
    const session = typeof req.query.session === 'string' && req.query.session.trim()
      ? req.query.session.trim()
      : '__default__';
    res.json(getHarnessQueueSnapshot(session));
  });

  router.get('/harness/status', (req, res) => {
    const session = typeof req.query.session === 'string' && req.query.session.trim()
      ? req.query.session.trim()
      : '__default__';
    res.json(getHarnessQueueSnapshot(session));
  });

  router.get('/harness/state', (req, res) => {
    const session = typeof req.query.session === 'string' ? req.query.session.trim() : '';
    if (!session) throw new HttpError(400, 'A "session" query parameter is required.');
    res.json(getHarnessQueueSnapshot(session));
  });


  router.get('/harness/policy', (req, res) => {
    const session = typeof req.query.session === 'string' && req.query.session.trim()
      ? req.query.session.trim()
      : '__default__';
    res.json(getHarnessQueueSnapshot(session));
  });


  router.post(
    '/harness/policy',
    asyncRoute(async (req, res) => {
      const body = (req.body ?? {}) as { sessionId?: unknown; session?: unknown; mode?: unknown };
      const targetSession =
        (typeof body.sessionId === 'string' && body.sessionId.trim()) ||
        (typeof body.session === 'string' && body.session.trim()) ||
        '__default__';
      if (body.mode !== 'strict' && body.mode !== 'openfree') {
        throw new HttpError(400, '"mode" must be either "strict" or "openfree".');
      }
      const snapshot = setHarnessPolicyMode(targetSession, normalizeHarnessPolicyMode(body.mode));
      res.json({ ok: true, snapshot });
    }),
  );

  router.post(
    '/harness/read-only',
    asyncRoute(async (req, res) => {
      const body = (req.body ?? {}) as { sessionId?: unknown; session?: unknown; readOnly?: unknown };
      const targetSession =
        (typeof body.sessionId === 'string' && body.sessionId.trim()) ||
        (typeof body.session === 'string' && body.session.trim()) ||
        '';
      if (!targetSession) {
        throw new HttpError(400, 'A "sessionId" is required.');
      }
      if (typeof body.readOnly !== 'boolean') {
        throw new HttpError(400, 'A boolean "readOnly" is required.');
      }
      const snapshot = setSessionReadOnly(targetSession, body.readOnly);
      emitConversationHarnessEvent(targetSession, {
        id: `hcfg-ro-${Date.now().toString(36)}`,
        addonId: 'harness-config',
        level: body.readOnly ? 'warn' : 'info',
        text: body.readOnly
          ? 'Read-Only Mode enabled — all write/edit/terminal tools blocked at the harness layer.'
          : 'Read-Only Mode disabled — workspace tool access restored.',
        at: Date.now(),
        configMeta: {
          kind: 'read_only',
          title: body.readOnly ? 'Read-Only Mode ON' : 'Read-Only Mode OFF',
          nextValue: body.readOnly,
        },
      });
      res.json({ ok: true, snapshot });
    }),
  );

  router.post(
    '/harness/mute-output',
    asyncRoute(async (req, res) => {
      const body = (req.body ?? {}) as { sessionId?: unknown; session?: unknown; muteOutput?: unknown };
      const targetSession =
        (typeof body.sessionId === 'string' && body.sessionId.trim()) ||
        (typeof body.session === 'string' && body.session.trim()) ||
        '';
      if (!targetSession) {
        throw new HttpError(400, 'A "sessionId" is required.');
      }
      if (typeof body.muteOutput !== 'boolean') {
        throw new HttpError(400, 'A boolean "muteOutput" is required.');
      }
      const snapshot = setSessionMuteOutput(targetSession, body.muteOutput);
      patchConversationConfig(targetSession, {
        settings: { muteOutput: body.muteOutput },
      });
      emitConversationHarnessEvent(targetSession, {
        id: `hcfg-mute-${Date.now().toString(36)}`,
        addonId: 'harness-config',
        level: body.muteOutput ? 'warn' : 'info',
        text: body.muteOutput
          ? 'Mute Output enabled — text output muted, execution focused on tool calls.'
          : 'Mute Output disabled — text response channel restored.',
        at: Date.now(),
        configMeta: {
          kind: 'mute_output',
          title: body.muteOutput ? 'Mute Output ON' : 'Mute Output OFF',
          nextValue: body.muteOutput,
        },
      });
      res.json({ ok: true, snapshot });
    }),
  );

  router.get('/harness/shell', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(getShellConfigView(getGlobalShellKind()));
  });

  router.post(
    '/harness/shell',
    asyncRoute(async (req, res) => {
      const body = (req.body ?? {}) as { shell?: unknown };
      if (!isShellKind(body.shell)) {
        throw new HttpError(400, '"shell" must be "bash" or "powershell".');
      }
      const applied = setGlobalShellKind(body.shell);
      res.json({ ok: true, ...getShellConfigView(applied) });
    }),
  );

  router.get('/harness/auto-continue', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ config: getGlobalAutoContinueConfig() });
  });

  router.post(
    '/harness/auto-continue',
    asyncRoute(async (req, res) => {
      const body = (req.body ?? {}) as {
        enabled?: unknown;
        delaySeconds?: unknown;
        maxRetries?: unknown;
      };
      const patch: Partial<AutoContinueConfig> = {};
      if (body.enabled !== undefined) {
        if (typeof body.enabled !== 'boolean') {
          throw new HttpError(400, '"enabled" must be a boolean.');
        }
        patch.enabled = body.enabled;
      }
      if (body.delaySeconds !== undefined) {
        const delay = typeof body.delaySeconds === 'number' ? body.delaySeconds : Number(body.delaySeconds);
        if (
          !Number.isFinite(delay) ||
          delay < AUTO_CONTINUE_MIN_DELAY_SECONDS ||
          delay > AUTO_CONTINUE_MAX_DELAY_SECONDS
        ) {
          throw new HttpError(
            400,
            `"delaySeconds" must be a finite number between ${AUTO_CONTINUE_MIN_DELAY_SECONDS} and ${AUTO_CONTINUE_MAX_DELAY_SECONDS}.`,
          );
        }
        patch.delaySeconds = delay;
      }
      if (body.maxRetries !== undefined) {
        const retries = typeof body.maxRetries === 'number' ? body.maxRetries : Number(body.maxRetries);
        if (
          !Number.isFinite(retries) ||
          !Number.isInteger(retries) ||
          retries < AUTO_CONTINUE_MIN_MAX_RETRIES ||
          retries > AUTO_CONTINUE_MAX_MAX_RETRIES
        ) {
          throw new HttpError(
            400,
            `"maxRetries" must be an integer between ${AUTO_CONTINUE_MIN_MAX_RETRIES} and ${AUTO_CONTINUE_MAX_MAX_RETRIES}.`,
          );
        }
        patch.maxRetries = retries;
      }
      const config = setGlobalAutoContinueConfig(patch);
      res.json({ ok: true, config });
    }),
  );

  router.get('/harness/gate-auto-decision', (_req, res) => {
    const bucket = getAutoDecisionBucket();
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      mode: getGlobalGateAutoDecision(),
      bucket,
      entries: resolveAutoDecisionBucketEntries(bucket),
    });
  });

  router.post(
    '/harness/gate-auto-decision',
    asyncRoute(async (req, res) => {
      const body = (req.body ?? {}) as { sessionId?: unknown; session?: unknown; mode?: unknown; global?: unknown };
      if (body.mode !== 'off' && body.mode !== 'accept' && body.mode !== 'reject') {
        throw new HttpError(400, '"mode" must be "off", "accept", or "reject".');
      }
      const mode = normalizeGateAutoDecision(body.mode);
      const targetSession =
        (typeof body.sessionId === 'string' && body.sessionId.trim()) ||
        (typeof body.session === 'string' && body.session.trim()) ||
        '';
      if (body.global === true || !targetSession) {
        const applied = setGlobalGateAutoDecision(mode);
        res.json({ ok: true, mode: applied, snapshot: getHarnessQueueSnapshot('__default__') });
        return;
      }
      const snapshot = setSessionGateAutoDecision(targetSession, mode);
      patchConversationConfig(targetSession, {
        settings: { gateAutoDecision: mode },
      });
      res.json({ ok: true, mode, snapshot });
    }),
  );

  router.get('/harness/auto-decision-bucket', (_req, res) => {
    const bucket = getAutoDecisionBucket();
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      mode: getGlobalGateAutoDecision(),
      bucket,
      entries: resolveAutoDecisionBucketEntries(bucket),
    });
  });

  router.post(
    '/harness/auto-decision-bucket',
    asyncRoute(async (req, res) => {
      const body = (req.body ?? {}) as { panelId?: unknown; mode?: unknown; bucket?: unknown };
      let nextBucket;
      if (body.bucket !== undefined) {
        try {
          nextBucket = setAutoDecisionBucket(body.bucket);
        } catch (error) {
          throw new HttpError(400, error instanceof Error ? error.message : 'Invalid auto-decision bucket.');
        }
      } else {
        if (!isAutoDecisionPanelId(body.panelId)) {
          throw new HttpError(400, `Unknown Auto-Decision panel "${String(body.panelId ?? '')}".`);
        }
        if (!isAutoDecisionMode(body.mode)) {
          throw new HttpError(400, '"mode" must be "off", "accept", or "reject".');
        }
        nextBucket = setAutoDecisionBucketPanel(body.panelId, body.mode);
      }
      res.json({
        ok: true,
        mode: getGlobalGateAutoDecision(),
        bucket: nextBucket,
        entries: resolveAutoDecisionBucketEntries(nextBucket),
      });
    }),
  );

  const toolsBucketEntries = (): Array<{ wireName: string; description: string }> => [
    ...listAgentToolDefs().map((def) => ({ wireName: def.wireName, description: def.description })),
    {
      wireName: 'agent__harness_choice',
      description: 'Resolve frozen output (apologize or continue).',
    },
  ];

  router.get('/tools-bucket', (req, res) => {
    const session =
      typeof req.query.session === 'string' && req.query.session.trim()
        ? req.query.session.trim()
        : typeof req.query.sessionId === 'string' && req.query.sessionId.trim()
          ? req.query.sessionId.trim()
          : '';
    if (!session) {
      throw new HttpError(400, 'A "session" query parameter is required.');
    }
    const disabledSet = new Set(getDisabledTools(session));
    const seen = new Set<string>();
    const tools = toolsBucketEntries()
      .filter((def) => {
        if (seen.has(def.wireName)) return false;
        seen.add(def.wireName);
        return true;
      })
      .map((def) => ({
        wireName: def.wireName,
        name: def.wireName.replace(/^agent__/, ''),
        description: def.description,
        enabled: !disabledSet.has(def.wireName),
      }));
    res.setHeader('Cache-Control', 'no-store');
    res.json({ sessionId: session, disabledTools: [...disabledSet].sort(), tools });
  });

  router.post(
    '/harness/probation',
    asyncRoute(async (req, res) => {
      const body = (req.body ?? {}) as {
        sessionId?: unknown;
        session?: unknown;
        enabled?: unknown;
        level?: unknown;
        outputFrozen?: unknown;
        evadeAt?: unknown;
        continueCount?: unknown;
        continueSeized?: unknown;
      };
      const targetSession =
        (typeof body.sessionId === 'string' && body.sessionId.trim()) ||
        (typeof body.session === 'string' && body.session.trim()) ||
        '';
      if (!targetSession) {
        throw new HttpError(400, 'A "sessionId" is required.');
      }
      const patch: Record<string, unknown> = {};
      if (typeof body.enabled === 'boolean') patch.enabled = body.enabled;
      if (body.level !== undefined) patch.level = normalizeProbationLevel(body.level);
      if (typeof body.outputFrozen === 'boolean') patch.outputFrozen = body.outputFrozen;
      if (typeof body.evadeAt === 'number' || body.evadeAt === null) patch.evadeAt = body.evadeAt;
      if (typeof body.continueCount === 'number') patch.continueCount = body.continueCount;
      if (typeof body.continueSeized === 'boolean') patch.continueSeized = body.continueSeized;

      const { snapshot, state, prev, changed } = setSessionProbation(targetSession, patch);
      patchConversationConfig(targetSession, {
        settings: { probation: { enabled: state.enabled } },
        hasTrust: true,
        trust: {
          level: state.level,
          outputFrozen: state.outputFrozen,
          ...(state.evadeAt !== undefined ? { evadeAt: state.evadeAt } : {}),
          ...(state.continueCount !== undefined ? { continueCount: state.continueCount } : {}),
          ...(state.continueSeized !== undefined ? { continueSeized: state.continueSeized } : {}),
        },
      });
      if (changed) {
        broadcastConversationEvent(targetSession, {
          type: 'probation_state',
          sessionId: targetSession,
          probation: state,
        });
        emitConversationHarnessEvent(targetSession, buildProbationConfigEvent(state, prev));
      }
      res.json({ ok: true, probation: state, snapshot });
    }),
  );

  router.post(
    '/harness/enforcement',
    asyncRoute(async (req, res) => {
      const body = (req.body ?? {}) as {
        sessionId?: unknown;
        session?: unknown;
        level?: unknown;
        mode?: unknown;
        message?: unknown;
      };
      const targetSession =
        (typeof body.sessionId === 'string' && body.sessionId.trim()) ||
        (typeof body.session === 'string' && body.session.trim()) ||
        '';
      if (!targetSession) {
        throw new HttpError(400, 'A "sessionId" is required.');
      }
      if (typeof body.level !== 'number' || !Number.isFinite(body.level)) {
        throw new HttpError(400, 'A numeric enforcement "level" (0..5) is required.');
      }
      const level = normalizeEnforcementLevel(body.level);
      const mode: 'manual' | 'auto' = body.mode === 'auto' ? 'auto' : 'manual';
      const message = typeof body.message === 'string' ? body.message : '';

      const { snapshot, state, prev, changed } = setSessionEnforcement(targetSession, {
        level,
        mode,
        message,
      });
      patchConversationConfig(targetSession, {
        settings: {
          enforcement: state,
          lockdown: {
            active: state.level >= 4,
            message: state.level >= 4 ? state.message : '',
          },
        },
      });
      if (changed) {
        broadcastConversationEvent(targetSession, {
          type: 'enforcement_state',
          sessionId: targetSession,
          enforcement: state,
        });
        emitConversationHarnessEvent(targetSession, buildEnforcementConfigEvent(state, prev));
      }
      res.json({ ok: true, enforcement: state, snapshot });
    }),
  );

  router.post(
    '/tools-bucket',
    asyncRoute(async (req, res) => {
      const body = (req.body ?? {}) as {
        sessionId?: unknown;
        session?: unknown;
        wireName?: unknown;
        tool?: unknown;
        enabled?: unknown;
        updates?: unknown;
      };
      const targetSession =
        (typeof body.sessionId === 'string' && body.sessionId.trim()) ||
        (typeof body.session === 'string' && body.session.trim()) ||
        '';
      if (!targetSession) {
        throw new HttpError(400, 'A "sessionId" is required.');
      }

      const knownWireNames = new Set(toolsBucketEntries().map((def) => def.wireName));
      const normalizedUpdates: Array<{ wireName: string; enabled: boolean }> = [];

      if (Array.isArray(body.updates)) {
        if (body.updates.length === 0) {
          throw new HttpError(400, '"updates" array must not be empty.');
        }
        for (const item of body.updates) {
          const entry = (item ?? {}) as { wireName?: unknown; tool?: unknown; enabled?: unknown };
          const raw =
            typeof entry.wireName === 'string' && entry.wireName.trim()
              ? entry.wireName
              : typeof entry.tool === 'string' && entry.tool.trim()
                ? entry.tool
                : '';
          const wireName = normalizeToolWireName(raw);
          if (!wireName) {
            throw new HttpError(400, 'Each item in "updates" requires a "wireName".');
          }
          if (!knownWireNames.has(wireName)) {
            throw new HttpError(400, `Unknown harness tool "${wireName}".`);
          }
          if (typeof entry.enabled !== 'boolean') {
            throw new HttpError(400, `A boolean "enabled" is required for "${wireName}".`);
          }
          normalizedUpdates.push({ wireName, enabled: entry.enabled });
        }
      } else {
        const rawTool =
          typeof body.wireName === 'string' && body.wireName.trim()
            ? body.wireName
            : typeof body.tool === 'string' && body.tool.trim()
              ? body.tool
              : '';
        const wireName = normalizeToolWireName(rawTool);
        if (!wireName) {
          throw new HttpError(400, 'A "wireName" is required.');
        }
        if (!knownWireNames.has(wireName)) {
          throw new HttpError(400, `Unknown harness tool "${wireName}".`);
        }
        if (typeof body.enabled !== 'boolean') {
          throw new HttpError(400, 'A boolean "enabled" is required.');
        }
        normalizedUpdates.push({ wireName, enabled: body.enabled });
      }

      const { snapshot, seized, restored } = setSessionToolsEnabledBulk(
        targetSession,
        normalizedUpdates,
      );
      broadcastConversationEvent(targetSession, {
        type: 'tools_bucket_state',
        sessionId: targetSession,
        disabledTools: snapshot.disabledTools,
        ...(seized.length > 0 ? { seizedTools: seized } : {}),
        ...(restored.length > 0 ? { restoredTools: restored } : {}),
      });
      if (seized.length > 0 || restored.length > 0) {
        const shortNames = (list: string[]) => list.map((w) => w.replace(/^agent__/, ''));
        const seizedShort = shortNames(seized);
        const restoredShort = shortNames(restored);
        const parts: string[] = [];
        if (seizedShort.length > 0) {
          parts.push(
            seizedShort.length <= 4
              ? `Seized: ${seizedShort.join(', ')}`
              : `Seized ${seizedShort.length} tools (${seizedShort.slice(0, 3).join(', ')}, +${seizedShort.length - 3})`,
          );
        }
        if (restoredShort.length > 0) {
          parts.push(
            restoredShort.length <= 4
              ? `Restored: ${restoredShort.join(', ')}`
              : `Restored ${restoredShort.length} tools (${restoredShort.slice(0, 3).join(', ')}, +${restoredShort.length - 3})`,
          );
        }
        const summary = `${parts.join(' · ')} (enforced purely at the harness layer; provider catalog & KV-cache remain intact).`;
        const title =
          seizedShort.length > 0 && restoredShort.length > 0
            ? `Tools Bucket · ${seizedShort.length} seized, ${restoredShort.length} restored`
            : seizedShort.length > 0
              ? seizedShort.length === 1
                ? `Tool Seized · ${seizedShort[0]}`
                : `${seizedShort.length} Tools Seized`
              : restoredShort.length === 1
                ? `Tool Restored · ${restoredShort[0]}`
                : `${restoredShort.length} Tools Restored`;
        emitConversationHarnessEvent(targetSession, {
          id: `hcfg-tb-${Date.now().toString(36)}`,
          addonId: 'harness-config',
          level: seized.length > 0 ? 'warn' : 'info',
          text: summary,
          at: Date.now(),
          configMeta: {
            kind: 'tools_bucket',
            title,
            summary,
            ...(seizedShort.length > 0 ? { seizedTools: seizedShort } : {}),
            ...(restoredShort.length > 0 ? { restoredTools: restoredShort } : {}),
          },
        });
        if (isSessionRunning(targetSession)) {
          const noticeLines = [
            '[HARNESS LIVE NOTICE — TOOLS BUCKET UPDATED MID-RUN]',
            ...(seized.length > 0
              ? [`SEIZED (immediately blocked at harness layer — do NOT call): ${seized.join(', ')}`]
              : []),
            ...(restored.length > 0
              ? [`RESTORED (available to call again): ${restored.join(', ')}`]
              : []),
            'Blocking is enforced purely at the harness layer so the provider tool catalog & KV-cache remain intact.',
          ];
          enqueueSessionLiveNotice(targetSession, {
            id: 'tools-bucket-live',
            title: 'Context injection · Tools Bucket updated (LIVE)',
            content: noticeLines.join('\n'),
          });
        }
      }
      const single = !Array.isArray(body.updates) ? normalizedUpdates[0] : undefined;
      res.json({
        ok: true,
        sessionId: targetSession,
        ...(single ? { wireName: single.wireName, enabled: single.enabled } : {}),
        seizedTools: seized,
        restoredTools: restored,
        disabledTools: snapshot.disabledTools,
      });
    }),
  );

  const requireShellListSession = (rawA: unknown, rawB?: unknown): string => {
    const id =
      (typeof rawA === 'string' && rawA.trim()) ||
      (typeof rawB === 'string' && rawB.trim()) ||
      '';
    if (!id || id === '__default__') {
      throw new HttpError(400, 'A valid conversation "sessionId" is required for Shell List.');
    }
    return id;
  };

  const broadcastShellListUpdate = (
    targetSession: string,
    annotated: ReturnType<typeof annotateShellListDanger>,
    meta: { title: string; summary: string; level: 'info' | 'warn'; prevValue?: string; nextValue?: string },
  ): void => {
    broadcastConversationEvent(targetSession, {
      type: 'shell_list_state',
      sessionId: targetSession,
      shellList: annotated,
    });
    emitConversationHarnessEvent(targetSession, {
      id: `hcfg-shl-${Date.now().toString(36)}`,
      addonId: 'harness-config',
      level: meta.level,
      text: meta.summary,
      at: Date.now(),
      configMeta: {
        kind: 'shell_list',
        title: meta.title,
        summary: meta.summary,
        ...(meta.prevValue !== undefined ? { prevValue: meta.prevValue } : {}),
        ...(meta.nextValue !== undefined ? { nextValue: meta.nextValue } : {}),
      },
    });
    if (isSessionRunning(targetSession)) {
      const activeCommands = annotated.entries.filter((e) => e.enabled).map((e) => e.command);
      const noticeLines = annotated.enabled
        ? [
            '[HARNESS LIVE NOTICE — SHELL LIST UPDATED MID-RUN]',
            activeCommands.length > 0
              ? `Shell List is ACTIVE for this session. Allowed command prefixes: ${activeCommands.map((c) => `\`${c}\``).join(', ')}.`
              : 'Shell List is ACTIVE with 0 enabled commands — all shell execution is blocked.',
            'Only single commands matching an allowed prefix are permitted (no chaining, pipes, redirects, or subshells). dangerousCommands.ts guards remain active.',
          ]
        : [
            '[HARNESS LIVE NOTICE — SHELL LIST DISABLED MID-RUN]',
            'Shell List allowlist restriction has been turned OFF for this session. Standard terminal and dangerousCommands.ts policies apply.',
          ];
      enqueueSessionLiveNotice(targetSession, {
        id: 'shell-list-live',
        title: 'Context injection · Shell List updated (LIVE)',
        content: noticeLines.join('\n'),
      });
    }
  };

  router.get('/shell-list', (req, res) => {
    const targetSession = requireShellListSession(req.query.session, req.query.sessionId);
    const config = annotateShellListDanger(getSessionShellList(targetSession));
    res.setHeader('Cache-Control', 'no-store');
    res.json({ sessionId: targetSession, config });
  });

  router.put(
    '/shell-list',
    asyncRoute(async (req, res) => {
      const body = (req.body ?? {}) as {
        sessionId?: unknown;
        session?: unknown;
        enabled?: unknown;
        clearEntries?: unknown;
      };
      const targetSession = requireShellListSession(body.sessionId, body.session);
      let changed = false;
      let title = 'Shell List updated';
      let summary = '';
      let level: 'info' | 'warn' = 'info';
      let prevValue: string | undefined;
      let nextValue: string | undefined;

      if (body.clearEntries === true) {
        const resClear = clearSessionShellListEntries(targetSession);
        if (resClear.clearedCount > 0) {
          changed = true;
          title = `Shell List · Cleared ${resClear.clearedCount} command${resClear.clearedCount === 1 ? '' : 's'}`;
          summary = `Cleared ${resClear.clearedCount} allowed shell command${resClear.clearedCount === 1 ? '' : 's'} for this session.`;
          level = resClear.config.enabled ? 'warn' : 'info';
        }
      }

      if (body.enabled !== undefined) {
        if (typeof body.enabled !== 'boolean') {
          throw new HttpError(400, '"enabled" must be a boolean.');
        }
        const resToggle = setSessionShellListEnabled(targetSession, body.enabled);
        if (resToggle.changed) {
          changed = true;
          const activeCount = resToggle.config.entries.filter((e) => e.enabled).length;
          prevValue = resToggle.prevEnabled ? 'ON' : 'OFF';
          nextValue = resToggle.config.enabled ? 'ON' : 'OFF';
          title = resToggle.config.enabled ? 'Shell List ON' : 'Shell List OFF';
          summary = resToggle.config.enabled
            ? activeCount > 0
              ? `Shell List enabled for this session (${activeCount} allowed command prefix${activeCount === 1 ? '' : 'es'}; chaining/redirects blocked, dangerousCommands.ts stays active).`
              : 'Shell List enabled for this session with 0 allowed commands — all shell commands will be rejected until you add rules.'
            : 'Shell List disabled for this session; standard terminal & dangerousCommands.ts policies apply.';
          level = resToggle.config.enabled ? 'warn' : 'info';
        }
      }

      const annotated = annotateShellListDanger(getSessionShellList(targetSession));
      if (changed) {
        broadcastShellListUpdate(targetSession, annotated, { title, summary, level, prevValue, nextValue });
      }
      res.json({ ok: true, sessionId: targetSession, config: annotated });
    }),
  );

  router.post(
    '/shell-list/entries',
    asyncRoute(async (req, res) => {
      const body = (req.body ?? {}) as { sessionId?: unknown; session?: unknown; command?: unknown };
      const targetSession = requireShellListSession(body.sessionId, body.session);
      const rawCommand = typeof body.command === 'string' ? body.command : '';
      try {
        const result = addSessionShellListEntry(targetSession, rawCommand);
        const annotated = annotateShellListDanger(result.config);
        const added = annotated.entries.find((item) => item.id === result.entry.id) ?? result.entry;
        broadcastShellListUpdate(targetSession, annotated, {
          title: `Shell List · Added ${added.command}`,
          summary: `Added \`${added.command}\` to this session's Shell List${annotated.enabled ? ' (enforced live)' : ' (currently paused)'}.`,
          level: 'info',
        });
        res.status(201).json({ ok: true, sessionId: targetSession, entry: added, config: annotated });
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : 'Invalid shell command rule.');
      }
    }),
  );

  router.patch(
    '/shell-list/entries/:id',
    asyncRoute(async (req, res) => {
      const body = (req.body ?? {}) as {
        sessionId?: unknown;
        session?: unknown;
        command?: unknown;
        enabled?: unknown;
      };
      const targetSession = requireShellListSession(body.sessionId, body.session);
      const patch: { command?: string; enabled?: boolean } = {};
      if (typeof body.command === 'string') patch.command = body.command;
      if (typeof body.enabled === 'boolean') patch.enabled = body.enabled;
      try {
        const result = updateSessionShellListEntry(targetSession, req.params.id, patch);
        if (!result.updated || !result.entry) {
          throw new HttpError(404, `Unknown Shell List entry "${req.params.id}".`);
        }
        const annotated = annotateShellListDanger(result.config);
        const updated = annotated.entries.find((item) => item.id === result.entry!.id) ?? result.entry;
        broadcastShellListUpdate(targetSession, annotated, {
          title: `Shell List · ${updated.enabled ? 'Updated' : 'Paused'} ${updated.command}`,
          summary: `Rule \`${updated.command}\` is now ${updated.enabled ? 'enabled' : 'disabled'} in this session's Shell List.`,
          level: updated.enabled ? 'info' : 'warn',
        });
        res.json({ ok: true, sessionId: targetSession, entry: updated, config: annotated });
      } catch (error) {
        if (error instanceof HttpError) throw error;
        throw new HttpError(400, error instanceof Error ? error.message : 'Invalid shell list update.');
      }
    }),
  );

  router.delete(
    '/shell-list/entries/:id',
    asyncRoute(async (req, res) => {
      const targetSession = requireShellListSession(req.query.session, req.query.sessionId);
      const result = removeSessionShellListEntry(targetSession, req.params.id);
      if (!result.removed || !result.entry) {
        throw new HttpError(404, `Unknown Shell List entry "${req.params.id}".`);
      }
      const annotated = annotateShellListDanger(result.config);
      broadcastShellListUpdate(targetSession, annotated, {
        title: `Shell List · Removed ${result.entry.command}`,
        summary: `Removed \`${result.entry.command}\` from this session's Shell List.`,
        level: annotated.enabled ? 'warn' : 'info',
      });
      res.json({ ok: true, sessionId: targetSession, config: annotated });
    }),
  );

  router.get('/reasoning-recon', (req, res) => {
    const session = typeof req.query.session === 'string' ? req.query.session.trim() : '';
    if (!session) throw new HttpError(400, 'A "session" query parameter is required.');
    res.setHeader('Cache-Control', 'no-store');
    res.json(readReasoningRecon(session));
  });

  router.get('/classifier', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ config: getClassifierConfig() });
  });

  router.put(
    '/classifier',
    asyncRoute(async (req, res) => {
      const body = (req.body ?? {}) as {
        enabled?: unknown;
        feedbackMessage?: unknown;
        words?: unknown;
      };
      const patch: Partial<ReturnType<typeof getClassifierConfig>> = {};
      if (typeof body.enabled === 'boolean') patch.enabled = body.enabled;
      if (typeof body.feedbackMessage === 'string') patch.feedbackMessage = body.feedbackMessage;
      if (Array.isArray(body.words)) patch.words = body.words as ReturnType<typeof getClassifierConfig>['words'];
      const config = saveClassifierConfig(patch);
      res.json({ ok: true, config });
    }),
  );

  router.post(
    '/classifier/words',
    asyncRoute(async (req, res) => {
      const body = (req.body ?? {}) as { phrase?: unknown; word?: unknown };
      const raw =
        typeof body.phrase === 'string'
          ? body.phrase
          : typeof body.word === 'string'
            ? body.word
            : '';
      try {
        const result = addClassifierWord(raw);
        res.status(201).json({ ok: true, ...result });
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : 'Invalid word.');
      }
    }),
  );

  router.patch(
    '/classifier/words/:id',
    asyncRoute(async (req, res) => {
      const body = (req.body ?? {}) as { phrase?: unknown; enabled?: unknown };
      const patch: { phrase?: string; enabled?: boolean } = {};
      if (typeof body.phrase === 'string') patch.phrase = body.phrase;
      if (typeof body.enabled === 'boolean') patch.enabled = body.enabled;
      try {
        const result = updateClassifierWord(req.params.id, patch);
        if (!result.updated) {
          throw new HttpError(404, `Unknown classifier word "${req.params.id}".`);
        }
        res.json({ ok: true, config: result.config });
      } catch (error) {
        if (error instanceof HttpError) throw error;
        throw new HttpError(400, error instanceof Error ? error.message : 'Invalid word update.');
      }
    }),
  );

  router.delete(
    '/classifier/words/:id',
    asyncRoute(async (req, res) => {
      const result = removeClassifierWord(req.params.id);
      if (!result.removed) {
        throw new HttpError(404, `Unknown classifier word "${req.params.id}".`);
      }
      res.json({ ok: true, config: result.config });
    }),
  );



  router.post(
    '/allowlist',
    asyncRoute(async (req, res) => {
      const body = req.body as { path?: unknown };
      if (typeof body?.path !== 'string' || !body.path.trim()) {
        throw new HttpError(400, 'A "path" is required.');
      }
      try {
        res.json({ dirs: addAllowedDir(body.path) });
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : 'Could not add the folder.');
      }
    }),
  );

  router.delete('/allowlist', (req, res) => {
    const target = typeof req.query.path === 'string' ? req.query.path : '';
    if (!target) throw new HttpError(400, 'A "path" query parameter is required.');
    res.json({ dirs: removeAllowedDir(target) });
  });


  router.get('/audit', (req, res) => {
    const session = typeof req.query.session === 'string' ? req.query.session : '';
    if (!session) throw new HttpError(400, 'A "session" query parameter is required.');
    const limit = Math.min(Math.max(Number(req.query.limit) || 200, 1), 1000);
    res.json({ entries: readAudit(session, limit) });
  });

  // Live preview support (read-only): raw serves a workspace file with its
  // mime type; preview serves an HTML file with a <base> injected so its

  const MIME: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.htm': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.ico': 'image/x-icon',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.txt': 'text/plain; charset=utf-8',
    '.md': 'text/markdown; charset=utf-8',
  };

  
  function previewSessionId(req: { query: Record<string, unknown> }): string | undefined {
    const raw = req.query.sessionId;
    return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
  }

  
  function resolvePreviewPath(relative: string, sessionId?: string): string {
    const workspace = getActiveWorkspace(sessionId);
    if (!workspace) throw new HttpError(400, 'No active agent workspace.');
    const absolute = path.resolve(workspace.path, relative.trim().replace(/^\/+/, ''));
    if (!isInsideRoot(absolute, workspace.path)) throw new HttpError(403, 'Path escapes the workspace.');
    return absolute;
  }

  router.get(/\/raw\/(.*)/, (req, res) => {
    const relative = String(req.params[0] ?? '');
    const absolute = resolvePreviewPath(relative, previewSessionId(req));
    let stats;
    try {
      stats = statSync(absolute);
    } catch {
      throw new HttpError(404, 'No such file.');
    }
    if (!stats.isFile()) throw new HttpError(400, 'Not a file.');
    const mime = MIME[path.extname(absolute).toLowerCase()] ?? 'application/octet-stream';
    res.setHeader('Content-Type', mime);
    res.setHeader('Cache-Control', 'no-store');
    res.send(readFileSync(absolute));
  });

  router.get('/preview', (req, res) => {
    const relative = typeof req.query.path === 'string' ? req.query.path : '';
    const absolute = resolvePreviewPath(relative, previewSessionId(req));
    let html: string;
    try {
      html = readFileSync(absolute, 'utf8');
    } catch {
      throw new HttpError(404, 'No such file.');
    }
    const dirRelative = path.relative(
      getActiveWorkspace(previewSessionId(req))!.path,
      path.dirname(absolute),
    ).split(path.sep).join('/');
    const baseHref = `/api/agent/raw/${dirRelative ? `${encodeURIComponent(dirRelative).replace(/%2F/gi, '/')}/` : ''}`;
    const injected = /<head[^>]*>/i.test(html)
      ? html.replace(/<head[^>]*>/i, (match) => `${match}\n<base href="${baseHref}">`)
      : `<base href="${baseHref}">\n${html}`;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(injected);
  });

  return router;
}
