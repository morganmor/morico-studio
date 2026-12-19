import { create } from 'zustand';

import { makeNotice, reduceNotices, type MessageId, type MessageTone, type NoticeEntry } from '../lib/messageCatalog';
import { keepLocalFullBody } from './syncMerge';
import type {
  AgentPermissionRequest,
  AskAnswer,
  AskUserRequest,
  OperatorGateRequest,
  ReviewUserHistoryEntry,
  ReviewUserRequest,
  RightPanelMode,
  AgentWorkspaceInfo,
  Accent,
  AutoContinueConfig,
  AutoContinuePendingState,
  ChatSettings,
  Conversation,
  ConversationCompaction,
  ConversationMetaPatch,
  ConversationSummary,
  CustomAccentColor,
  Density,
  FontFamily,
  GateAutoDecisionMode,
  Goal,
  ImageSession,
  ImageSessionItem,
  ImageSizeMode,
  LiveContextTelemetry,
  ModelMeta,
  ProviderPublic,
  ShellKind,
  Todo,
  TreeDelta,
  TreeIgnoreRules,
  TreeNodeInfo,
  TreeViewInfo,
  ThemeMode,
  Turn,
  TurnPatch,
  TurnSegment,
  ViewId,
  WallpaperAsset,
  WallpaperSettings,
} from '../types';
import { transitionAppearance } from '../lib/appearance';
import {
  clearLegacyConversations,
  DEFAULT_WALLPAPER_SETTINGS,
  normalizeWallpaperSettings,
  readLegacyConversations,
  storage,
  uid,
} from '../lib/storage';
import {
  abortCompaction,
  allCoveredTurnIds,
  formatAllCheckpointsSummary,
  formatCumulativeSummary,
  getCompactionCheckpoints,
  stripReasoning,
} from '../lib/compaction';
import { lookupModelMeta } from '../lib/modelMeta';
import { resolveForProvider, type ResolvedModelCapability } from '../lib/modelCapability';
import { setWebAccessRemote } from '../lib/api';
import { isGhostTurn, withSegmentIds } from '../lib/turns';
import {
  beaconPatchConversationConfig,
  beaconSyncConversations,
  deleteConversationToolCallApi,
  deleteWallpaperImage,
  type DeleteToolCallFallbackMeta,
  fetchConversationDetail,
  fetchConversationSummaries,
  fetchWallpaperMeta,
  getLastConfigPatchFailureDetail,
  getLastSyncFailureDetail,
  patchConversationConfig,
  recomputeConversationContextApi,
  syncConversations,
  trimConversationReasoningApi,
  uploadWallpaperImage,
  uploadWallpaperVariant,
  type ConversationConfigPatchPayload,
} from '../lib/api';
import {
  generateWallpaperVariants,
  wallpaperVariantSyncMode,
  type GeneratedWallpaperVariant,
} from '../lib/wallpaperProcessor';

const WALLPAPER_CACHE_KEY = 'moriko.boot.wallpaper.v2';
const WALLPAPER_MAX_BYTES = 25 * 1024 * 1024;
const WALLPAPER_ALLOWED_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/avif',
  'image/bmp',
]);
const WALLPAPER_ALLOWED_EXT_RE = /\.(png|jpe?g|webp|gif|avif|bmp)$/i;

let wallpaperSyncInFlightKey: string | null = null;
let wallpaperBlurDebounceTimer: ReturnType<typeof setTimeout> | null = null;

function readCachedWallpaperAsset(): WallpaperAsset | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = localStorage.getItem(WALLPAPER_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<WallpaperAsset> | null;
    const displaySharpUrl = parsed?.variants?.['display-sharp']?.url;
    if (
      parsed &&
      typeof parsed.id === 'string' &&
      typeof parsed.url === 'string' &&
      parsed.url.startsWith('/api/appearance/wallpaper/image/') &&
      typeof displaySharpUrl === 'string' &&
      displaySharpUrl.startsWith('/api/appearance/wallpaper/variant/')
    ) {
      return parsed as WallpaperAsset;
    }
  } catch {
  }
  return null;
}

function writeCachedWallpaperAsset(asset: WallpaperAsset | null): void {
  if (typeof window === 'undefined') return;
  try {
    if (asset && asset.variants?.['display-sharp']?.url) {
      localStorage.setItem(WALLPAPER_CACHE_KEY, JSON.stringify(asset));
    } else {
      localStorage.removeItem(WALLPAPER_CACHE_KEY);
    }
  } catch {
  }
}

async function persistWallpaperVariants(
  id: string,
  variants: GeneratedWallpaperVariant[],
): Promise<WallpaperAsset> {
  const responses = await Promise.all(
    variants.map((entry) =>
      uploadWallpaperVariant(id, entry.name, entry.blob, {
        width: entry.width,
        height: entry.height,
        blurRadius: entry.blurRadius,
        pipelineVersion: entry.pipelineVersion,
      }),
    ),
  );
  const latest = responses[responses.length - 1];
  const mergedVariants: NonNullable<WallpaperAsset['variants']> = {
    ...(latest.variants ?? {}),
  };
  for (const resp of responses) {
    if (!resp.variants) continue;
    for (const [key, info] of Object.entries(resp.variants)) {
      if (info) mergedVariants[key as keyof NonNullable<WallpaperAsset['variants']>] = info;
    }
  }
  return { ...latest, variants: mergedVariants };
}

async function probeImageDimensions(file: File): Promise<{ width: number; height: number } | undefined> {
  if (typeof window === 'undefined') return undefined;
  try {
    if (typeof createImageBitmap === 'function') {
      const bitmap = await createImageBitmap(file);
      const dims = { width: bitmap.width, height: bitmap.height };
      bitmap.close();
      if (dims.width > 0 && dims.height > 0) return dims;
    }
  } catch {
  }
  return new Promise((resolve) => {
    const objectUrl = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const dims =
        img.naturalWidth > 0 && img.naturalHeight > 0
          ? { width: img.naturalWidth, height: img.naturalHeight }
          : undefined;
      URL.revokeObjectURL(objectUrl);
      resolve(dims);
    };
    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      resolve(undefined);
    };
    img.src = objectUrl;
  });
}

export const DEFAULT_SETTINGS: ChatSettings = {
  systemInstruction: '',
  thinkingLevel: 'medium',
  temperature: 1,
  temperatureEnabled: true,
  
  maxOutputTokens: null,
  maxOutputTokensEnabled: false,
  topP: 0.95,
  topPEnabled: true,
  structuredOutputs: false,
  useMcp: false,
  agentMode: false,
  agentWorkflow: '',
  terminalMode: 'auto',
  confirmDeletes: true,
  fetchWeb: false,
  
  webAccess: false,
  maxContextTokens: null,
  autoCompact: true,
  compactThresholdTokens: null,
  compactThresholdRatio: 0.95,
  summarizerEnabled: false,
  summarizerProviderId: null,
  summarizerModel: null,
  enforcement: { level: 0, mode: 'manual', message: '' },
  probation: { enabled: false },
  muteOutput: false,
  gateAutoDecision: 'off',
};

interface AppState {
  providers: ProviderPublic[];
  providersLoading: boolean;
  providersError: string | null;
  providerId: string;
  model: string;
  
  imageProviderId: string;
  imageModel: string;
  
  imageSizeMode: ImageSizeMode;
  imageAspectRatio: string;
  imagePixelWidth: string;
  imagePixelHeight: string;
  
  galleryImages: string[];

  
  imageSessions: ImageSession[];
  
  activeImageSessionId: string | null;
  
  imageRetentionDays: number | null;

  
  imageGen: {
    phase: 'idle' | 'submitting' | 'generating';
    error: string | null;
    errorAt: number | null;
    elapsed: number;
    sessionId: string | null;
  };
  startImageGeneration: (input: {
    providerId: string;
    model: string;
    prompt: string;
    apiKey?: string;
    aspectRatio?: string;
    width?: number;
    height?: number;
    
    images?: string[];
  }) => Promise<void>;
  cancelImageGeneration: () => void;
  clearImageGenError: () => void;

  
  imageReferences: string[];
  
  addImageReferences: (entries: string[]) => void;
  removeImageReference: (index: number) => void;
  replaceImageReference: (index: number, entry: string) => void;
  clearImageReferences: () => void;

  conversations: Conversation[];
  activeId: string | null;

  
  agentWorkspaces: AgentWorkspaceInfo[];
  
  activeAgentWorkspaceId: string | null;
  
  pendingPermissions: AgentPermissionRequest[];
  pushPermissionRequest: (request: AgentPermissionRequest) => void;
  removePermissionRequest: (id: string) => void;
  resolvePermissionRequest: (id: string, approve: boolean, remember: boolean, reason?: string) => Promise<void>;

  
  pendingAskUser: AskUserRequest[];
  pushAskUserRequest: (request: AskUserRequest) => void;
  removeAskUserRequest: (id: string) => void;
  
  setPendingAskUser: (requests: AskUserRequest[]) => void;
  submitAskUserAnswers: (id: string, answers: AskAnswer[]) => Promise<void>;

  
  pendingOperatorGates: OperatorGateRequest[];
  pushOperatorGate: (request: OperatorGateRequest) => void;
  removeOperatorGate: (id: string) => void;
  setPendingOperatorGates: (requests: OperatorGateRequest[]) => void;
  resolveOperatorGate: (
    id: string,
    verdict: 'accept' | 'reject',
    reason: string,
    updatedContract?: import('../types').TodoContract,
    updatedContracts?: import('../types').TodoContract[],
  ) => Promise<void>;

  pendingReviews: ReviewUserRequest[];
  reviewHistory: ReviewUserHistoryEntry[];
  reviewWindowOpen: boolean;
  reviewWindowCollapsed: boolean;
  pushReviewRequest: (request: ReviewUserRequest) => void;
  removeReviewRequest: (
    id: string,
    resolution?: { status: 'accepted' | 'declined'; reason?: string; aborted?: boolean },
  ) => void;
  setPendingReviews: (requests: ReviewUserRequest[]) => void;
  resolveReviewRequest: (id: string, status: 'accepted' | 'declined', reason: string) => Promise<void>;
  setReviewWindowOpen: (open: boolean) => void;
  toggleReviewWindow: () => void;
  setReviewWindowCollapsed: (collapsed: boolean) => void;
  openReviewPanelInDock: () => void;
  clearReviewHistory: (sessionId?: string) => void;

  
  importConversation: (conversation: Conversation) => string;

  view: ViewId;
  sidebarCollapsed: boolean;
  
  reasoningOpen: Record<string, boolean>;
  setReasoningOpen: (key: string, open: boolean) => void;
  
  sidebarWidth: number;
  
  settingsWidth: number;
  settingsOpen: boolean;
  
  rightPanelMode: RightPanelMode;
  toolsBucketCatalog: import('../types').ToolsBucketEntry[];
  disabledToolsBySession: Record<string, string[]>;
  shellListBySession: Record<string, import('../types').SessionShellListConfig>;
  
  diffPanelTurnId: string | null;
  
  diffDockWidth: number;
  theme: ThemeMode;
  
  accent: Accent;
  customAccent: CustomAccentColor;
  density: Density;
  
  ambient: boolean;
  wallpaper: WallpaperSettings;
  wallpaperAsset: WallpaperAsset | null;
  wallpaperLoaded: boolean;
  wallpaperUploading: boolean;
  wallpaperOptimizing: boolean;
  
  reduceMotion: boolean | null;
  
  confirmDel: boolean;
  gateAutoDecision: GateAutoDecisionMode;
  shellKind: ShellKind;
  autoContinueConfig: AutoContinueConfig;
  autoContinuePending: Record<string, AutoContinuePendingState>;
  
  pendingConfirmDelete: string | null;
  
  fontScale: number;
  
  contextScale: number;

  contextWidth: number;
  
  fontFamily: FontFamily;
  
  modelMeta: Record<string, ModelMeta>;
  
  searchQuery: string;
  
  notices: NoticeEntry[];
  
  noticeHistory: NoticeEntry[];
  noticeHistoryExpanded: boolean;
  
  genRunning: Record<string, boolean>;
  
  compactingId: string | null;
  
  liveContext: Record<string, LiveContextTelemetry>;
  workspacePeerSessions: import('../types').WorkspacePeerSession[];
  patchLiveStreamTelemetry: (
    conversationId: string,
    patch: Pick<
      LiveContextTelemetry,
      'tokensPerSec' | 'ttftMs' | 'streamPhase' | 'streamOutputTokens' | 'streamReasoningTokens'
    > | null,
  ) => void;
  syncWorkspacePeers: (
    sessions: import('../types').WorkspacePeerSession[],
    scope?: { workspaceId?: string; workspacePath?: string },
  ) => void;
  
  stoppedRuns: Record<string, true>;
  markRunStopped: (id: string) => void;
  clearRunStopped: (id: string) => void;
  
  pendingSteers: Record<string, Array<{ id: string; text: string; parts?: import('../types').TurnSteerPart[] }>>;
  
  addPendingSteer: (conversationId: string, id: string, text: string) => void;
  
  addPendingSteerParts: (conversationId: string, id: string, parts: import('../types').TurnSteerPart[]) => void;
  
  removePendingSteer: (conversationId: string, id: string) => void;
  
  clearPendingSteers: (conversationId: string) => void;
  
  crashedRuns: Record<string, { runId: string; callCount: number }>;
  
  pendingSettings: ChatSettings;

  
  addonEvent: import('../types/addonBus').AddonBusPayload | null;
  
  pushAddonEvent: (event: import('../types/addonBus').AddonBusPayload) => void;

  
  composerRole: 'user' | 'operator' | 'admin';
  
  composerQueuedFiles: File[];

  loadProviders: () => Promise<void>;
  
  ensureModelMeta: () => Promise<void>;
  setProvider: (providerId: string, model?: string) => void;
  setModel: (model: string) => void;
  setImageStudioModel: (providerId: string, model: string) => void;
  setImageStudioOutput: (patch: {
    sizeMode?: ImageSizeMode;
    aspectRatio?: string;
    pixelWidth?: string;
    pixelHeight?: string;
  }) => void;
  loadGallery: () => Promise<void>;
  
  pushGalleryUrls: (urls: string[]) => void;
  addToGallery: (urls: string[]) => Promise<void>;
  removeFromGallery: (url: string) => Promise<void>;
  moveGalleryImage: (url: string, direction: -1 | 1) => Promise<void>;
  
  reorderGalleryImages: (from: number, to: number) => Promise<void>;

  loadImageSessions: () => Promise<void>;
  createImageSession: (label?: string) => Promise<string>;
  selectImageSession: (id: string | null) => void;
  deleteImageSession: (id: string) => Promise<void>;
  
  renameImageSession: (id: string, label: string) => Promise<void>;
  
  addItemsToSession: (
    items: Array<Omit<ImageSessionItem, 'savedAt'>>,
    targetSessionId?: string,
  ) => Promise<void>;
  loadImageSettings: () => Promise<void>;
  setImageRetentionDays: (days: number) => Promise<void>;
  loadAgentWorkspaces: (sessionId?: string) => Promise<void>;
  
  addAgentWorkspace: (path: string, label?: string, sessionId?: string) => Promise<AgentWorkspaceInfo>;
  removeAgentWorkspace: (id: string) => Promise<void>;
  
  setActiveAgentWorkspace: (id: string, sessionId?: string) => Promise<void>;

  
  treeView: TreeViewInfo | null;
  treeRules: TreeIgnoreRules | null;
  
  treePanelOpen: boolean;
  treePanelCollapsed: boolean;
  treePanelGeometry: { x: number; y: number; w: number; h: number } | null;
  loadTreeView: (
    workspaceId: string | null | undefined,
    options?: { force?: boolean },
  ) => Promise<void>;
  applyTreeDelta: (workspaceId: string, delta: TreeDelta) => void;
  refreshTreeView: (workspaceId: string) => Promise<void>;
  loadTreeRules: (workspaceId: string) => Promise<void>;
  saveTreeRules: (workspaceId: string, rules: TreeIgnoreRules) => Promise<void>;
  setTreePanelOpen: (open: boolean) => void;
  setTreePanelCollapsed: (collapsed: boolean) => void;
  setTreePanelGeometry: (geometry: { x: number; y: number; w: number; h: number }) => void;
  newConversation: (options?: {
    providerId?: string;
    model?: string;
    categoryId?: string;
    
    workspaceId?: string;
    
    councilId?: string;
    councilRole?: 'main' | 'sub';
    councilAgentId?: string;
  }) => string;
  selectConversation: (id: string) => void;
  deleteConversation: (id: string) => void;
  
  executeDeleteConversation: (id: string) => void;
  confirmPendingDelete: () => void;
  cancelPendingDelete: () => void;
  renameConversation: (id: string, title: string) => void;
  
  setCompaction: (id: string, compaction: ConversationCompaction | undefined) => void;
  deleteCompactionCheckpoint: (
    conversationId: string,
    target: { checkpointId?: string; checkpointIndex?: number; turnId?: string },
  ) => Promise<void>;
  
  deleteTurn: (conversationId: string, turnId: string) => Promise<void>;
  
  dropTurns: (conversationId: string, turnIds: string[]) => Promise<void>;
  
  branchFromTurn: (conversationId: string, turnId: string) => void;
  clearAllConversations: () => void;
  replaceConversations: (conversations: Conversation[], options?: { fromServerSync?: boolean }) => void;  
  hydrateConversation: (id: string) => Promise<void>;
  
  adoptFetchedBody: (fetched: Conversation, options?: { preferServerLive?: boolean }) => void;

  appendTurn: (conversationId: string, turn: Turn) => void;
  
  upsertHarnessEvent: (conversationId: string, turn: Turn) => void;
  updateTurn: (
    conversationId: string,
    turnId: string,
    patch: Partial<Turn>,
    options?: { syncNow?: boolean },
  ) => void;
  
  trimReasoning: (conversationId: string) => number;
  deleteToolCall: (
    conversationId: string,
    turnId: string,
    segmentId: string,
    toolCallId?: string,
  ) => Promise<void>;
  recomputeContext: (conversationId: string) => Promise<LiveContextTelemetry | null>;
  adoptServerSummary: (summary: ConversationSummary) => void;
  
  patchConversation: (
    conversationId: string,
    patch: Partial<Conversation>,
    options?: { skipServerConfigSync?: boolean },
  ) => void;
  
  setConversationGoals: (conversationId: string, goals: Goal[]) => void;
  
  setConversationTodos: (conversationId: string, todos: Todo[]) => void;
  
  updateSettings: (
    patch: Partial<ChatSettings>,
    conversationId?: string,
    options?: { skipServerConfigSync?: boolean },
  ) => void;

  setView: (view: ViewId) => void;
  toggleSidebar: () => void;
  
  setSidebarWidth: (width: number) => void;
  setSettingsWidth: (width: number) => void;
  
  commitSidebarWidth: () => void;
  commitSettingsWidth: () => void;
  commitDiffDockWidth: () => void;
  toggleSettings: () => void;
  setRightPanelMode: (mode: RightPanelMode) => void;
  setToolsBucketCatalog: (tools: import('../types').ToolsBucketEntry[]) => void;
  setSessionDisabledTools: (sessionId: string, disabledTools: string[]) => void;
  setSessionShellList: (sessionId: string, config: import('../types').SessionShellListConfig) => void;
  
  imagePickerWanted: boolean;
  requestImagePicker: () => void;
  consumeImagePickerRequest: () => void;
  
  imageStudioPromptWanted: string | null;
  requestImageStudioPrompt: (prompt: string) => void;
  consumeImageStudioPromptRequest: () => void;
  
  openDiffPanel: (turnId: string | null) => void;
  setDiffPanelTurnId: (turnId: string | null) => void;
  setDiffDockWidth: (width: number) => void;
  setTheme: (theme: ThemeMode, ev?: { clientX: number; clientY: number }) => void;
  setAccent: (accent: Accent) => void;
  setCustomAccent: (color: CustomAccentColor, activate?: boolean) => void;
  setDensity: (density: Density) => void;
  setAmbient: (ambient: boolean) => void;
  loadWallpaperAsset: () => Promise<void>;
  uploadWallpaper: (file: File) => Promise<WallpaperAsset | null>;
  removeWallpaper: () => Promise<void>;
  updateWallpaper: (patch: Partial<WallpaperSettings>) => void;
  resetWallpaperAppearance: () => void;
  
  setReduceMotion: (reduceMotion: boolean | null) => void;
  
  setConfirmDel: (confirmDel: boolean) => void;
  setGateAutoDecision: (mode: GateAutoDecisionMode) => void;
  setShellKind: (shell: ShellKind) => void;
  setAutoContinueConfig: (config: AutoContinueConfig) => void;
  setAutoContinuePending: (conversationId: string, pending: AutoContinuePendingState | null) => void;
  setFontScale: (scale: number) => void;
  setContextScale: (scale: number) => void;
  setContextWidth: (width: number) => void;
  setFontFamily: (family: FontFamily) => void;
  setSearchQuery: (query: string) => void;
  setComposerRole: (role: 'user' | 'operator' | 'admin') => void;
  queueComposerFiles: (files: File[]) => void;
  clearComposerQueuedFiles: () => void;
  
  showNotice: (
    id: MessageId,
    params?: Record<string, string | number>,
    opts?: { detail?: string; tone?: MessageTone },
  ) => void;
  dismissNotice: (key: string) => void;
  toggleNoticeHistory: () => void;
  clearNoticeHistory: () => void;
  setGenRunning: (id: string, running: boolean) => void;
  
  genStartedAt: Record<string, number>;
  
  setCompacting: (id: string | null) => void;
  
  setLiveContext: (conversationId: string, telemetry: LiveContextTelemetry | null, force?: boolean) => void;
  
  settleLiveContext: (conversationId: string, tokens?: number) => void;
  
  setCrashedRun: (
    id: string,
    run: { runId: string; callCount: number } | null,
  ) => void;

  activeConversation: () => Conversation | undefined;
  activeProvider: () => ProviderPublic | undefined;
  activeAgentWorkspace: () => AgentWorkspaceInfo | undefined;
}


const FROZEN_PROGRESS_RE = /Waiting for the provider…\s*\d+s\s*\((?:PENDING|RUNNING|QUEUED)\)/;

function healFrozenImageSegments(turns: Turn[]): Turn[] {
  let changed = false;
  const healed = turns.map((turn) => {
    if (!turn.segments?.some((segment) => segment.type === 'tool' && segment.summary !== undefined && FROZEN_PROGRESS_RE.test(segment.summary))) {
      return turn;
    }
    changed = true;
    return {
      ...turn,
      segments: turn.segments.map((segment) => {
        if (segment.type !== 'tool' || segment.summary === undefined || !FROZEN_PROGRESS_RE.test(segment.summary)) {
          return segment;
        }
        const { summary: _frozen, ...rest } = segment;
        return rest as typeof segment;
      }),
    };
  });
  return changed ? healed : turns;
}


function dedupeTurns(turns: Turn[]): Turn[] {
  turns = healFrozenImageSegments(turns).map(withSegmentIds);
  if (turns.length <= 1) return turns;
  const slotById = new Map<string, number>();
  const out: Turn[] = [];
  let dirty = false;
  for (const turn of turns) {
    const existingSlot = slotById.get(turn.id);
    if (existingSlot !== undefined) {
      dirty = true;
      out[existingSlot] = turn;
      continue;
    }
    slotById.set(turn.id, out.length);
    out.push(turn);
  }
  return dirty ? out : turns;
}

function makeConversation(options?: {
  providerId?: string;
  model?: string;
  categoryId?: string;
  workspaceId?: string;
  councilId?: string;
  councilRole?: 'main' | 'sub';
  councilAgentId?: string;
}): Conversation {
  const now = Date.now();
  return {
    id: uid('chat'),
    title: 'New chat',
    createdAt: now,
    updatedAt: now,
    providerId: options?.providerId ?? '',
    model: options?.model ?? '',
    settings: {
      ...DEFAULT_SETTINGS,
      enforcement: { ...DEFAULT_SETTINGS.enforcement },
      probation: { ...DEFAULT_SETTINGS.probation },
    },
    turns: [],
    categoryId: options?.categoryId,
    ...(options?.workspaceId ? { workspaceId: options.workspaceId } : {}),
    ...(options?.councilId ? { councilId: options.councilId } : {}),
    ...(options?.councilRole ? { councilRole: options.councilRole } : {}),
    ...(options?.councilAgentId ? { councilAgentId: options.councilAgentId } : {}),
  };
}


export function isPhantomConversation(conversation: Conversation): boolean {
  return conversation.turns.length === 0 && conversation.title === 'New chat';
}


export function isSubSession(conversation: Conversation): boolean {
  return conversation.councilRole === 'sub' && Boolean(conversation.councilId);
}


function newestConversationId(conversations: Conversation[]): string | null {
  let best: Conversation | null = null;
  for (const conversation of conversations) {
    if (!best) {
      best = conversation;
      continue;
    }
    if (conversation.updatedAt > best.updatedAt) best = conversation;
    else if (conversation.updatedAt === best.updatedAt && conversation.createdAt > best.createdAt) {
      best = conversation;
    }
  }
  return best?.id ?? null;
}

function persist(conversations: Conversation[]): void {
  pendingConversations = conversations.filter(
    (entry) =>
      !isPhantomConversation(entry) ||
      serverKnownIds.has(entry.id) ||
      configuredConversationIds.has(entry.id),
  );
  queueServerSync(pendingConversations);
}

let pendingConversations: Conversation[] | null = null;

function flushPersist(): void {
  if (pendingConversations === null) return;
  const snapshot = pendingConversations;
  pendingConversations = null;
  queueServerSync(snapshot);
}


function withLoadedBody(id: string, mutate: () => void): void {
  const entry = useStore.getState().conversations.find((conversation) => conversation.id === id);
  if (!entry || entry.turnsLoaded !== false) {
    mutate();
    return;
  }
  void useStore.getState().hydrateConversation(id).then(() => {
    if (useStore.getState().conversations.some((conversation) => conversation.id === id)) mutate();
  });
}



const syncedRef = new Map<string, Conversation>();
const syncedTurnMap = new Map<string, Map<string, Turn>>();

function recordConversationTurnsSynced(conversationId: string, turns: Turn[]): void {
  syncedTurnCount.set(conversationId, turns.length);
  const byId = new Map<string, Turn>();
  for (const turn of turns) {
    byId.set(turn.id, turn);
  }
  syncedTurnMap.set(conversationId, byId);
}

export function recordMirroredTurnSynced(conversationId: string, turnId: string): void {
  if (!conversationId || !turnId) return;
  const conv = useStore.getState().conversations.find((entry) => entry.id === conversationId);
  const turn = conv?.turns.find((entry) => entry.id === turnId);
  if (!turn) return;
  let byId = syncedTurnMap.get(conversationId);
  if (!byId) {
    byId = new Map<string, Turn>();
    syncedTurnMap.set(conversationId, byId);
  }
  byId.set(turnId, turn);
  syncedTurnCount.set(conversationId, Math.max(syncedTurnCount.get(conversationId) ?? 0, conv?.turns.length ?? 0));
}

function recordConversationSynced(conversation: Conversation): void {
  syncedRef.set(conversation.id, conversation);
  serverKnownIds.add(conversation.id);
  if (conversation.turnsLoaded !== false) {
    recordConversationTurnsSynced(conversation.id, conversation.turns);
  }
}


const settingsDirtyIds = new Set<string>();
const configuredConversationIds = new Set<string>();
const configSyncInFlight = new Map<string, Promise<void>>();
const configEpoch = new Map<string, number>();
const trimEpoch = new Map<string, number>();
const toolDeleteEpoch = new Map<string, number>();
const toolDeleteChain = new Map<string, Promise<void>>();
const pendingConfigPayloads = new Map<string, ConversationConfigPatchPayload>();
const pendingConfigTimers = new Map<string, number>();
const pendingConfigWaiters = new Map<string, Array<() => void>>();
const CONFIG_COALESCE_MS = 180;

function mergeConfigPayload(
  prev: ConversationConfigPatchPayload | undefined,
  next: ConversationConfigPatchPayload,
): ConversationConfigPatchPayload {
  if (!prev) return next;
  return {
    ...prev,
    ...next,
    ...(prev.settings || next.settings
      ? { settings: { ...(prev.settings ?? {}), ...(next.settings ?? {}) } }
      : {}),
  };
}

function resolveConfigWaiters(conversationId: string): void {
  const waiters = pendingConfigWaiters.get(conversationId);
  if (!waiters || waiters.length === 0) return;
  pendingConfigWaiters.delete(conversationId);
  for (const resolve of waiters) resolve();
}

function applyServerSummaryMeta(
  conversationId: string,
  summary: ConversationSummary,
  options?: { prePatchTurnsRef?: Turn[]; markSyncedIfClean?: boolean },
): void {
  serverKnownIds.add(summary.id);
  syncedTurnCount.set(summary.id, summary.turnCount);
  const state = useStore.getState();
  const current = state.conversations.find((entry) => entry.id === conversationId);
  if (!current) return;
  const turnsUnchanged =
    options?.prePatchTurnsRef === undefined ||
    current.turns === options.prePatchTurnsRef;
  const turnsCountMatchesServer = current.turns.length === summary.turnCount;
  const serverLive = summary.liveContext as LiveContextTelemetry | undefined;
  const nextLive = serverLive
    ? (pickNewerLiveContext(state.liveContext[conversationId] ?? current.liveContext, serverLive) ??
        serverLive)
    : undefined;

  let updatedEntry: Conversation | undefined;
  useStore.setState((prev) => {
    const nextConversations = prev.conversations.map((entry) => {
      if (entry.id !== conversationId) return entry;
      const baseRev = entry.rev ?? 0;
      const serverRev = summary.rev ?? 0;
      const turnsAligned = turnsUnchanged && entry.turns.length === summary.turnCount;
      const resolvedRev = turnsAligned ? Math.max(baseRev, serverRev) : Math.max(baseRev, serverRev + 1);
      const resolvedUpdatedAt = turnsAligned
        ? Math.max(entry.updatedAt, summary.updatedAt ?? 0)
        : Math.max(entry.updatedAt, (summary.updatedAt ?? 0) + 1);
      const nextEntry: Conversation = {
        ...entry,
        rev: resolvedRev,
        updatedAt: resolvedUpdatedAt,
        ...(nextLive ? { liveContext: nextLive } : {}),
      };
      updatedEntry = nextEntry;
      return nextEntry;
    });
    const nextLiveMap =
      nextLive !== undefined
        ? {
            ...prev.liveContext,
            [conversationId]: preserveLiveStreamTelemetry(prev.liveContext[conversationId], nextLive),
          }
        : prev.liveContext;
    return {
      conversations: nextConversations,
      ...(nextLiveMap !== prev.liveContext ? { liveContext: nextLiveMap } : {}),
    };
  });
  if (updatedEntry && turnsUnchanged && turnsCountMatchesServer && options?.markSyncedIfClean) {
    recordConversationSynced(updatedEntry);
  }
}

function dispatchQueuedConfig(conversationId: string): Promise<void> {
  const timer = pendingConfigTimers.get(conversationId);
  if (timer !== undefined) {
    window.clearTimeout(timer);
    pendingConfigTimers.delete(conversationId);
  }
  const prev = configSyncInFlight.get(conversationId) ?? Promise.resolve();
  const task = prev
    .catch(() => undefined)
    .then(async () => {
      while (pendingConfigPayloads.has(conversationId)) {
        const queued = pendingConfigPayloads.get(conversationId)!;
        pendingConfigPayloads.delete(conversationId);
        const dispatchEpoch = configEpoch.get(conversationId) ?? 0;
        const preSnapshot = useStore
          .getState()
          .conversations.find((entry) => entry.id === conversationId);
        const prePatchTurnsRef = preSnapshot?.turns;
        const sentInitial = !serverKnownIds.has(conversationId) ? preSnapshot : undefined;
        const payload =
          sentInitial && !queued.initialConversation
            ? { ...queued, initialConversation: sentInitial }
            : queued;
        const summary = await patchConversationConfig(conversationId, payload);
        if (!summary) {
          const detail = getLastConfigPatchFailureDetail() || 'Server did not acknowledge config update';
          useStore.getState().showNotice('config.syncFailed', { detail });
          continue;
        }
        const isLatestEpoch =
          configEpoch.get(conversationId) === dispatchEpoch &&
          !pendingConfigPayloads.has(conversationId);
        if (isLatestEpoch) {
          settingsDirtyIds.delete(conversationId);
        }
        const turnsAlreadySyncedBefore =
          Boolean(queued.initialConversation || sentInitial) ||
          (prePatchTurnsRef !== undefined && syncedRef.get(conversationId)?.turns === prePatchTurnsRef);
        applyServerSummaryMeta(conversationId, summary, {
          prePatchTurnsRef,
          markSyncedIfClean: isLatestEpoch && turnsAlreadySyncedBefore,
        });
      }
    })
    .finally(() => {
      if (configSyncInFlight.get(conversationId) === task) {
        configSyncInFlight.delete(conversationId);
      }
      if (!pendingConfigPayloads.has(conversationId) && !pendingConfigTimers.has(conversationId)) {
        resolveConfigWaiters(conversationId);
      }
    });
  configSyncInFlight.set(conversationId, task);
  return task;
}

function commitConfigToServer(
  conversationId: string,
  payload: ConversationConfigPatchPayload,
  options?: { immediate?: boolean },
): Promise<void> {
  const nextEpoch = (configEpoch.get(conversationId) ?? 0) + 1;
  configEpoch.set(conversationId, nextEpoch);
  configuredConversationIds.add(conversationId);
  settingsDirtyIds.add(conversationId);
  pendingConfigPayloads.set(
    conversationId,
    mergeConfigPayload(pendingConfigPayloads.get(conversationId), payload),
  );
  if (options?.immediate || typeof window === 'undefined') {
    return dispatchQueuedConfig(conversationId);
  }
  const existingTimer = pendingConfigTimers.get(conversationId);
  if (existingTimer !== undefined) {
    window.clearTimeout(existingTimer);
  }
  return new Promise<void>((resolve) => {
    const waiters = pendingConfigWaiters.get(conversationId) ?? [];
    waiters.push(resolve);
    pendingConfigWaiters.set(conversationId, waiters);
    const handle = window.setTimeout(() => {
      pendingConfigTimers.delete(conversationId);
      void dispatchQueuedConfig(conversationId);
    }, CONFIG_COALESCE_MS);
    pendingConfigTimers.set(conversationId, handle);
  });
}

export async function flushConfigSync(conversationId: string): Promise<void> {
  const timer = pendingConfigTimers.get(conversationId);
  if (timer !== undefined) {
    window.clearTimeout(timer);
    pendingConfigTimers.delete(conversationId);
  }
  if (pendingConfigPayloads.has(conversationId)) {
    await dispatchQueuedConfig(conversationId);
  } else {
    await (configSyncInFlight.get(conversationId) ?? Promise.resolve());
  }
  resolveConfigWaiters(conversationId);
}

export function awaitConfigSync(conversationId: string): Promise<void> {
  return flushConfigSync(conversationId);
}

/**
 * Push the current conversation state to the server now instead of waiting for
 * the debounce. Used when a run ends (especially a user Stop) so the newest
 * user turn and the partial assistant turn are already on disk before the UI
 * state can be reloaded.
 */
export function flushServerSync(): Promise<void> {
  flushPersist();
  return runServerSync();
}

function mergeServerSettings(raw?: Partial<ChatSettings> | null): ChatSettings {
  if (!raw) {
    return {
      ...DEFAULT_SETTINGS,
      enforcement: { ...DEFAULT_SETTINGS.enforcement },
      probation: { ...DEFAULT_SETTINGS.probation },
    };
  }
  return {
    ...DEFAULT_SETTINGS,
    ...raw,
    temperatureEnabled:
      typeof raw.temperatureEnabled === 'boolean'
        ? raw.temperatureEnabled
        : DEFAULT_SETTINGS.temperatureEnabled,
    topPEnabled:
      typeof raw.topPEnabled === 'boolean'
        ? raw.topPEnabled
        : DEFAULT_SETTINGS.topPEnabled,
    maxOutputTokensEnabled:
      typeof raw.maxOutputTokensEnabled === 'boolean'
        ? raw.maxOutputTokensEnabled
        : typeof raw.maxOutputTokens === 'number' && raw.maxOutputTokens > 0,
    enforcement: { ...DEFAULT_SETTINGS.enforcement, ...raw.enforcement },
    probation: { ...DEFAULT_SETTINGS.probation, ...raw.probation },
    gateAutoDecision:
      raw.gateAutoDecision === 'accept' || raw.gateAutoDecision === 'reject'
        ? raw.gateAutoDecision
        : DEFAULT_SETTINGS.gateAutoDecision,
  };
}

function pickNewerLiveContext(
  first: LiveContextTelemetry | undefined,
  second: LiveContextTelemetry | undefined,
): LiveContextTelemetry | undefined {
  if (!first) return second;
  if (!second) return first;
  if (second.at !== first.at) return second.at > first.at ? second : first;
  if (Boolean(second.buckets) !== Boolean(first.buckets)) {
    return second.buckets ? second : first;
  }
  return second.liveContextTokens >= first.liveContextTokens ? second : first;
}

function preserveLiveStreamTelemetry(
  current: LiveContextTelemetry | undefined,
  next: LiveContextTelemetry,
): LiveContextTelemetry {
  if (!current) return next;
  const hasTransient =
    current.tokensPerSec !== undefined ||
    current.ttftMs !== undefined ||
    current.streamPhase !== undefined ||
    current.streamOutputTokens !== undefined ||
    current.streamReasoningTokens !== undefined;
  if (!hasTransient) return next;
  const tokensPerSec = next.tokensPerSec ?? current.tokensPerSec;
  const ttftMs = next.ttftMs ?? current.ttftMs;
  const streamPhase =
    next.streamPhase !== undefined && next.streamPhase !== 'connecting'
      ? next.streamPhase
      : current.streamPhase;
  const streamOutputTokens =
    next.streamOutputTokens !== undefined || current.streamOutputTokens !== undefined
      ? Math.max(next.streamOutputTokens ?? 0, current.streamOutputTokens ?? 0) || undefined
      : undefined;
  const streamReasoningTokens =
    next.streamReasoningTokens !== undefined || current.streamReasoningTokens !== undefined
      ? Math.max(next.streamReasoningTokens ?? 0, current.streamReasoningTokens ?? 0) || undefined
      : undefined;
  if (
    next.tokensPerSec === tokensPerSec &&
    next.ttftMs === ttftMs &&
    next.streamPhase === streamPhase &&
    next.streamOutputTokens === streamOutputTokens &&
    next.streamReasoningTokens === streamReasoningTokens
  ) {
    return next;
  }
  return {
    ...next,
    ...(tokensPerSec !== undefined ? { tokensPerSec } : {}),
    ...(ttftMs !== undefined ? { ttftMs } : {}),
    ...(streamPhase !== undefined ? { streamPhase } : {}),
    ...(streamOutputTokens !== undefined ? { streamOutputTokens } : {}),
    ...(streamReasoningTokens !== undefined ? { streamReasoningTokens } : {}),
  };
}

function mergeLiveContextFromConversations(
  current: Record<string, LiveContextTelemetry>,
  conversations: Conversation[],
): Record<string, LiveContextTelemetry> {
  let changed = false;
  const next = { ...current };
  for (const convo of conversations) {
    const serverLive = convo.liveContext;
    if (!serverLive) continue;
    const prevEntry = next[convo.id];
    const merged = pickNewerLiveContext(prevEntry, serverLive);
    if (merged && merged !== prevEntry) {
      next[convo.id] = preserveLiveStreamTelemetry(prevEntry, merged);
      changed = true;
    }
  }
  return changed ? next : current;
}

let syncTimer: number | null = null;
let syncInFlight: Promise<void> = Promise.resolve();
let syncDirty = false;

let syncReady = false;
let lastSyncSnapshot: Conversation[] | null = null;


const pendingDeletions = new Set<string>();


const TURN_TOMBSTONES = new Map<string, number>();
const TURN_TOMBSTONE_TTL_MS = 10_000;

function markTurnsTombstone(turnIds: string[]): void {
  const now = Date.now();
  for (const id of turnIds) TURN_TOMBSTONES.set(id, now);
  for (const [id, markedAt] of TURN_TOMBSTONES) {
    if (now - markedAt > TURN_TOMBSTONE_TTL_MS) TURN_TOMBSTONES.delete(id);
  }
}

function isTurnTombstoned(turnId: string): boolean {
  const markedAt = TURN_TOMBSTONES.get(turnId);
  if (markedAt === undefined) return false;
  if (Date.now() - markedAt > TURN_TOMBSTONE_TTL_MS) {
    TURN_TOMBSTONES.delete(turnId);
    return false;
  }
  return true;
}


const SYNC_DEBOUNCE_MS = 800;

const SYNC_STEADY_CAP_MS = 3_000;

let syncCycleStreak = 0;

function nextSyncDelayMs(): number {
  const expo = Math.min(SYNC_STEADY_CAP_MS, SYNC_DEBOUNCE_MS * 1.5 ** Math.min(syncCycleStreak, 4));
  return Math.round(expo * (0.8 + Math.random() * 0.4));
}


function generatingConversationIds(): Set<string> {
  return new Set(Object.keys(useStore.getState().genRunning));
}


const serverKnownIds = new Set<string>();


const syncedTurnCount = new Map<string, number>();


function yieldToMain(): Promise<void> {
  if (typeof window === 'undefined') return Promise.resolve();
  const scheduler = (window as unknown as { scheduler?: { yield?: () => Promise<void> } }).scheduler;
  if (typeof scheduler?.yield === 'function') return scheduler.yield();
  return new Promise((resolve) => window.setTimeout(resolve, 0));
}

function queueServerSync(snapshot: Conversation[]): void {
  if (!syncReady) return;
  lastSyncSnapshot = snapshot;
  syncDirty = true;
  if (syncTimer === null) {
    syncTimer = window.setTimeout(() => {
      void runServerSync();
    }, nextSyncDelayMs());
  }
}

function runServerSync(): Promise<void> {
  if (syncTimer !== null) {
    window.clearTimeout(syncTimer);
    syncTimer = null;
  }
  if (!syncDirty) return Promise.resolve();
  syncInFlight = syncInFlight.then(doServerSync).catch((error) => {
    const detail = error instanceof Error ? error.message : String(error);
    console.error('[sync] runServerSync failed:', error);
    useStore.getState().showNotice('sync.failed', { detail });
  });
  return syncInFlight;
}



const pendingTurnDeletions = new Map<string, Set<string>>();

function rememberTurnDeletion(conversationId: string, turnIds: string[]): void {
  let set = pendingTurnDeletions.get(conversationId);
  if (!set) {
    set = new Set();
    pendingTurnDeletions.set(conversationId, set);
  }
  for (const id of turnIds) set.add(id);
}

function consumeTurnDeletions(conversationId: string, turnIds: string[]): void {
  const set = pendingTurnDeletions.get(conversationId);
  if (!set) return;
  for (const id of turnIds) set.delete(id);
  if (set.size === 0) pendingTurnDeletions.delete(conversationId);
}

function buildConversationMetaPatch(
  prev: Conversation | undefined,
  curr: Conversation,
  isGenerating: boolean,
): ConversationMetaPatch | null {
  const patch: ConversationMetaPatch = { id: curr.id };
  let changed = false;

  if (!prev || prev.title !== curr.title) {
    patch.title = curr.title;
    changed = true;
  }
  if (!prev || prev.providerId !== curr.providerId) {
    patch.providerId = curr.providerId;
    changed = true;
  }
  if (!prev || prev.model !== curr.model) {
    patch.model = curr.model;
    changed = true;
  }
  if (!prev || (prev.workspaceId ?? null) !== (curr.workspaceId ?? null)) {
    patch.workspaceId = curr.workspaceId ?? null;
    changed = true;
  }
  if (!prev || (prev.categoryId ?? null) !== (curr.categoryId ?? null)) {
    patch.categoryId = curr.categoryId ?? null;
    changed = true;
  }
  if (!prev || prev.pinned !== curr.pinned) {
    if (curr.pinned !== undefined) {
      patch.pinned = curr.pinned;
      changed = true;
    }
  }
  if (!prev || prev.councilId !== curr.councilId) {
    if (curr.councilId !== undefined) {
      patch.councilId = curr.councilId;
      changed = true;
    }
  }
  if (!prev || prev.councilRole !== curr.councilRole) {
    if (curr.councilRole !== undefined) {
      patch.councilRole = curr.councilRole;
      changed = true;
    }
  }
  if (!prev || prev.councilAgentId !== curr.councilAgentId) {
    if (curr.councilAgentId !== undefined) {
      patch.councilAgentId = curr.councilAgentId;
      changed = true;
    }
  }
  if (!prev || prev.settings !== curr.settings) {
    patch.settings = curr.settings;
    changed = true;
  }
  if (!prev || prev.trust !== curr.trust) {
    patch.hasTrust = true;
    patch.trust = curr.trust ?? null;
    changed = true;
  }
  if (!prev || prev.compaction !== curr.compaction) {
    patch.hasCompaction = true;
    patch.compaction = curr.compaction ?? null;
    changed = true;
  }
  // While generating, server/turnMirror owns liveContext telemetry; push client liveContext only when settled.
  if (!isGenerating && (!prev || prev.liveContext !== curr.liveContext)) {
    patch.hasLiveContext = true;
    patch.liveContext = curr.liveContext ?? null;
    changed = true;
  }
  if (!prev || prev.harnessContext !== curr.harnessContext) {
    patch.hasHarnessContext = true;
    patch.harnessContext = curr.harnessContext ?? null;
    changed = true;
  }
  if (!isGenerating && (!prev || prev.updatedAt !== curr.updatedAt || prev.rev !== curr.rev)) {
    patch.updatedAt = curr.updatedAt;
    if (curr.rev !== undefined) patch.rev = curr.rev;
    changed = true;
  }

  if (!changed) return null;
  patch.updatedAt = curr.updatedAt;
  if (curr.rev !== undefined) patch.rev = curr.rev;
  return patch;
}

function computeSyncBatch(snapshot: Conversation[]): {
  upsert: Conversation[];
  removeIds: string[];
  turnPatches: TurnPatch[];
  metaPatches: ConversationMetaPatch[];
  turnDeletions: Array<{ conversationId: string; turnId: string }>;
  touchedExisting: Map<string, Conversation>;
} | null {
  const generating = generatingConversationIds();
  const upsert: Conversation[] = [];
  const turnPatches: TurnPatch[] = [];
  const metaPatches: ConversationMetaPatch[] = [];
  const turnDeletions: Array<{ conversationId: string; turnId: string }> = [];
  const touchedExisting = new Map<string, Conversation>();
  const queuedDeletionKeys = new Set<string>();

  for (const [conversationId, ids] of pendingTurnDeletions) {
    if (!snapshot.some((entry) => entry.id === conversationId)) continue;
    for (const turnId of ids) {
      turnPatches.push({ conversationId, turnId, turn: null });
      turnDeletions.push({ conversationId, turnId });
      queuedDeletionKeys.add(`${conversationId}:${turnId}`);
    }
  }

  for (const conversation of snapshot) {
    // 1) Brand-new conversation unknown to the server: initial upsert ONCE.
    if (!serverKnownIds.has(conversation.id)) {
      if (conversation.turnsLoaded === false) continue;
      upsert.push(conversation);
      continue;
    }

    // 2) Conversation ALREADY exists on the server: NEVER re-upload full `conversation` via `upsert`!
    //    Emit ONLY delta `metaPatches` (header fields, 0 turns) and delta `turnPatches` (changed/new turns).
    const prevSynced = syncedRef.get(conversation.id);
    if (prevSynced === conversation && !pendingTurnDeletions.has(conversation.id)) {
      continue;
    }

    const isGenerating = generating.has(conversation.id);
    const metaPatch = buildConversationMetaPatch(prevSynced, conversation, isGenerating);
    if (metaPatch) {
      metaPatches.push(metaPatch);
      touchedExisting.set(conversation.id, conversation);
    }

    if (conversation.turnsLoaded === false) {
      continue;
    }

    const knownTurns = syncedTurnMap.get(conversation.id);
    const trailing = conversation.turns[conversation.turns.length - 1];

    if (knownTurns) {
      if (!isGenerating) {
        const currentTurnIds = new Set(conversation.turns.map((t) => t.id));
        for (const oldTurnId of knownTurns.keys()) {
          if (!currentTurnIds.has(oldTurnId) && !queuedDeletionKeys.has(`${conversation.id}:${oldTurnId}`)) {
            turnPatches.push({ conversationId: conversation.id, turnId: oldTurnId, turn: null });
            touchedExisting.set(conversation.id, conversation);
          }
        }
      }
      for (const turn of conversation.turns) {
        // While generating, server/turnMirror + jsonTailStore owns live assistant-turn persistence.
        if (isGenerating && turn === trailing && turn.role === 'assistant') continue;
        if (knownTurns.get(turn.id) !== turn) {
          turnPatches.push({
            conversationId: conversation.id,
            turnId: turn.id,
            turn,
          });
          touchedExisting.set(conversation.id, conversation);
        }
      }
    } else {
      const knownCount = syncedTurnCount.get(conversation.id) ?? 0;
      const pending = conversation.turns.slice(Math.max(0, knownCount));
      for (const turn of pending) {
        if (isGenerating && turn === trailing && turn.role === 'assistant') continue;
        turnPatches.push({
          conversationId: conversation.id,
          turnId: turn.id,
          turn,
        });
        touchedExisting.set(conversation.id, conversation);
      }
    }
  }

  const alive = new Set(snapshot.map((entry) => entry.id));
  const removeIds = [...pendingDeletions].filter((id) => !alive.has(id));
  if (
    upsert.length === 0 &&
    removeIds.length === 0 &&
    turnPatches.length === 0 &&
    metaPatches.length === 0
  ) {
    return null;
  }
  return { upsert, removeIds, turnPatches, metaPatches, turnDeletions, touchedExisting };
}

async function doServerSync(): Promise<void> {
  if (!syncDirty) return;
  const liveConversations = useStore.getState().conversations;
  const snapshot = liveConversations.length > 0 || !lastSyncSnapshot ? liveConversations : lastSyncSnapshot;
  if (!snapshot) {
    syncDirty = false;
    return;
  }
  const batch = computeSyncBatch(snapshot);
  if (!batch) {
    syncDirty = false;
    syncCycleStreak = 0;
    return;
  }
  const sentConfigEpochs = new Map<string, number>();
  for (const entry of batch.upsert) {
    sentConfigEpochs.set(entry.id, configEpoch.get(entry.id) ?? 0);
  }
  for (const meta of batch.metaPatches) {
    sentConfigEpochs.set(meta.id, configEpoch.get(meta.id) ?? 0);
  }

  const summaries = await syncConversations(
    batch.upsert,
    batch.removeIds,
    batch.turnPatches,
    batch.metaPatches,
  );
  const syncErr = getLastSyncFailureDetail();
  if (!summaries) {
    syncCycleStreak += 1;
    useStore.getState().showNotice('sync.failed', {
      detail: syncErr || 'Server did not respond to /api/conversations/sync',
    });
    return;
  }
  if (syncErr) {
    useStore.getState().showNotice('sync.failed', { detail: syncErr });
  }
  syncCycleStreak = 0;
  syncDirty = false;

  for (const { conversationId, turnId } of batch.turnDeletions) {
    consumeTurnDeletions(conversationId, [turnId]);
  }
  for (const upserted of batch.upsert) {
    if (upserted.turnsLoaded !== false) {
      let tmap = syncedTurnMap.get(upserted.id);
      if (!tmap) {
        tmap = new Map<string, Turn>();
        syncedTurnMap.set(upserted.id, tmap);
      }
      const isGen = generatingConversationIds().has(upserted.id);
      const tail = upserted.turns[upserted.turns.length - 1];
      for (const turn of upserted.turns) {
        if (isGen && turn === tail && turn.role === 'assistant') continue;
        tmap.set(turn.id, turn);
      }
    }
  }
  for (const patch of batch.turnPatches) {
    let tmap = syncedTurnMap.get(patch.conversationId);
    if (!tmap) {
      tmap = new Map<string, Turn>();
      syncedTurnMap.set(patch.conversationId, tmap);
    }
    if (patch.turn === null) {
      tmap.delete(patch.turnId);
    } else {
      tmap.set(patch.turnId, patch.turn);
    }
  }
  for (const id of batch.removeIds) {
    syncedRef.delete(id);
    syncedTurnMap.delete(id);
    serverKnownIds.delete(id);
    syncedTurnCount.delete(id);
    pendingDeletions.delete(id);
  }
  serverKnownIds.clear();
  for (const summary of summaries) serverKnownIds.add(summary.id);
  for (const [sentId, sentEpoch] of sentConfigEpochs.entries()) {
    const stillDirty =
      (configEpoch.get(sentId) ?? 0) !== sentEpoch ||
      pendingConfigPayloads.has(sentId) ||
      pendingConfigTimers.has(sentId) ||
      configSyncInFlight.has(sentId);
    if (!stillDirty) {
      settingsDirtyIds.delete(sentId);
    }
  }
  const sentConversations = [
    ...batch.upsert,
    ...[...batch.touchedExisting.values()],
  ];
  await foldServerSummaries(summaries, sentConversations, snapshot);
}


function localMatchesSummary(local: Conversation, summary: ConversationSummary): boolean {
  if ((local.rev ?? null) !== (summary.rev ?? null)) return false;
  if (local.updatedAt !== summary.updatedAt) return false;
  return local.turns.length === summary.turnCount;
}


function localIsNewer(local: Conversation, summary: ConversationSummary): boolean {
  if (local.updatedAt > summary.updatedAt) return true;
  if (local.updatedAt < summary.updatedAt) return false;
  const localRev = local.rev ?? null;
  const serverRev = summary.rev ?? null;
  if (localRev !== null && serverRev !== null) return localRev > serverRev;
  if (localRev !== null) return true;
  if (serverRev !== null) return false;
  return false;
}


function keepLocalBody(local: Conversation, summary: ConversationSummary): boolean {
  return localMatchesSummary(local, summary) || localIsNewer(local, summary);
}


function assembleMerged(
  summaries: ConversationSummary[],
  resolved: Map<string, Conversation>,
  local: Conversation[],
): Conversation[] {
  const serverIds = new Set(summaries.map((entry) => entry.id));
  return [
    ...summaries
      .map((entry) => resolved.get(entry.id))
      .filter((entry): entry is Conversation => entry !== undefined),
    ...local.filter((entry) => !serverIds.has(entry.id)),
  ];
}


async function foldServerSummaries(
  summaries: ConversationSummary[],
  sent: Conversation[],
  snapshot: Conversation[],
): Promise<void> {
  const local = snapshot;
  const sentRef = new Map(sent.map((entry) => [entry.id, entry]));
  const liveStateById = new Map(useStore.getState().conversations.map((entry) => [entry.id, entry]));
  const live = generatingConversationIds();
  const resolved = new Map<string, Conversation>();
  const toFetch: string[] = [];
  for (const summary of summaries) {
    syncedTurnCount.set(summary.id, summary.turnCount);
    const snapshotEntry = local.find((entry) => entry.id === summary.id);
    const currentLocal = liveStateById.get(summary.id) ?? snapshotEntry;
    if (currentLocal?.turnsLoaded === false) {
      const keepLocal =
        settingsDirtyIds.has(summary.id) ||
        configSyncInFlight.has(summary.id) ||
        pendingConfigPayloads.has(summary.id) ||
        pendingConfigTimers.has(summary.id) ||
        Boolean(snapshotEntry && currentLocal !== snapshotEntry);
      resolved.set(summary.id, {
        ...currentLocal,
        title: summary.title,
        updatedAt: Math.max(currentLocal.updatedAt, summary.updatedAt),
        rev: Math.max(currentLocal.rev ?? 0, summary.rev ?? 0),
        providerId: keepLocal ? currentLocal.providerId : (summary.providerId ?? currentLocal.providerId),
        model: keepLocal ? currentLocal.model : (summary.model ?? currentLocal.model),
        settings: !keepLocal && summary.settings ? mergeServerSettings(summary.settings) : currentLocal.settings,
        ...(!keepLocal && summary.compaction !== undefined
          ? { compaction: summary.compaction }
          : {}),
        ...(summary.liveContext !== undefined
          ? {
              liveContext:
                pickNewerLiveContext(
                  currentLocal.liveContext,
                  summary.liveContext as LiveContextTelemetry | undefined,
                ) ?? summary.liveContext,
            }
          : {}),
      });
      continue;
    }
    if (!currentLocal) {
      toFetch.push(summary.id);
      continue;
    }
    const mutatedAfterSnapshot =
      Boolean(snapshotEntry && currentLocal !== snapshotEntry) ||
      (sentRef.has(summary.id) && currentLocal !== sentRef.get(summary.id));
    const configPending =
      settingsDirtyIds.has(summary.id) ||
      configSyncInFlight.has(summary.id) ||
      pendingConfigPayloads.has(summary.id) ||
      pendingConfigTimers.has(summary.id);
    const compactingHere = useStore.getState().compactingId === summary.id;
    const justSyncedTurnsMatch =
      sentRef.has(summary.id) &&
      !mutatedAfterSnapshot &&
      currentLocal.turns.length === summary.turnCount;
    if (
      live.has(summary.id) ||
      compactingHere ||
      configPending ||
      mutatedAfterSnapshot ||
      justSyncedTurnsMatch ||
      keepLocalBody(currentLocal, summary)
    ) {
      const mergedLive = pickNewerLiveContext(
        currentLocal.liveContext,
        summary.liveContext as LiveContextTelemetry | undefined,
      );
      const adoptedMeta =
        justSyncedTurnsMatch &&
        (currentLocal.rev !== summary.rev || currentLocal.updatedAt !== summary.updatedAt)
          ? {
              ...currentLocal,
              rev: Math.max(currentLocal.rev ?? 0, summary.rev ?? 0),
              updatedAt: Math.max(currentLocal.updatedAt, summary.updatedAt),
            }
          : currentLocal;
      const entryWithLive =
        mergedLive && mergedLive !== adoptedMeta.liveContext
          ? { ...adoptedMeta, liveContext: mergedLive }
          : adoptedMeta;
      resolved.set(summary.id, entryWithLive);
      if (
        !mutatedAfterSnapshot &&
        !configPending &&
        !live.has(summary.id) &&
        (justSyncedTurnsMatch || localMatchesSummary(entryWithLive, summary))
      ) {
        recordConversationSynced(entryWithLive);
      }
      continue;
    }
    toFetch.push(summary.id);
  }
  if (toFetch.length > 0) {
    const summaryById = new Map(summaries.map((s) => [s.id, s]));
    const fetched = await Promise.all(toFetch.map((id) => fetchConversationDetail(id)));
    const latestAfterFetch = new Map(
      useStore.getState().conversations.map((entry) => [entry.id, entry]),
    );
    for (let idx = 0; idx < toFetch.length; idx += 1) {
      const targetId = toFetch[idx];
      const convo = fetched[idx];
      const latestLocal = latestAfterFetch.get(targetId);
      const summary = summaryById.get(targetId);
      const configPendingNow =
        settingsDirtyIds.has(targetId) ||
        configSyncInFlight.has(targetId) ||
        pendingConfigPayloads.has(targetId) ||
        pendingConfigTimers.has(targetId);
      if (!convo) {
        if (latestLocal) resolved.set(latestLocal.id, latestLocal);
        continue;
      }
      if (
        latestLocal &&
        (configPendingNow ||
          generatingConversationIds().has(targetId) ||
          (liveStateById.get(targetId) !== undefined && latestLocal !== liveStateById.get(targetId)))
      ) {
        resolved.set(latestLocal.id, latestLocal);
        continue;
      }
      const serverLive = pickNewerLiveContext(
        convo.liveContext,
        summary?.liveContext as LiveContextTelemetry | undefined,
      );
      const mergedLive = pickNewerLiveContext(latestLocal?.liveContext, serverLive);
      const clean: Conversation = {
        ...convo,
        settings: mergeServerSettings(convo.settings),
        turns: dedupeTurns(convo.turns),
        ...(mergedLive !== undefined ? { liveContext: mergedLive } : {}),
      };
      resolved.set(clean.id, clean);
      recordConversationSynced(clean);
    }
  }
  const latestLiveList = useStore.getState().conversations;
  const latestLiveById = new Map(latestLiveList.map((entry) => [entry.id, entry]));
  for (const [id, entry] of resolved) {
    const liveNow = latestLiveById.get(id);
    if (!liveNow) continue;
    const prevLive = liveStateById.get(id);
    const configPendingNow =
      settingsDirtyIds.has(id) ||
      configSyncInFlight.has(id) ||
      pendingConfigPayloads.has(id) ||
      pendingConfigTimers.has(id);
    if (liveNow !== prevLive && (configPendingNow || liveNow !== entry)) {
      resolved.set(id, liveNow);
    }
  }
  const next = assembleMerged(summaries, resolved, latestLiveList);
  const livePhantoms = latestLiveList.filter(
    (entry) => isPhantomConversation(entry) && !next.some((row) => row.id === entry.id),
  );
  const merged = livePhantoms.length > 0 ? [...livePhantoms, ...next] : next;
  const changed =
    merged.length !== latestLiveList.length ||
    merged.some((entry, index) => entry !== latestLiveList[index]);
  if (changed) useStore.getState().replaceConversations(merged, { fromServerSync: true });
}


function shellForSummary(summary: ConversationSummary): Conversation {
  return {
    id: summary.id,
    title: summary.title,
    createdAt: summary.createdAt,
    updatedAt: summary.updatedAt,
    providerId: summary.providerId ?? '',
    model: summary.model ?? '',
    workspaceId: summary.workspaceId,
    councilId: summary.councilId,
    councilRole: summary.councilRole,
    councilAgentId: summary.councilAgentId,
    rev: summary.rev,
    settings: mergeServerSettings(summary.settings),
    ...(summary.compaction !== undefined ? { compaction: summary.compaction } : {}),
    ...(summary.liveContext !== undefined ? { liveContext: summary.liveContext } : {}),
    turns: [],
    turnsLoaded: false,
  };
}


const hydrating = new Map<string, Promise<void>>();


async function initConversationSync(): Promise<void> {
  if (syncReady || typeof window === 'undefined') return;

  const legacy = readLegacyConversations().filter((entry) => !isPhantomConversation(entry));
  if (legacy.length > 0) {
    const acked = await syncConversations(legacy, []);
    if (acked) {
      clearLegacyConversations();
      const ackedIds = new Set(acked.map((entry) => entry.id));
      for (const entry of legacy) {
        if (!ackedIds.has(entry.id)) continue;
        recordConversationSynced(entry);
      }
    } else {
      useStore
        .getState()
        .showNotice('device.unreachableCache');
    }
  }

  await yieldToMain();
  const summaries = await fetchConversationSummaries();
  if (!summaries) {
    useStore
      .getState()
      .showNotice('device.unreachableLoad');
    syncReady = true;
    return;
  }

  const wantBodies = new Set<string>(generatingConversationIds());
  const openAtBoot = useStore.getState().activeId;
  if (openAtBoot) wantBodies.add(openAtBoot);

  const resolved = new Map<string, Conversation>();
  const toFetch: string[] = [];
  for (const summary of summaries) {
    serverKnownIds.add(summary.id);
    syncedTurnCount.set(summary.id, summary.turnCount);
    if (wantBodies.has(summary.id)) {
      toFetch.push(summary.id);
      continue;
    }
    const shell = shellForSummary(summary);
    resolved.set(summary.id, shell);
    syncedRef.set(summary.id, shell);
  }
  if (toFetch.length > 0) {
    const fetched = await Promise.all(toFetch.map((id) => fetchConversationDetail(id)));
    for (const convo of fetched) {
      if (!convo) continue;
      const clean = {
        ...convo,
        settings: mergeServerSettings(convo.settings),
        turns: dedupeTurns(convo.turns),
      };
      resolved.set(clean.id, clean);
      recordConversationSynced(clean);
    }
    for (const id of toFetch) {
      if (resolved.has(id)) continue;
      const summary = summaries.find((entry) => entry.id === id);
      if (summary) {
        const shell = shellForSummary(summary);
        resolved.set(id, shell);
        syncedRef.set(id, shell);
      }
    }
  }
  await yieldToMain();
  const merged = assembleMerged(summaries, resolved, []);
  useStore.getState().replaceConversations(merged);
  lastSyncSnapshot = merged;
  syncReady = true;
}

let markConversationsReady: () => void = () => undefined;

export const conversationsReady = new Promise<void>((resolve) => {
  markConversationsReady = resolve;
});

let markProvidersReady: () => void = () => undefined;

export const providersReady = new Promise<void>((resolve) => {
  markProvidersReady = resolve;
});


let providersLoadInFlight: Promise<void> | null = null;

let modelMetaInFlight: Promise<void> | null = null;
let modelMetaRetryAfter = 0;
let modelMetaFailStreak = 0;

let treeLoadInFlight: { workspaceId: string; promise: Promise<void> } | null = null;
let treeLoadedAt = 0;

const TREE_LOAD_MIN_GAP_MS = 4_000;


export function bootConversationSync(): Promise<void> {
  return initConversationSync().finally(() => markConversationsReady());
}


export async function refreshConversationList(): Promise<void> {
  if (typeof window === 'undefined') return;
  try {
    const resp = await fetch('/api/conversations');
    if (!resp.ok) return;
    const summaries = ((await resp.json()) as { conversations: ConversationSummary[] }).conversations;
    const state = useStore.getState();
    const known = new Set(state.conversations.map((entry) => entry.id));
    const fresh = summaries
      .filter((entry) => !known.has(entry.id))
      .map((entry) => {
        const shell = shellForSummary(entry);
        serverKnownIds.add(entry.id);
        syncedTurnCount.set(entry.id, entry.turnCount);
        syncedRef.set(entry.id, shell);
        return shell;
      });
    if (fresh.length > 0) {
      useStore.getState().replaceConversations([...state.conversations, ...fresh], {
        fromServerSync: true,
      });
    }
  } catch (error) {
    console.error('[sync:refreshConversationList]', error);
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => {
    for (const [conversationId, timer] of pendingConfigTimers.entries()) {
      window.clearTimeout(timer);
      pendingConfigTimers.delete(conversationId);
    }
    if (pendingConfigPayloads.size > 0) {
      const liveById = new Map(
        useStore.getState().conversations.map((entry) => [entry.id, entry]),
      );
      for (const [conversationId, queued] of pendingConfigPayloads.entries()) {
        pendingConfigPayloads.delete(conversationId);
        const sentInitial = !serverKnownIds.has(conversationId)
          ? liveById.get(conversationId)
          : undefined;
        const payload =
          sentInitial && !queued.initialConversation
            ? { ...queued, initialConversation: sentInitial }
            : queued;
        beaconPatchConversationConfig(conversationId, payload);
      }
    }
    flushPersist();
    if (syncReady && syncDirty && lastSyncSnapshot) {
      const batch = computeSyncBatch(lastSyncSnapshot);
      if (batch) {
        beaconSyncConversations(batch.upsert, batch.removeIds, batch.turnPatches, batch.metaPatches);
        for (const { conversationId, turnId } of batch.turnDeletions) {
          consumeTurnDeletions(conversationId, [turnId]);
        }
        for (const conversation of batch.upsert) {
          recordConversationSynced(conversation);
        }
        for (const id of batch.removeIds) {
          syncedRef.delete(id);
          syncedTurnMap.delete(id);
        }
      }
    }
  });
}

const savedImageStudio = storage.loadImageStudioModel();


let genTick: number | null = null;
let genPoll: number | null = null;

let genToken = 0;

function stopGenTimers(): void {
  if (genTick !== null) window.clearInterval(genTick);
  if (genPoll !== null) window.clearTimeout(genPoll);
  genTick = null;
  genPoll = null;
}

const IMAGE_GEN_POLL_MS = 4000;
const IMAGE_GEN_FIRST_POLL_MS = 2500;

export const useStore = create<AppState>((set, get) => ({
  providers: [],
  providersLoading: false,
  providersError: null,
  providerId: storage.loadProviderId(),
  model: storage.loadModel(),
  imageProviderId: savedImageStudio.providerId,
  imageModel: savedImageStudio.model,
  imageSizeMode: savedImageStudio.sizeMode,
  imageAspectRatio: savedImageStudio.aspectRatio,
  imagePixelWidth: savedImageStudio.pixelWidth,
  imagePixelHeight: savedImageStudio.pixelHeight,
  galleryImages: [],

  imageSessions: [],
  activeImageSessionId: storage.loadActiveImageSessionId(),
  imageRetentionDays: null,

  imageGen: { phase: 'idle', error: null, errorAt: null, elapsed: 0, sessionId: null },
  imageReferences: [],

  conversations: [],
  activeId: storage.loadActiveId() ?? '',

  agentWorkspaces: [],
  activeAgentWorkspaceId: null,
  pendingPermissions: [],
  pendingAskUser: [],
  pendingOperatorGates: [],
  pendingReviews: [],
  reviewHistory: [],
  reviewWindowOpen: false,
  reviewWindowCollapsed: false,

  view: storage.loadView(),
  sidebarCollapsed: storage.loadSidebarCollapsed(),
  reasoningOpen: {},
  sidebarWidth: storage.loadSidebarWidth(),
  settingsWidth: storage.loadSettingsWidth(),
  settingsOpen:
    storage.loadSettingsOpen() ??
    (typeof window !== 'undefined' && window.matchMedia('(min-width: 1024px)').matches),
  rightPanelMode: storage.loadRightPanelMode(),
  toolsBucketCatalog: [],
  disabledToolsBySession: {},
  shellListBySession: {},
  imagePickerWanted: false,
  imageStudioPromptWanted: null,
  diffPanelTurnId: storage.loadDiffPanelTurnId(),
  diffDockWidth: storage.loadDiffDockWidth(),
  theme: storage.loadTheme(),
  accent: storage.loadAccent(),
  customAccent: storage.loadCustomAccent(),
  density: storage.loadDensity(),
  ambient: storage.loadAmbient(),
  wallpaper: storage.loadWallpaper(),
  wallpaperAsset: readCachedWallpaperAsset(),
  wallpaperLoaded: false,
  wallpaperUploading: false,
  wallpaperOptimizing: false,
  reduceMotion: storage.loadReduceMotion(),
  confirmDel: storage.loadConfirmDel(),
  gateAutoDecision: storage.loadGateAutoDecision(),
  shellKind: storage.loadShellKind(),
  autoContinueConfig: storage.loadAutoContinueConfig(),
  autoContinuePending: {},
  pendingConfirmDelete: null,
  fontScale: 1,
  contextScale: storage.loadContextScale(),
  contextWidth: storage.loadContextWidth(),
  fontFamily: storage.loadFontFamily(),
  modelMeta: {},
  searchQuery: '',
  notices: [],
  noticeHistory: [],
  noticeHistoryExpanded: false,
  composerRole: 'user',
  composerQueuedFiles: [],
  genRunning: storage.loadGenRunning(),
  genStartedAt: storage.loadGenStartedAt(),
  compactingId: null,
  liveContext: {},
  workspacePeerSessions: [],
  stoppedRuns: {},
  pendingSteers: {},
  crashedRuns: {},
  pendingSettings: {
    ...mergeServerSettings(storage.loadPendingSettings()),
    enforcement: { ...DEFAULT_SETTINGS.enforcement },
    probation: { ...DEFAULT_SETTINGS.probation },
  },
  addonEvent: null,
  pushAddonEvent: (event) => set({ addonEvent: event }),

  loadProviders: async () => {
    if (providersLoadInFlight) return providersLoadInFlight;
    providersLoadInFlight = (async () => {
      set({ providersLoading: true, providersError: null });
      try {
        const { fetchProviders } = await import('../lib/api');
        const providers = await fetchProviders();
        const current = get().providerId;

        const stillValid = providers.some((provider) => provider.id === current);
        const usable = providers.filter((provider) => provider.hasServerKey || !provider.builtIn);
        const fallback = usable[0] ?? providers[0];
        const providerId = stillValid ? current : (fallback?.id ?? '');

        const provider = providers.find((entry) => entry.id === providerId);
        const model = (stillValid ? get().model : '') || provider?.models[0] || '';
        storage.saveProviderId(providerId);
        storage.saveModel(model);

        const { imageProviderId, imageModel } = get();
        const imageValid = providers.some((entry) => entry.id === imageProviderId);

        set({ providers, providerId, model, providersLoading: false });
        if (Object.keys(get().modelMeta).length === 0) {
          void get().ensureModelMeta();
        }
        if (!imageValid && (imageProviderId || imageModel)) {
          get().setImageStudioModel('', '');
        }
      } catch (error) {
        set({
          providersLoading: false,
          providersError:
            error instanceof Error
              ? error.message
              : 'Could not reach the local proxy. Is `npm run dev` running?',
        });
      } finally {
        providersLoadInFlight = null;
        markProvidersReady();
      }
    })();
    return providersLoadInFlight;
  },

  ensureModelMeta: async () => {
    if (Object.keys(get().modelMeta).length > 0) {
      return;
    }
    if (modelMetaInFlight) {
      await modelMetaInFlight;
      return;
    }
    if (Date.now() < modelMetaRetryAfter) {
      return;
    }
    modelMetaInFlight = (async () => {
      try {
        const { fetchModelMetadata } = await import('../lib/api');
        const nextMeta = (await fetchModelMetadata()) as Record<string, ModelMeta>;
        if (!nextMeta || typeof nextMeta !== 'object' || Object.keys(nextMeta).length === 0) {
          throw new Error('Model metadata catalogue is empty');
        }
        modelMetaFailStreak = 0;
        modelMetaRetryAfter = 0;
        set({ modelMeta: nextMeta });
      } catch (error) {
        modelMetaFailStreak = Math.min(modelMetaFailStreak + 1, 5);
        const backoffMs = Math.min(30_000, 2_000 * 2 ** (modelMetaFailStreak - 1));
        modelMetaRetryAfter = Date.now() + backoffMs;
        const detail = error instanceof Error ? error.message : String(error);
        console.error('[modelMeta] ensureModelMeta failed:', error);
        get().showNotice('metadata.loadFailed', { detail });
      } finally {
        modelMetaInFlight = null;
      }
    })();
    await modelMetaInFlight;
  },

  setProvider: (providerId, model) => {
    const provider = get().providers.find((entry) => entry.id === providerId);
    const nextModel = model ?? provider?.models[0] ?? '';
    set({ providerId, model: nextModel });
    storage.saveProviderId(providerId);
    storage.saveModel(nextModel);
    const conversation = get().activeConversation();
    if (conversation) {
      const now = Date.now();
      const next = get().conversations.map((entry) =>
        entry.id === conversation.id
          ? {
              ...entry,
              providerId,
              model: nextModel,
              rev: (entry.rev ?? 0) + 1,
              updatedAt: Math.max(now, entry.updatedAt + 1),
            }
          : entry,
      );
      settingsDirtyIds.add(conversation.id);
      set({ conversations: next });
      void commitConfigToServer(conversation.id, { providerId, model: nextModel }, { immediate: true });
    }
  },

  setImageStudioModel: (providerId, model) => {
    set({ imageProviderId: providerId, imageModel: model });
    storage.saveImageStudioModel({
      providerId,
      model,
      sizeMode: get().imageSizeMode,
      aspectRatio: get().imageAspectRatio,
      pixelWidth: get().imagePixelWidth,
      pixelHeight: get().imagePixelHeight,
    });
  },

  setImageStudioOutput: (patch) => {
    const next = {
      providerId: get().imageProviderId,
      model: get().imageModel,
      sizeMode: patch.sizeMode ?? get().imageSizeMode,
      aspectRatio: patch.aspectRatio ?? get().imageAspectRatio,
      pixelWidth: patch.pixelWidth ?? get().imagePixelWidth,
      pixelHeight: patch.pixelHeight ?? get().imagePixelHeight,
    };
    set({
      imageSizeMode: next.sizeMode,
      imageAspectRatio: next.aspectRatio,
      imagePixelWidth: next.pixelWidth,
      imagePixelHeight: next.pixelHeight,
    });
    storage.saveImageStudioModel(next);
  },

  loadGallery: async () => {
    try {
      const { fetchGallery } = await import('../lib/api');
      set({ galleryImages: await fetchGallery() });
    } catch {
    }
  },

  
  pushGalleryUrls: (urls) => {
    if (urls.length === 0) return;
    const current = get().galleryImages;
    const next = [...current, ...urls.filter((url) => !current.includes(url))];
    set({ galleryImages: next });
  },

  addToGallery: async (urls) => {
    const current = get().galleryImages;
    const next = [...current, ...urls.filter((url) => !current.includes(url))];
    set({ galleryImages: next });
    try {
      const { saveGallery } = await import('../lib/api');
      await saveGallery(next);
      if (urls.length === 1) get().showNotice('gallery.savedOne');
      else get().showNotice('gallery.savedMany', { count: urls.length });
    } catch {
      get().showNotice('gallery.saveFailed');
    }
  },

  removeFromGallery: async (url) => {
    const next = get().galleryImages.filter((entry) => entry !== url);
    set({ galleryImages: next });
    try {
      const { saveGallery } = await import('../lib/api');
      await saveGallery(next);
    } catch {
      get().showNotice('gallery.updateFailed');
    }
  },

  moveGalleryImage: async (url, direction) => {
    const current = [...get().galleryImages];
    const index = current.indexOf(url);
    const target = index + direction;
    if (index === -1 || target < 0 || target >= current.length) return;
    [current[index], current[target]] = [current[target], current[index]];
    set({ galleryImages: current });
    try {
      const { saveGallery } = await import('../lib/api');
      await saveGallery(current);
    } catch {
      get().showNotice('gallery.reorderFailed');
    }
  },

  reorderGalleryImages: async (from, to) => {
    const current = [...get().galleryImages];
    if (from < 0 || to < 0 || from >= current.length || to >= current.length || from === to) return;
    const [moved] = current.splice(from, 1);
    current.splice(to, 0, moved);
    set({ galleryImages: current });
    try {
      const { saveGallery } = await import('../lib/api');
      await saveGallery(current);
    } catch {
      get().showNotice('gallery.reorderFailed');
    }
  },

  loadImageSessions: async () => {
    try {
      const { fetchImageSessions } = await import('../lib/api');
      const sessions = await fetchImageSessions();
      const active = get().activeImageSessionId;
      set({
        imageSessions: sessions,
        activeImageSessionId: active && sessions.some((s) => s.id === active) ? active : null,
      });
      if (active && !sessions.some((s) => s.id === active)) {
        storage.saveActiveImageSessionId(null);
      }
    } catch {
    }
  },

  createImageSession: async (label) => {
    const { createImageSession } = await import('../lib/api');
    const session = await createImageSession(label);
    set({
      imageSessions: [session, ...get().imageSessions],
      activeImageSessionId: session.id,
    });
    storage.saveActiveImageSessionId(session.id);
    return session.id;
  },

  selectImageSession: (id) => {
    set({ activeImageSessionId: id });
    storage.saveActiveImageSessionId(id);
  },

  deleteImageSession: async (id) => {
    try {
      const { deleteImageSession: deleteSession } = await import('../lib/api');
      await deleteSession(id);
      const next = get().imageSessions.filter((session) => session.id !== id);
      const activeCleared = get().activeImageSessionId === id;
      set({
        imageSessions: next,
        ...(activeCleared ? { activeImageSessionId: null } : {}),
      });
      if (activeCleared) storage.saveActiveImageSessionId(null);
      get().showNotice('imageSession.deleted');
    } catch (error) {
      get().showNotice('imageSession.deleteFailed', undefined, {
        detail: error instanceof Error ? error.message : undefined,
      });
    }
  },

  renameImageSession: async (id, label) => {
    const trimmed = label.trim();
    if (!trimmed) return;
    const { renameImageSession: renameSession } = await import('../lib/api');
    const previous = get().imageSessions.find((session) => session.id === id);
    set({
      imageSessions: get().imageSessions.map((session) =>
        session.id === id ? { ...session, label: trimmed } : session,
      ),
    });
    try {
      await renameSession(id, trimmed);
    } catch (error) {
      if (previous) {
        set({
          imageSessions: get().imageSessions.map((session) =>
            session.id === id ? previous : session,
          ),
        });
      }
      get().showNotice('imageSession.renameFailed', undefined, {
        detail: error instanceof Error ? error.message : undefined,
      });
    }
  },

  addItemsToSession: async (items, targetSessionId) => {
    const { appendImageSessionItems } = await import('../lib/api');
    let sessionId: string | null = targetSessionId ?? null;
    if (!sessionId || !get().imageSessions.some((s) => s.id === sessionId)) {
      sessionId = get().activeImageSessionId;
    }
    try {
      if (!sessionId || !get().imageSessions.some((s) => s.id === sessionId)) {
        const firstPrompt = items[0]?.prompt ?? '';
        const label = firstPrompt
          ? firstPrompt.replace(/\s+/g, ' ').trim().slice(0, 40)
          : undefined;
        sessionId = await get().createImageSession(label);
      }
      const saved = items.map((item) => ({ ...item, savedAt: new Date().toISOString() }));
      const session = await appendImageSessionItems(sessionId, saved);
      set({
        imageSessions: get()
          .imageSessions.map((entry) => (entry.id === sessionId ? session : entry))
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
      });
    } catch (error) {
      get().showNotice('imageSession.recordFailed', undefined, {
        detail: error instanceof Error ? error.message : undefined,
      });
    }
  },

  startImageGeneration: async (input) => {
    if (get().imageGen.phase !== 'idle') return;
    let sessionId = get().activeImageSessionId;
    if (!sessionId || !get().imageSessions.some((s) => s.id === sessionId)) {
      sessionId = await get().createImageSession();
    }
    const token = ++genToken;
    set({ imageGen: { phase: 'submitting', error: null, errorAt: null, elapsed: 0, sessionId } });

    const { submitImageTask, pollImageTask } = await import('../lib/api');
    try {
      const taskId = await submitImageTask(input);
      if (token !== genToken) return;
      set({ imageGen: { ...get().imageGen, phase: 'generating' } });
      genTick = window.setInterval(() => {
        const gen = get().imageGen;
        if (gen.phase === 'generating') {
          set({ imageGen: { ...gen, elapsed: gen.elapsed + 1 } });
        }
      }, 1000);

      const poll = async (): Promise<void> => {
        if (token !== genToken) return;
        try {
          const result = await pollImageTask(taskId);
          if (token !== genToken) return;
          if (result.status === 'SUCCEED') {
            stopGenTimers();
            if (result.images.length > 0) {
              await get().addItemsToSession(
                result.images.map((url) => ({
                  url,
                  taskId,
                  prompt: input.prompt,
                  model: input.model,
                  provider:
                    get().providers.find((entry) => entry.id === input.providerId)?.label ?? '',
                })),
                sessionId,
              );
            }
            const hadError = get().imageGen.error;
            set({
              imageGen: { phase: 'idle', error: null, errorAt: null, elapsed: 0, sessionId: null },
            });
            if (!hadError) {
              get().showNotice('image.savedToSession', undefined, result.note ? { detail: result.note } : undefined);
            }
          } else if (result.status === 'FAILED') {
            stopGenTimers();
            set({
              imageGen: {
                phase: 'idle',
                error: result.error ?? 'The provider reported that generation failed.',
                errorAt: Date.now(),
                elapsed: 0,
                sessionId,
              },
            });
          } else {
            genPoll = window.setTimeout(() => void poll(), IMAGE_GEN_POLL_MS);
          }
        } catch (cause) {
          stopGenTimers();
          set({
            imageGen: {
              phase: 'idle',
              error: cause instanceof Error ? cause.message : 'Polling the task failed.',
              errorAt: Date.now(),
              elapsed: 0,
              sessionId,
            },
          });
        }
      };
      genPoll = window.setTimeout(() => void poll(), IMAGE_GEN_FIRST_POLL_MS);
    } catch (cause) {
      stopGenTimers();
      set({
        imageGen: {
          phase: 'idle',
          error: cause instanceof Error ? cause.message : 'Could not start the generation.',
          errorAt: Date.now(),
          elapsed: 0,
          sessionId,
        },
      });
    }
  },

  cancelImageGeneration: () => {
    genToken += 1;
    stopGenTimers();
    set({ imageGen: { phase: 'idle', error: null, errorAt: null, elapsed: 0, sessionId: null } });
  },

  clearImageGenError: () => {
    set({ imageGen: { ...get().imageGen, error: null, errorAt: null } });
  },

  addImageReferences: (entries) => {
    if (entries.length === 0) return;
    set({ imageReferences: [...get().imageReferences, ...entries] });
  },

  removeImageReference: (index) => {
    set({ imageReferences: get().imageReferences.filter((_, i) => i !== index) });
  },

  replaceImageReference: (index, entry) => {
    set({ imageReferences: get().imageReferences.map((value, i) => (i === index ? entry : value)) });
  },

  clearImageReferences: () => {
    set({ imageReferences: [] });
  },

  loadImageSettings: async () => {
    try {
      const { fetchImageSettings } = await import('../lib/api');
      const settings = await fetchImageSettings();
      set({ imageRetentionDays: settings.imageRetentionDays });
    } catch {
    }
  },

  setImageRetentionDays: async (days) => {
    const previous = get().imageRetentionDays;
    set({ imageRetentionDays: days });
    try {
      const { saveImageSettings } = await import('../lib/api');
      await saveImageSettings({ imageRetentionDays: days });
    } catch {
      set({ imageRetentionDays: previous });
      get().showNotice('settings.retentionSaveFailed');
    }
  },

  loadAgentWorkspaces: async (sessionId) => {
    try {
      const { fetchAgentWorkspaces } = await import('../lib/api');
      const { workspaces, activeId } = await fetchAgentWorkspaces(sessionId);
      set({ agentWorkspaces: workspaces, activeAgentWorkspaceId: activeId });
    } catch {
    }
  },

  addAgentWorkspace: async (path, label, sessionId) => {
    const { addAgentWorkspace: addWorkspace, setActiveAgentWorkspace: setActive } =
      await import('../lib/api');
    const workspace = await addWorkspace(path, label);
    await setActive(workspace.id, sessionId);
    set({
      agentWorkspaces: [
        ...get().agentWorkspaces.filter((entry) => entry.id !== workspace.id),
        workspace,
      ],
      activeAgentWorkspaceId: workspace.id,
    });
    return workspace;
  },

  removeAgentWorkspace: async (id) => {
    const { deleteAgentWorkspace } = await import('../lib/api');
    await deleteAgentWorkspace(id);
    const cleared = get().activeAgentWorkspaceId === id;
    set({
      agentWorkspaces: get().agentWorkspaces.filter((entry) => entry.id !== id),
      ...(cleared ? { activeAgentWorkspaceId: null } : {}),
    });
  },

  setActiveAgentWorkspace: async (id, sessionId) => {
    const { setActiveAgentWorkspace: setActive } = await import('../lib/api');
    await setActive(id, sessionId);
    set({ activeAgentWorkspaceId: id });
    if (sessionId) {
      const conversation = get().conversations.find((entry) => entry.id === sessionId);
      if (conversation && conversation.workspaceId !== id) {
        get().patchConversation(sessionId, { workspaceId: id });
      }
    }
  },


  treeView: null,
  treeRules: null,
  treePanelOpen: storage.loadTreePanelOpen(),
  treePanelCollapsed: false,
  treePanelGeometry: storage.loadTreePanelGeometry(),

  loadTreeView: async (workspaceId, options) => {
    if (!workspaceId) {
      set({ treeView: null, treeRules: null });
      return;
    }
    if (treeLoadInFlight && treeLoadInFlight.workspaceId === workspaceId) {
      return treeLoadInFlight.promise;
    }
    const view = get().treeView;
    if (
      options?.force !== true &&
      view?.workspaceId === workspaceId &&
      Date.now() - treeLoadedAt < TREE_LOAD_MIN_GAP_MS
    ) {
      return;
    }
    const load = (async () => {
      try {
        const { fetchTreeSnapshot, fetchTreeRules } = await import('../lib/api');
        const [nextView, rules] = await Promise.all([
          fetchTreeSnapshot(workspaceId),
          fetchTreeRules(workspaceId),
        ]);
        set({ treeView: nextView, treeRules: rules });
        treeLoadedAt = Date.now();
      } catch (error) {
        console.error('[tree] loadTreeView failed:', error);
        const current = get().treeView;
        if (current?.workspaceId === workspaceId) {
          set({ treeView: { ...current, refreshing: false } });
        } else {
          set({ treeView: null, treeRules: null });
        }
      }
    })();
    treeLoadInFlight = { workspaceId, promise: load };
    try {
      await load;
    } finally {
      if (treeLoadInFlight?.promise === load) treeLoadInFlight = null;
    }
  },

  applyTreeDelta: (workspaceId, delta) => {
    const view = get().treeView;
    if (!view || view.workspaceId !== workspaceId) return;

    if (
      delta.op === 'rebuild' ||
      delta.version < view.version ||
      delta.version > view.version + 1
    ) {
      void get().loadTreeView(workspaceId, { force: true });
      return;
    }

    
    const parts = delta.relPath.split('/').filter(Boolean);
    if (parts.length === 0) {
      void get().loadTreeView(workspaceId, { force: true });
      return;
    }
    const parentParts = parts.slice(0, -1);
    const clonedRoot: TreeNodeInfo = {
      ...view.root,
      children: view.root.children.slice(),
    };
    let parent = clonedRoot;
    let valid = true;
    for (const part of parentParts) {
      const dirIndex = parent.children.findIndex(
        (child) => child.name === part && child.kind === 'dir',
      );
      if (dirIndex === -1) {
        valid = false;
        break;
      }
      const existingDir = parent.children[dirIndex];
      const clonedDir: TreeNodeInfo = {
        ...existingDir,
        children: existingDir.children.slice(),
      };
      parent.children[dirIndex] = clonedDir;
      parent = clonedDir;
    }
    if (!valid) {
      void get().loadTreeView(workspaceId);
      return;
    }

    const name = parts[parts.length - 1];
    const index = parent.children.findIndex((child) => child.name === name);

    if (delta.op === 'remove') {
      if (index !== -1) parent.children.splice(index, 1);
    } else if (delta.node) {
      const node = delta.node;
      if (index === -1) {
        const insertAt = parent.children.findIndex(
          (child) => child.kind === 'file' || child.name.localeCompare(name) > 0,
        );
        if (insertAt === -1) parent.children.push(node);
        else parent.children.splice(insertAt, 0, node);
      } else {
        parent.children[index] = node;
      }
    } else if (index === -1) {
      const node: TreeNodeInfo = {
        name,
        relPath: delta.relPath,
        kind: delta.kind,
        children: [],
        size: 0,
        mtimeMs: Date.now(),
      };
      const insertAt = parent.children.findIndex(
        (child) => child.kind === 'file' || child.name.localeCompare(name) > 0,
      );
      if (insertAt === -1) parent.children.push(node);
      else parent.children.splice(insertAt, 0, node);
    }

    set({
      treeView: {
        ...view,
        root: clonedRoot,
        version: delta.version,
      },
    });
  },

  refreshTreeView: async (workspaceId) => {
    try {
      const { refreshWorkspaceTree } = await import('../lib/api');
      const view = await refreshWorkspaceTree(workspaceId);
      set({ treeView: view });
    } catch {
      get().showNotice('tree.refreshFailed');
    }
  },

  loadTreeRules: async (workspaceId) => {
    try {
      const { fetchTreeRules } = await import('../lib/api');
      set({ treeRules: await fetchTreeRules(workspaceId) });
    } catch {
    }
  },

  saveTreeRules: async (workspaceId, rules) => {
    try {
      const { saveTreeRules } = await import('../lib/api');
      const applied = await saveTreeRules(workspaceId, rules);
      set({ treeRules: applied });
      get().showNotice('tree.rulesSaved');
      void get().refreshTreeView(workspaceId);
    } catch (error) {
      get().showNotice('tree.rulesSaveFailed', undefined, {
        detail: error instanceof Error ? error.message : undefined,
      });
    }
  },

  setTreePanelOpen: (open) => {
    set({ treePanelOpen: open });
    storage.saveTreePanelOpen(open);
  },

  setTreePanelCollapsed: (collapsed) => {
    set({ treePanelCollapsed: collapsed });
  },

  setTreePanelGeometry: (geometry) => {
    set({ treePanelGeometry: geometry });
    storage.saveTreePanelGeometry(geometry);
  },

  pushPermissionRequest: (request) => {
    if (!request.id) return;
    if (get().pendingPermissions.some((entry) => entry.id === request.id)) return;
    set({ pendingPermissions: [...get().pendingPermissions, request] });
  },

  removePermissionRequest: (id) => {
    set({ pendingPermissions: get().pendingPermissions.filter((entry) => entry.id !== id) });
  },

  resolvePermissionRequest: async (id, approve, remember, reason) => {
    const { decideAgentPermission } = await import('../lib/api');
    try {
      await decideAgentPermission(id, approve, remember, reason);
    } catch (error) {
      get().showNotice('permission.decideFailed', undefined, {
        detail: error instanceof Error ? error.message : undefined,
      });
    }
    get().removePermissionRequest(id);
  },

  pushAskUserRequest: (request) => {
    if (!request.id) return;
    if (get().pendingAskUser.some((entry) => entry.id === request.id)) return;
    set({ pendingAskUser: [...get().pendingAskUser, request] });
  },

  removeAskUserRequest: (id) => {
    set({ pendingAskUser: get().pendingAskUser.filter((entry) => entry.id !== id) });
  },

  setPendingAskUser: (requests) => {
    set({ pendingAskUser: requests });
  },

  submitAskUserAnswers: async (id, answers) => {
    const { answerAgentQuestions } = await import('../lib/api');
    try {
      await answerAgentQuestions(id, answers);
    } catch (error) {
      get().showNotice('ask.deliverFailed', undefined, {
        detail: error instanceof Error ? error.message : undefined,
      });
      return;
    }
    get().removeAskUserRequest(id);
  },

  pushOperatorGate: (request) => {
    if (!request.id) return;
    if (get().pendingOperatorGates.some((entry) => entry.id === request.id)) return;
    set({ pendingOperatorGates: [...get().pendingOperatorGates, request] });
  },

  removeOperatorGate: (id) => {
    set({ pendingOperatorGates: get().pendingOperatorGates.filter((entry) => entry.id !== id) });
  },

  setPendingOperatorGates: (requests) => {
    set({ pendingOperatorGates: requests });
  },

  resolveOperatorGate: async (id, verdict, reason, updatedContract, updatedContracts) => {
    const gate = get().pendingOperatorGates.find((entry) => entry.id === id);
    const { decideOperatorGate, fetchTodos } = await import('../lib/api');
    try {
      await decideOperatorGate(id, verdict, reason, updatedContract, updatedContracts);
    } catch (error) {
      const detail = error instanceof Error ? error.message : undefined;
      if (!detail || !/not found or already resolved/i.test(detail)) {
        get().showNotice('gate.decideFailed', undefined, { detail });
        return;
      }
    }
    get().removeOperatorGate(id);
    if (
      (gate?.kind === 'todo_contract_review' ||
        gate?.kind === 'todo_delivery_review' ||
        gate?.kind === 'todo_scope_add_review') &&
      gate.sessionId
    ) {
      try {
        const fresh = await fetchTodos(gate.sessionId);
        get().setConversationTodos(gate.sessionId, fresh);
      } catch (error) {
        get().showNotice('todo.loadFailed', undefined, {
          detail: error instanceof Error ? error.message : undefined,
        });
      }
    }
  },

  pushReviewRequest: (request) => {
    if (!request.id) return;
    if (get().pendingReviews.some((entry) => entry.id === request.id)) return;
    const filtered = request.sessionId
      ? get().pendingReviews.filter((entry) => entry.sessionId !== request.sessionId)
      : get().pendingReviews;
    const dockedToReview = get().settingsOpen && get().rightPanelMode === 'review';
    set({
      pendingReviews: [...filtered, request],
      reviewWindowCollapsed: false,
      ...(dockedToReview ? {} : { reviewWindowOpen: true }),
    });
  },

  removeReviewRequest: (id, resolution) => {
    const found = get().pendingReviews.find((entry) => entry.id === id);
    const nextPending = get().pendingReviews.filter((entry) => entry.id !== id);
    const nextHistory =
      found && resolution && !resolution.aborted
        ? [
            {
              ...found,
              decidedAt: Date.now(),
              status: resolution.status,
              reason: resolution.reason,
            },
            ...get().reviewHistory.filter((entry) => entry.id !== id),
          ].slice(0, 30)
        : get().reviewHistory;
    set({
      pendingReviews: nextPending,
      reviewHistory: nextHistory,
      ...(nextPending.length === 0 ? { reviewWindowOpen: false } : {}),
    });
  },

  setPendingReviews: (requests) => {
    const prevIds = new Set(get().pendingReviews.map((entry) => entry.id));
    const decidedIds = new Set(get().reviewHistory.map((entry) => entry.id));
    const hasFreshArrival = requests.some(
      (entry) => !prevIds.has(entry.id) && !decidedIds.has(entry.id),
    );
    const dockedToReview = get().settingsOpen && get().rightPanelMode === 'review';
    set({
      pendingReviews: requests,
      ...(hasFreshArrival && !dockedToReview
        ? { reviewWindowOpen: true, reviewWindowCollapsed: false }
        : {}),
    });
  },

  resolveReviewRequest: async (id, status, reason) => {
    const { decideReviewUserApi } = await import('../lib/api');
    try {
      await decideReviewUserApi(id, status, reason);
    } catch (error) {
      get().showNotice('review.decideFailed', undefined, {
        detail: error instanceof Error ? error.message : undefined,
      });
      return;
    }
    get().removeReviewRequest(id, { status, reason: reason || undefined });
  },

  setReviewWindowOpen: (open) => {
    set({
      reviewWindowOpen: open,
      ...(open ? { reviewWindowCollapsed: false } : {}),
    });
  },

  toggleReviewWindow: () => {
    const next = !get().reviewWindowOpen;
    set({
      reviewWindowOpen: next,
      ...(next ? { reviewWindowCollapsed: false } : {}),
    });
  },

  setReviewWindowCollapsed: (collapsed) => {
    set({ reviewWindowCollapsed: collapsed });
  },

  openReviewPanelInDock: () => {
    set({
      settingsOpen: true,
      rightPanelMode: 'review',
      reviewWindowOpen: false,
    });
    storage.saveSettingsOpen(true);
    storage.saveRightPanelMode('review');
  },

  clearReviewHistory: (sessionId) => {
    set({
      reviewHistory: sessionId
        ? get().reviewHistory.filter((entry) => entry.sessionId && entry.sessionId !== sessionId)
        : [],
    });
  },

  setModel: (model) => {
    set({ model });
    storage.saveModel(model);
    const conversation = get().activeConversation();
    if (conversation) {
      const now = Date.now();
      const next = get().conversations.map((entry) =>
        entry.id === conversation.id
          ? {
              ...entry,
              model,
              rev: (entry.rev ?? 0) + 1,
              updatedAt: Math.max(now, entry.updatedAt + 1),
            }
          : entry,
      );
      settingsDirtyIds.add(conversation.id);
      set({ conversations: next });
      void commitConfigToServer(conversation.id, { model }, { immediate: true });
    }
  },

  newConversation: (options) => {
    const { providerId, model, pendingSettings } = get();
    const conversation = makeConversation({
      providerId: options?.providerId ?? providerId,
      model: options?.model ?? model,
      categoryId: options?.categoryId,
      workspaceId: options?.workspaceId,
      councilId: options?.councilId,
      councilRole: options?.councilRole,
      councilAgentId: options?.councilAgentId,
    });
    conversation.settings = {
      ...pendingSettings,
      enforcement: { ...DEFAULT_SETTINGS.enforcement },
      probation: { ...DEFAULT_SETTINGS.probation },
    };
    const next = [conversation, ...get().conversations];
    set({ conversations: next, activeId: conversation.id, view: 'playground' });
    persist(next);
    storage.saveActiveId(conversation.id);
    storage.saveView('playground');
    // 2026-10 BUGFIX: the '+' picker set only conversation.workspaceId — the
    if (options?.workspaceId) {
      void get().setActiveAgentWorkspace(options.workspaceId, conversation.id);
    }
    return conversation.id;
  },

  selectConversation: (id) => {
    const conversation = get().conversations.find((entry) => entry.id === id);
    const patch: Partial<AppState> = { activeId: id, view: 'playground' as ViewId };
    if (conversation) {
      if (conversation.providerId) {
        patch.providerId = conversation.providerId;
        storage.saveProviderId(conversation.providerId);
      }
      if (conversation.model) {
        patch.model = conversation.model;
        storage.saveModel(conversation.model);
      }
    }
    set(patch);
    storage.saveActiveId(id);
    storage.saveView('playground');
  },

  deleteConversation: (id) => {
    if (get().confirmDel) {
      set({ pendingConfirmDelete: id });
      return;
    }
    get().executeDeleteConversation(id);
  },
  executeDeleteConversation: (id) => {
    if (get().compactingId === id) {
      abortCompaction(id);
      set({ compactingId: null });
    }
    pendingDeletions.add(id);
    const deleted = get().conversations.find((conversation) => conversation.id === id);
    const councilId = deleted?.councilId;
    const councilSubs = (councilId && deleted?.councilRole === 'main')
      ? get().conversations.filter(
          (conversation) => conversation.councilId === councilId && conversation.councilRole === 'sub',
        )
      : [];
    const dropped = councilSubs.map((conversation) => conversation.id);
    for (const subId of dropped) {
      pendingDeletions.add(subId);
      configuredConversationIds.delete(subId);
      settingsDirtyIds.delete(subId);
    }
    configuredConversationIds.delete(id);
    settingsDirtyIds.delete(id);
    const next = get().conversations.filter((conversation) => !pendingDeletions.has(conversation.id));
    const currentActiveId = get().activeId ?? '';
    const activeId = (currentActiveId === id || dropped.includes(currentActiveId))
      ? newestConversationId(next)
      : get().activeId;
    set({ conversations: next, activeId });
    persist(next);
    storage.saveActiveId(activeId);
  },
  confirmPendingDelete: () => {
    const id = get().pendingConfirmDelete;
    if (!id) return;
    set({ pendingConfirmDelete: null });
    get().executeDeleteConversation(id);
  },
  cancelPendingDelete: () => set({ pendingConfirmDelete: null }),

  renameConversation: (id, title) => {
    withLoadedBody(id, () => {
      const next = get().conversations.map((conversation) =>
        conversation.id === id
          ? {
              ...conversation,
              title: title.trim() || 'New chat',
              // Prevents stale sync from overwriting renamed sessions. The bump also moves
              updatedAt: Date.now(),
              rev: (conversation.rev ?? 0) + 1,
            }
          : conversation,
      );
      set({ conversations: next });
      persist(next);
    });
  },

  setCompaction: (id, compaction) => {
    const next = get().conversations.map((conversation) =>
      conversation.id === id
        ? {
            ...conversation,
            compaction,
            rev: (conversation.rev ?? 0) + 1,
            updatedAt: Math.max(Date.now(), conversation.updatedAt + 1),
          }
        : conversation,
    );
    settingsDirtyIds.add(id);
    set({ conversations: next });
    void commitConfigToServer(
      id,
      { hasCompaction: true, compaction: compaction ?? null },
      { immediate: true },
    );
  },

  deleteCompactionCheckpoint: async (conversationId, target) => {
    const conversation = get().conversations.find((entry) => entry.id === conversationId);
    if (!conversation) return;
    const compaction = conversation.compaction;
    const checkpoints = getCompactionCheckpoints(compaction);
    const targetTurn = target.turnId
      ? conversation.turns.find((turn) => turn.id === target.turnId)
      : undefined;
    const targetIndex =
      typeof target.checkpointIndex === 'number' && target.checkpointIndex > 0
        ? Math.trunc(target.checkpointIndex)
        : typeof targetTurn?.compactionMeta?.checkpointIndex === 'number' &&
            targetTurn.compactionMeta.checkpointIndex > 0
          ? Math.trunc(targetTurn.compactionMeta.checkpointIndex)
          : undefined;

    let matchedCheckpoint = target.checkpointId
      ? checkpoints.find((cp) => cp.id === target.checkpointId)
      : undefined;
    if (!matchedCheckpoint && targetIndex !== undefined) {
      matchedCheckpoint =
        checkpoints.find((cp) => typeof cp.index === 'number' && Math.trunc(cp.index) === targetIndex) ??
        checkpoints[targetIndex - 1];
    }
    if (!matchedCheckpoint && targetTurn && checkpoints.length === 1) {
      matchedCheckpoint = checkpoints[0];
    }

    const matchedIndex = matchedCheckpoint
      ? typeof matchedCheckpoint.index === 'number' && matchedCheckpoint.index > 0
        ? Math.trunc(matchedCheckpoint.index)
        : checkpoints.findIndex((cp) => cp.id === matchedCheckpoint!.id) + 1
      : targetIndex;

    const matchingTurnIds = new Set<string>();
    if (target.turnId && conversation.turns.some((turn) => turn.id === target.turnId)) {
      matchingTurnIds.add(target.turnId);
    }
    if (matchedIndex !== undefined) {
      for (const turn of conversation.turns) {
        if (turn.kind !== 'compaction') continue;
        if (
          typeof turn.compactionMeta?.checkpointIndex === 'number' &&
          Math.trunc(turn.compactionMeta.checkpointIndex) === matchedIndex
        ) {
          matchingTurnIds.add(turn.id);
        }
      }
    }
    if (matchingTurnIds.size === 0 && matchedCheckpoint && checkpoints.length === 1) {
      for (const turn of conversation.turns) {
        if (turn.kind === 'compaction') matchingTurnIds.add(turn.id);
      }
    }

    if (matchedCheckpoint && compaction) {
      const remaining = checkpoints.filter((cp) => cp.id !== matchedCheckpoint!.id);
      if (remaining.length === 0) {
        get().setCompaction(conversationId, undefined);
      } else {
        const cleanGlobalExcluded = (compaction.excludedSections ?? []).filter(
          (sec) => typeof sec === 'string' && sec.trim().length > 0,
        );
        const remainingCovered = [...new Set(remaining.flatMap((cp) => cp.coveredTurnIds ?? []))];
        const summaryText =
          formatCumulativeSummary(remaining, cleanGlobalExcluded) ||
          formatAllCheckpointsSummary(remaining);
        const nextCompaction: ConversationCompaction = {
          ...compaction,
          summary: summaryText,
          coveredTurnIds: remainingCovered,
          createdAt: Math.max(Date.now(), (compaction.createdAt ?? 0) + 1),
          checkpoints: remaining,
          ...(cleanGlobalExcluded.length > 0 ? { excludedSections: cleanGlobalExcluded } : {}),
        };
        if (!cleanGlobalExcluded.length) {
          delete nextCompaction.excludedSections;
        }
        get().setCompaction(conversationId, nextCompaction);
      }
      await flushConfigSync(conversationId);
    }

    if (matchingTurnIds.size > 0) {
      await get().dropTurns(conversationId, [...matchingTurnIds]);
    } else if (matchedCheckpoint) {
      await get().recomputeContext(conversationId);
    }
  },

  deleteTurn: async (conversationId, turnId) => {
    const conversation = get().conversations.find((entry) => entry.id === conversationId);
    const index = conversation?.turns.findIndex((turn) => turn.id === turnId) ?? -1;
    if (!conversation || index < 0) return;
    const removed = conversation.turns[index];
    const drop = new Set<string>([turnId]);
    if (removed.role === 'user') {
      for (let i = index + 1; i < conversation.turns.length; i += 1) {
        const turn = conversation.turns[i];
        if (isGhostTurn(turn)) {
          drop.add(turn.id);
          continue;
        }
        if (turn.role === 'assistant') drop.add(turn.id);
        break;
      }
    }
    await get().dropTurns(conversationId, [...drop]);
  },

  dropTurns: async (conversationId, turnIds) => {
    if (turnIds.length === 0) return;
    const conversation = get().conversations.find((entry) => entry.id === conversationId);
    if (!conversation) return;
    const drop = new Set(turnIds);
    const droppingLiveCompaction =
      get().compactingId === conversationId &&
      conversation.turns.some((turn) => drop.has(turn.id) && turn.kind === 'compaction');
    if (droppingLiveCompaction) {
      abortCompaction(conversationId);
      set({ compactingId: null });
    }
    const turns = conversation.turns.filter((turn) => !drop.has(turn.id));
    if (turns.length === conversation.turns.length) return;
    markTurnsTombstone([...drop]);
    // regenerate→second-tab→two-replies bug). The sync batch turns these into
    rememberTurnDeletion(conversationId, [...drop]);
    // Prevent deleted turns from reappearing on subsequent syncs.
    const next = get().conversations.map((entry) =>
      entry.id === conversationId
        ? {
            ...entry,
            turns,
            rev: (entry.rev ?? 0) + 1,
            updatedAt: Math.max(Date.now(), entry.updatedAt + 1),
          }
        : entry,
    );
    set({ conversations: next });
    persist(next);
    syncedTurnCount.set(conversationId, turns.length);
    syncedRef.delete(conversationId);
    get().setLiveContext(conversationId, null);
    await flushConfigSync(conversationId);
    await runServerSync();
    void get().recomputeContext(conversationId);
  },

  branchFromTurn: (conversationId, turnId) => {
    const source = get().conversations.find((conversation) => conversation.id === conversationId);
    if (!source) return;
    const index = source.turns.findIndex((turn) => turn.id === turnId);
    if (index < 0) return;

    const selected = source.turns[index];
    const keep = selected.role === 'assistant' &&
            !selected.content &&
            !selected.reasoning &&
            !selected.segments?.length
      ? source.turns.slice(0, index)
      : source.turns.slice(0, index + 1);

    const now = Date.now();
    const branch: Conversation = {
      ...source,
      id: uid('chat'),
      title: `${source.title} · branch`,
      createdAt: now,
      updatedAt: now,
      turns: keep.map((turn) => ({ ...turn })),
      compaction: undefined,
    };
    const next = [branch, ...get().conversations];
    set({ conversations: next, activeId: branch.id, view: 'playground' });
    persist(next);
    storage.saveActiveId(branch.id);
    storage.saveView('playground');
  },

  clearAllConversations: () => {
    const compacting = get().compactingId;
    if (compacting) {
      abortCompaction(compacting);
      set({ compactingId: null });
    }
    for (const conversation of get().conversations) pendingDeletions.add(conversation.id);
    set({ conversations: [], activeId: null });
    persist([]);
    storage.saveActiveId(null);
  },

  replaceConversations: (conversations, options) => {
    // "open a new chat, get thrown into the oldest one" bug: the phantom
    const current = get().activeId;
    const activeId =
      current && conversations.some((entry) => entry.id === current)
        ? current
        : newestConversationId(conversations);
    const nextLive = mergeLiveContextFromConversations(get().liveContext, conversations);
    set({
      conversations,
      activeId,
      ...(nextLive !== get().liveContext ? { liveContext: nextLive } : {}),
    });
    if (!options?.fromServerSync) {
      persist(conversations);
    }
    storage.saveActiveId(activeId);
  },

  hydrateConversation: (id) => {
    const entry = get().conversations.find((conversation) => conversation.id === id);
    if (!entry || entry.turnsLoaded !== false) return Promise.resolve();
    const inFlight = hydrating.get(id);
    if (inFlight) return inFlight;

    const load = (async () => {
      const fullRaw = await fetchConversationDetail(id);
      const current = get().conversations.find((conversation) => conversation.id === id);
      if (!fullRaw || !current) return;
      if (current.turnsLoaded !== false) return;
      // never enter the render path (the stale-DOM ghosts bug).
      const preserveLocalConfig =
        settingsDirtyIds.has(id) ||
        configSyncInFlight.has(id) ||
        pendingConfigPayloads.has(id) ||
        pendingConfigTimers.has(id);
      const mergedLive = pickNewerLiveContext(current.liveContext, fullRaw.liveContext);
      const full: Conversation = {
        ...fullRaw,
        settings: mergeServerSettings(fullRaw.settings),
        turns: dedupeTurns(fullRaw.turns),
        ...(mergedLive ? { liveContext: mergedLive } : {}),
        ...(preserveLocalConfig
          ? {
              settings: current.settings,
              providerId: current.providerId,
              model: current.model,
              ...(current.compaction !== undefined ? { compaction: current.compaction } : {}),
            }
          : {}),
      };
      const next = get().conversations.map((conversation) =>
        conversation.id === id ? full : conversation,
      );
      const nextLive = mergeLiveContextFromConversations(get().liveContext, [full]);
      set({
        conversations: next,
        ...(nextLive !== get().liveContext ? { liveContext: nextLive } : {}),
      });
      if (!preserveLocalConfig) {
        recordConversationSynced(full);
      } else {
        serverKnownIds.add(id);
        recordConversationTurnsSynced(id, full.turns);
      }
      lastSyncSnapshot = next;
    })()
      .catch((error) => {
        console.error(`[hydrateConversation] (${id}) failed:`, error);
      })
      .finally(() => {
        hydrating.delete(id);
      });
    hydrating.set(id, load);
    return load;
  },

  adoptFetchedBody: (fetchedRaw, options) => {
    const fetchedClean = {
      ...fetchedRaw,
      settings: mergeServerSettings(fetchedRaw.settings),
      turns: dedupeTurns(fetchedRaw.turns),
    };
    if (get().compactingId === fetchedClean.id) return;
    const current = get().conversations.find((conversation) => conversation.id === fetchedClean.id);
    if (!current) return;
    const fetchedTurnIds = new Set(fetchedClean.turns.map((turn) => turn.id));
    const localCompactionAt = current.compaction?.createdAt ?? 0;
    const fetchedCompactionAt = fetchedClean.compaction?.createdAt ?? 0;
    const hasUnsyncedCompactionCard =
      localCompactionAt >= fetchedCompactionAt &&
      current.turns.some((turn) => turn.kind === 'compaction' && !fetchedTurnIds.has(turn.id));
    if (hasUnsyncedCompactionCard) return;
    if (keepLocalFullBody(current, fetchedClean, Boolean(options?.preferServerLive))) return;
    const preserveLocalConfig =
      settingsDirtyIds.has(fetchedClean.id) ||
      configSyncInFlight.has(fetchedClean.id) ||
      pendingConfigPayloads.has(fetchedClean.id) ||
      pendingConfigTimers.has(fetchedClean.id);
    const mergedLive = pickNewerLiveContext(current.liveContext, fetchedClean.liveContext);
    const fetched: Conversation = preserveLocalConfig
      ? {
          ...fetchedClean,
          settings: current.settings,
          providerId: current.providerId,
          model: current.model,
          ...(mergedLive ? { liveContext: mergedLive } : {}),
          ...(current.compaction !== undefined ? { compaction: current.compaction } : {}),
        }
      : {
          ...fetchedClean,
          ...(mergedLive ? { liveContext: mergedLive } : {}),
        };
    const next = get().conversations.map((conversation) =>
      conversation.id === fetched.id ? fetched : conversation,
    );
    const nextLive = mergeLiveContextFromConversations(get().liveContext, [fetched]);
    set({
      conversations: next,
      ...(nextLive !== get().liveContext ? { liveContext: nextLive } : {}),
    });
    if (!preserveLocalConfig) {
      recordConversationSynced(fetched);
    } else {
      serverKnownIds.add(fetched.id);
      recordConversationTurnsSynced(fetched.id, fetched.turns);
    }
    lastSyncSnapshot = next;
  },

  importConversation: (conversation) => {
    const id = get().conversations.some((entry) => entry.id === conversation.id)
      ? uid('chat')
      : conversation.id;
    const imported: Conversation = { ...conversation, id };
    const next = [imported, ...get().conversations];
    set({ conversations: next, activeId: imported.id, view: 'playground' });
    persist(next);
    storage.saveActiveId(imported.id);
    storage.saveView('playground');
    return imported.id;
  },

  appendTurn: (conversationId, turn) => {
    const safeTurn: Turn = { ...turn, content: typeof turn.content === 'string' ? turn.content : '' };
    const next = get().conversations.map((conversation) => {
      if (conversation.id !== conversationId) return conversation;
      const nextRev = (conversation.rev ?? 0) + 1;
      const nextUpdatedAt = Math.max(Date.now(), conversation.updatedAt + 1);
      if (conversation.turns.some((entry) => entry.id === safeTurn.id)) {
        return {
          ...conversation,
          turns: conversation.turns.map((entry) => (entry.id === safeTurn.id ? safeTurn : entry)),
          rev: nextRev,
          updatedAt: nextUpdatedAt,
        };
      }
      return {
        ...conversation,
        turns: [...conversation.turns, safeTurn],
        rev: nextRev,
        updatedAt: nextUpdatedAt,
        title:
          conversation.turns.length === 0 &&
          turn.role === 'user' &&
          conversation.title === 'New chat'
            ? turn.content.replace(/\s+/g, ' ').trim().slice(0, 52) || 'New chat'
            : conversation.title,
      };
    });
    set({ conversations: next });
    persist(next);
  },

  upsertHarnessEvent: (conversationId, turn) => {
    const safeTurn: Turn = { ...turn, content: typeof turn.content === 'string' ? turn.content : '' };
    const isGenerating = Boolean(get().genRunning[conversationId]);
    const next = get().conversations.map((conversation) => {
      if (conversation.id !== conversationId) return conversation;
      // Never append a standalone `kind: 'harness-event'` turn after a live streaming
      // assistant turn — that breaks the server's O(1) tail-seek segment append order.
      // Instead, fold it directly into the active trailing assistant turn's segments.
      if (isGenerating && safeTurn.kind === 'harness-event') {
        const lastTurn = conversation.turns[conversation.turns.length - 1];
        if (lastTurn && lastTurn.role === 'assistant' && lastTurn.kind === undefined) {
          const prevSegments = lastTurn.segments ?? [];
          const prevEvents = lastTurn.harnessEvents ?? [];
          if (
            prevSegments.some((seg) => seg.type === 'harness_event' && seg.id === safeTurn.id) ||
            prevEvents.some((ev) => ev.id === safeTurn.id)
          ) {
            return conversation;
          }
          const cleanText = safeTurn.content.replace(/^\[[^\]]+\] \[[^\]]+\] /, '');
          const eventEntry: import('../types').TurnHarnessEvent = {
            id: safeTurn.id,
            addonId: safeTurn.eventAddon ?? 'addon',
            level: safeTurn.eventLevel ?? 'info',
            text: cleanText,
            at: safeTurn.createdAt,
            afterSegmentIndex: prevSegments.length,
            ...(safeTurn.configMeta ? { configMeta: safeTurn.configMeta } : {}),
          };
          const eventSeg: TurnSegment = {
            type: 'harness_event',
            id: eventEntry.id,
            addonId: eventEntry.addonId,
            level: eventEntry.level,
            text: eventEntry.text,
            at: eventEntry.at,
            ...(eventEntry.configMeta ? { configMeta: eventEntry.configMeta } : {}),
          };
          return {
            ...conversation,
            turns: conversation.turns.map((entry, idx) =>
              idx === conversation.turns.length - 1
                ? {
                    ...entry,
                    segments: [...prevSegments, eventSeg],
                    harnessEvents: [...prevEvents, eventEntry],
                  }
                : entry,
            ),
            rev: (conversation.rev ?? 0) + 1,
            updatedAt: Math.max(Date.now(), conversation.updatedAt + 1),
          };
        }
      }
      const exists = conversation.turns.some((entry) => entry.id === safeTurn.id);
      return {
        ...conversation,
        turns: exists
          ? conversation.turns.map((entry) => (entry.id === safeTurn.id ? safeTurn : entry))
          : [...conversation.turns, safeTurn],
        rev: (conversation.rev ?? 0) + 1,
        updatedAt: Math.max(Date.now(), conversation.updatedAt + 1),
      };
    });
    set({ conversations: next });
    persist(next);
  },

  updateTurn: (conversationId, turnId, patch, options) => {
    if (isTurnTombstoned(turnId)) return;
    const syncNow = options?.syncNow === true;
    const next = get().conversations.map((conversation) =>
      conversation.id === conversationId
        ? {
            ...conversation,
            rev: (conversation.rev ?? 0) + 1,
            ...(syncNow ? { updatedAt: Math.max(Date.now(), conversation.updatedAt + 1) } : {}),
            turns: conversation.turns.map((turn) =>
              turn.id === turnId ? { ...turn, ...patch } : turn,
            ),
          }
        : conversation,
    );
    set({ conversations: next });
    persist(next);
    if (syncNow) {
      void runServerSync().then(() => get().recomputeContext(conversationId));
    }
  },

  deleteToolCall: async (conversationId, turnId, segmentId, toolCallId) => {
    const conversation = get().conversations.find((entry) => entry.id === conversationId);
    if (!conversation) return;
    const turn = conversation.turns.find((entry) => entry.id === turnId);
    if (!turn || !Array.isArray(turn.segments) || turn.segments.length === 0) return;

    const segIndex = turn.segments.findIndex(
      (segment) =>
        segment.type === 'tool' &&
        ((segmentId && segment.id === segmentId) ||
          (toolCallId && segment.toolCallId === toolCallId)),
    );
    if (segIndex < 0) return;
    const targetSegment = turn.segments[segIndex];
    if (targetSegment.type !== 'tool') return;

    const effectiveToolCallId = toolCallId ?? targetSegment.toolCallId;
    const receiptLines: string[] = [];
    if (typeof targetSegment.summary === 'string' && targetSegment.summary.length > 0) {
      const lines = targetSegment.summary.split(/\r?\n/);
      for (let i = 0; i < lines.length && receiptLines.length < 600; i += 1) {
        const line = lines[i];
        if (
          line.startsWith('── ') ||
          line.startsWith('=== [') ||
          line.startsWith('[') ||
          line.startsWith('unchanged ') ||
          line.includes('is an image (') ||
          line.includes('NOT a read receipt') ||
          line.includes('receipts retained for lines')
        ) {
          receiptLines.push(line.length > 500 ? line.slice(0, 500) : line);
        }
      }
    }
    const fallbackMeta: DeleteToolCallFallbackMeta = {
      ...(effectiveToolCallId ? { toolCallId: effectiveToolCallId } : {}),
      serverName: targetSegment.serverName,
      toolName: targetSegment.toolName,
      ...(typeof targetSegment.args === 'string' ? { args: targetSegment.args } : {}),
      ...(receiptLines.length > 0 ? { receiptLines } : {}),
    };

    const keptSegments = turn.segments.filter((_, idx) => idx !== segIndex);
    const turnBecomesEmpty =
      keptSegments.length === 0 &&
      !turn.content?.trim() &&
      !turn.reasoning?.trim() &&
      !turn.error?.trim() &&
      !(turn.steers?.length) &&
      !(turn.harnessEvents?.length) &&
      !(turn.injections?.length) &&
      !turn.mutedMeta &&
      !turn.outputFrozenMeta;

    const nextRev = (conversation.rev ?? 0) + 1;
    const nextUpdatedAt = Math.max(Date.now(), conversation.updatedAt + 1);
    const nextTurns = turnBecomesEmpty
      ? conversation.turns.filter((entry) => entry.id !== turnId)
      : conversation.turns.map((entry) =>
          entry.id === turnId ? { ...entry, segments: keptSegments } : entry,
        );

    if (turnBecomesEmpty) {
      markTurnsTombstone([turnId]);
    }

    const next = get().conversations.map((entry) =>
      entry.id === conversationId
        ? {
            ...entry,
            turns: nextTurns,
            rev: nextRev,
            updatedAt: nextUpdatedAt,
          }
        : entry,
    );
    set({ conversations: next });

    const isKnownOnServer = serverKnownIds.has(conversationId);
    const canBypassSync = isKnownOnServer && !syncDirty;
    if (canBypassSync) {
      const updatedLocal = next.find((entry) => entry.id === conversationId);
      if (updatedLocal) {
        recordConversationTurnsSynced(conversationId, updatedLocal.turns);
      }
    } else {
      if (turnBecomesEmpty) {
        rememberTurnDeletion(conversationId, [turnId]);
      }
      persist(next);
    }

    const epoch = (toolDeleteEpoch.get(conversationId) ?? 0) + 1;
    toolDeleteEpoch.set(conversationId, epoch);
    const prevChain = toolDeleteChain.get(conversationId) ?? Promise.resolve();
    const run = prevChain
      .catch(() => undefined)
      .then(() => (configSyncInFlight.get(conversationId) ?? Promise.resolve()).catch(() => undefined))
      .then(() => (canBypassSync ? syncInFlight : runServerSync()).catch(() => undefined))
      .then(async () => {
        const current = get().conversations.find((entry) => entry.id === conversationId);
        const result = await deleteConversationToolCallApi(conversationId, {
          turnId,
          segmentId: targetSegment.id,
          ...(effectiveToolCallId ? { toolCallId: effectiveToolCallId } : {}),
          fallbackMeta,
          ...(!serverKnownIds.has(conversationId) && current ? { initialConversation: current } : {}),
        });
        if (!result) {
          persist(get().conversations);
          await runServerSync();
          await get().recomputeContext(conversationId);
          return;
        }
        if (result.summary) {
          serverKnownIds.add(result.summary.id);
          syncedTurnCount.set(result.summary.id, result.summary.turnCount);
        }
        if (toolDeleteEpoch.get(conversationId) !== epoch) return;
        if (result.liveContext) {
          get().setLiveContext(conversationId, result.liveContext, true);
        }
        let adopted: Conversation | undefined;
        let canMarkSynced = false;
        useStore.setState((prev) => ({
          conversations: prev.conversations.map((entry) => {
            if (entry.id !== conversationId) return entry;
            const untouched = entry.rev === nextRev;
            canMarkSynced = untouched;
            adopted = {
              ...entry,
              rev: untouched
                ? Math.max(entry.rev ?? 0, result.summary?.rev ?? 0)
                : Math.max(entry.rev ?? 0, (result.summary?.rev ?? 0) + 1),
              updatedAt: Math.max(entry.updatedAt, result.summary?.updatedAt ?? 0),
              ...(result.liveContext ? { liveContext: result.liveContext } : {}),
            };
            return adopted;
          }),
        }));
        if (adopted && canMarkSynced) {
          recordConversationSynced(adopted);
        }
      });
    toolDeleteChain.set(conversationId, run);
    await run;
  },

  trimReasoning: (conversationId) => {
    const conversation = get().conversations.find((entry) => entry.id === conversationId);
    if (!conversation) return 0;
    const covered = allCoveredTurnIds(conversation.compaction);
    const { turns, trimmed } = stripReasoning(conversation.turns, covered);
    if (trimmed === 0) return 0;
    const nextRev = (conversation.rev ?? 0) + 1;
    const nextUpdatedAt = Math.max(Date.now(), conversation.updatedAt + 1);
    const existingLive = get().liveContext[conversationId] ?? conversation.liveContext;
    const adjustedLive: LiveContextTelemetry | undefined =
      existingLive && existingLive.buckets && existingLive.buckets.reasoningTokens > 0
        ? (() => {
            const removed = existingLive.buckets!.reasoningTokens;
            const nextTotal = Math.max(0, existingLive.liveContextTokens - removed);
            return {
              ...existingLive,
              liveContextTokens: nextTotal,
              ratio: existingLive.contextLimit ? Math.min(1, nextTotal / existingLive.contextLimit) : existingLive.ratio,
              buckets: {
                ...existingLive.buckets!,
                reasoningTokens: 0,
                totalTokens: nextTotal,
              },
              at: Math.max(Date.now(), existingLive.at + 1),
            };
          })()
        : existingLive;
    const next = get().conversations.map((entry) =>
      entry.id === conversationId
        ? {
            ...entry,
            rev: nextRev,
            updatedAt: nextUpdatedAt,
            turns,
            ...(adjustedLive ? { liveContext: adjustedLive } : {}),
          }
        : entry,
    );
    const nextLiveMap =
      adjustedLive && adjustedLive !== existingLive
        ? { ...get().liveContext, [conversationId]: adjustedLive }
        : get().liveContext;
    set({
      conversations: next,
      ...(nextLiveMap !== get().liveContext ? { liveContext: nextLiveMap } : {}),
    });
    const isKnownOnServer = serverKnownIds.has(conversationId);
    if (!isKnownOnServer) {
      persist(next);
    } else {
      // Server executes the authoritative reasoning trim directly on disk via `/trim-reasoning`;
      // mark local turns as pre-aligned so we don't blast N duplicate turnPatches over `/sync`.
      const updatedLocal = next.find((entry) => entry.id === conversationId);
      if (updatedLocal) {
        recordConversationTurnsSynced(conversationId, updatedLocal.turns);
      }
    }
    const epoch = (trimEpoch.get(conversationId) ?? 0) + 1;
    trimEpoch.set(conversationId, epoch);
    void (configSyncInFlight.get(conversationId) ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => (isKnownOnServer ? Promise.resolve() : runServerSync()))
      .catch(() => undefined)
      .then(async () => {
        const currentBeforeTrim = get().conversations.find((entry) => entry.id === conversationId);
        const result = await trimConversationReasoningApi(
          conversationId,
          !serverKnownIds.has(conversationId) ? currentBeforeTrim : undefined,
        );
        if (!result) {
          useStore.getState().showNotice('sync.failed', {
            detail: 'Server failed to trim reasoning on disk',
          });
          await get().recomputeContext(conversationId);
          return;
        }
        serverKnownIds.add(result.summary.id);
        syncedTurnCount.set(result.summary.id, result.summary.turnCount);
        get().setLiveContext(conversationId, result.liveContext, true);
        if (trimEpoch.get(conversationId) !== epoch) return;
        let adopted: Conversation | undefined;
        let canMarkSynced = false;
        useStore.setState((prev) => ({
          conversations: prev.conversations.map((entry) => {
            if (entry.id !== conversationId) return entry;
            const untouchedSinceTrim =
              entry.rev === nextRev && entry.turns.length === result.conversation.turns.length;
            canMarkSynced = untouchedSinceTrim;
            adopted = {
              ...entry,
              ...(untouchedSinceTrim ? { turns: result.conversation.turns } : {}),
              rev: untouchedSinceTrim
                ? Math.max(entry.rev ?? 0, result.summary.rev ?? 0)
                : Math.max(entry.rev ?? 0, (result.summary.rev ?? 0) + 1),
              updatedAt: Math.max(entry.updatedAt, result.summary.updatedAt ?? 0),
              liveContext: result.liveContext,
            };
            return adopted;
          }),
        }));
        if (adopted && canMarkSynced) {
          recordConversationSynced(adopted);
        }
      });
    return trimmed;
  },

  recomputeContext: async (conversationId) => {
    try {
      await (configSyncInFlight.get(conversationId) ?? Promise.resolve());
      await runServerSync();
    } catch {
    }
    const latest = get().conversations.find((entry) => entry.id === conversationId);
    if (!latest) return null;
    const result = await recomputeConversationContextApi(
      conversationId,
      !serverKnownIds.has(conversationId) ? { initialConversation: latest } : undefined,
    );
    if (!result?.liveContext) return null;
    if (result.summary) {
      applyServerSummaryMeta(conversationId, {
        ...result.summary,
        liveContext: result.liveContext,
      });
    }
    get().setLiveContext(conversationId, result.liveContext, true);
    return result.liveContext;
  },

  adoptServerSummary: (summary) => {
    applyServerSummaryMeta(summary.id, summary);
  },

  patchConversation: (conversationId, patch, options) => {
    const now = Date.now();
    const next = get().conversations.map((conversation) =>
      conversation.id === conversationId
        ? {
            ...conversation,
            ...patch,
            rev: (conversation.rev ?? 0) + 1,
            updatedAt: Math.max(now, conversation.updatedAt + 1),
          }
        : conversation,
    );
    if (
      !options?.skipServerConfigSync &&
      ('settings' in patch ||
        'trust' in patch ||
        'compaction' in patch ||
        'providerId' in patch ||
        'model' in patch)
    ) {
      settingsDirtyIds.add(conversationId);
    }
    const patchKeys = Object.keys(patch);
    const isTrustOnly = patchKeys.length === 1 && patchKeys[0] === 'trust';
    set({ conversations: next });
    if (!isTrustOnly) {
      persist(next);
    }
    if ('trust' in patch && !options?.skipServerConfigSync) {
      void commitConfigToServer(
        conversationId,
        { trust: patch.trust ?? null },
        { immediate: true },
      );
    }
    // Sync active agent workspace when moving a conversation from the TopBar pill.
    if (patch.workspaceId) {
      void get().setActiveAgentWorkspace(patch.workspaceId, conversationId).catch(() => {});
    }
  },

  setConversationGoals: (conversationId, goals) => {
    set((prev) => ({
      conversations: prev.conversations.map((conversation) =>
        conversation.id === conversationId ? { ...conversation, goals } : conversation,
      ),
    }));
  },

  setConversationTodos: (conversationId, todos) => {
    set((prev) => ({
      conversations: prev.conversations.map((conversation) =>
        conversation.id === conversationId ? { ...conversation, todos } : conversation,
      ),
    }));
  },

  updateSettings: (patch, conversationId, options) => {
    const conversation = conversationId
      ? get().conversations.find((entry) => entry.id === conversationId)
      : get().activeConversation();

    // session — the "lockdown terbawa" bug. They are written to the target
    const staged = { ...patch };
    delete staged.enforcement;
    delete staged.probation;
    delete staged.lockdown;

    const nextPending: ChatSettings = {
      ...get().pendingSettings,
      ...staged,
    };
    storage.savePendingSettings(nextPending);

    if (!conversation) {
      set({ pendingSettings: nextPending });
      if ('webAccess' in patch) {
        void setWebAccessRemote(patch.webAccess === true, conversationId ?? get().activeId ?? undefined);
      }
      return;
    }

    const now = Date.now();
    const nextSettings: ChatSettings = { ...conversation.settings, ...patch };
    const next = get().conversations.map((entry) =>
      entry.id === conversation.id
        ? {
            ...entry,
            settings: nextSettings,
            rev: (entry.rev ?? 0) + 1,
            updatedAt: Math.max(now, entry.updatedAt + 1),
          }
        : entry,
    );
    if (!options?.skipServerConfigSync) {
      settingsDirtyIds.add(conversation.id);
    }
    set({
      conversations: next,
      pendingSettings: nextPending,
    });
    if (!options?.skipServerConfigSync) {
      const hasTogglePatch =
        'temperatureEnabled' in patch ||
        'topPEnabled' in patch ||
        'maxOutputTokensEnabled' in patch;
      const hasHighFreqPatch =
        !hasTogglePatch &&
        ('systemInstruction' in patch ||
          'temperature' in patch ||
          'topP' in patch ||
          'maxOutputTokens' in patch);
      void commitConfigToServer(
        conversation.id,
        {
          settings: nextSettings,
          providerId: conversation.providerId,
          model: conversation.model,
        },
        { immediate: !hasHighFreqPatch },
      );
    }

    if ('webAccess' in patch) {
      void setWebAccessRemote(patch.webAccess === true, conversation.id);
    }
  },

  setView: (view) => {
    set({ view });
    storage.saveView(view);
  },
  toggleSidebar: () => {
    const sidebarCollapsed = !get().sidebarCollapsed;
    set({ sidebarCollapsed });
    storage.saveSidebarCollapsed(sidebarCollapsed);
  },
  setReasoningOpen: (key, open) =>
    set((state) => ({ reasoningOpen: { ...state.reasoningOpen, [key]: open } })),
  setSidebarWidth: (width) => set({ sidebarWidth: width }),
  setSettingsWidth: (width) => set({ settingsWidth: width }),
  
  commitSidebarWidth: () => storage.saveSidebarWidth(get().sidebarWidth),
  commitSettingsWidth: () => storage.saveSettingsWidth(get().settingsWidth),
  commitDiffDockWidth: () => storage.saveDiffDockWidth(get().diffDockWidth),
  toggleSettings: () => {
    const settingsOpen = !get().settingsOpen;
    set({ settingsOpen });
    storage.saveSettingsOpen(settingsOpen);
  },
  setRightPanelMode: (mode) => {
    set({ rightPanelMode: mode });
    storage.saveRightPanelMode(mode);
  },
  setToolsBucketCatalog: (tools) => {
    set({ toolsBucketCatalog: tools });
  },
  setSessionDisabledTools: (sessionId, disabledTools) => {
    if (!sessionId) return;
    set((prev) => ({
      disabledToolsBySession: {
        ...prev.disabledToolsBySession,
        [sessionId]: [...disabledTools],
      },
    }));
  },
  setSessionShellList: (sessionId, config) => {
    if (!sessionId) return;
    set((prev) => ({
      shellListBySession: {
        ...prev.shellListBySession,
        [sessionId]: {
          enabled: config.enabled === true,
          entries: config.entries.map((entry) => ({
            ...entry,
            ...(entry.danger ? { danger: { ...entry.danger } } : {}),
          })),
        },
      },
    }));
  },
  requestImagePicker: () => {
    set({ settingsOpen: true, rightPanelMode: 'config', imagePickerWanted: true });
    storage.saveSettingsOpen(true);
    storage.saveRightPanelMode('config');
  },
  consumeImagePickerRequest: () => {
    if (get().imagePickerWanted) set({ imagePickerWanted: false });
  },
  requestImageStudioPrompt: (prompt) => set({ imageStudioPromptWanted: prompt }),
  consumeImageStudioPromptRequest: () => {
    if (get().imageStudioPromptWanted !== null) set({ imageStudioPromptWanted: null });
  },
  openDiffPanel: (turnId) => {
    set({
      diffPanelTurnId: turnId,
      rightPanelMode: 'diff',
      settingsOpen: true,
    });
    storage.saveRightPanelMode('diff');
    storage.saveSettingsOpen(true);
    storage.saveDiffPanelTurnId(turnId);
  },
  setDiffPanelTurnId: (turnId) => {
    set({ diffPanelTurnId: turnId });
    storage.saveDiffPanelTurnId(turnId);
  },
  setDiffDockWidth: (width) => set({ diffDockWidth: width }),
  setTheme: (theme, ev) => {
    if (get().theme === theme) return;
    const state = get();
    transitionAppearance(
      {
        theme,
        accent: state.accent,
        customAccent: state.customAccent,
        density: state.density,
        ambient: state.ambient,
        fontFamily: state.fontFamily,
        reduceMotion: state.reduceMotion,
      },
      () => {
        set({ theme });
        storage.saveTheme(theme);
      },
      ev,
    );
  },
  setAccent: (accent) => {
    set({ accent });
    storage.saveAccent(accent);
  },
  setCustomAccent: (color, activate = true) => {
    const normalized: CustomAccentColor = {
      r: Math.max(0, Math.min(255, Math.round(color.r))),
      g: Math.max(0, Math.min(255, Math.round(color.g))),
      b: Math.max(0, Math.min(255, Math.round(color.b))),
      source: color.source === 'wallpaper' ? 'wallpaper' : 'rgb',
    };
    if (activate) {
      set({ customAccent: normalized, accent: 'custom' });
      storage.saveCustomAccent(normalized);
      storage.saveAccent('custom');
    } else {
      set({ customAccent: normalized });
      storage.saveCustomAccent(normalized);
    }
  },
  setDensity: (density) => {
    set({ density });
    storage.saveDensity(density);
  },
  setAmbient: (ambient) => {
    set({ ambient });
    storage.saveAmbient(ambient);
  },
  loadWallpaperAsset: async () => {
    try {
      const asset = await fetchWallpaperMeta();
      writeCachedWallpaperAsset(asset);
      set({ wallpaperAsset: asset, wallpaperLoaded: true });

      const focusBlur = get().wallpaper.focusBlur;
      const syncMode = wallpaperVariantSyncMode(asset, focusBlur);
      if (asset && syncMode !== 'none') {
        const key = `${asset.id}:${syncMode}:${Math.round(focusBlur)}`;
        if (wallpaperSyncInFlightKey === key) return;
        wallpaperSyncInFlightKey = key;
        set({ wallpaperOptimizing: true });
        try {
          const sourceUrl =
            syncMode === 'blur-only' && asset.variants?.['display-sharp']?.url
              ? asset.variants['display-sharp'].url
              : asset.url;
          const resp = await fetch(sourceUrl);
          if (!resp.ok) throw new Error(`wallpaper fetch failed (${resp.status})`);
          const blob = await resp.blob();
          const processed = await generateWallpaperVariants(blob, {
            mode: syncMode,
            focusBlur,
          });
          if (get().wallpaperAsset?.id !== asset.id) return;
          const updated = await persistWallpaperVariants(asset.id, processed.variants);
          if (get().wallpaperAsset?.id !== asset.id) return;
          writeCachedWallpaperAsset(updated);
          set({ wallpaperAsset: updated });
        } catch {
        } finally {
          if (wallpaperSyncInFlightKey === key) wallpaperSyncInFlightKey = null;
          set({ wallpaperOptimizing: false });
        }
      }
    } catch {
      set({ wallpaperLoaded: true });
    }
  },
  uploadWallpaper: async (file) => {
    const mimeOk = file.type
      ? WALLPAPER_ALLOWED_MIMES.has(file.type.toLowerCase())
      : WALLPAPER_ALLOWED_EXT_RE.test(file.name);
    if (!mimeOk) {
      get().showNotice('wallpaper.invalidType');
      return null;
    }
    if (file.size <= 0 || file.size > WALLPAPER_MAX_BYTES) {
      get().showNotice('wallpaper.tooLarge');
      return null;
    }
    set({ wallpaperUploading: true, wallpaperOptimizing: true });
    try {
      const focusBlur = get().wallpaper.focusBlur;
      const dims = await probeImageDimensions(file);
      const [masterAsset, processed] = await Promise.all([
        uploadWallpaperImage(file, dims),
        generateWallpaperVariants(file, { mode: 'all', focusBlur }),
      ]);
      const asset = await persistWallpaperVariants(masterAsset.id, processed.variants);
      writeCachedWallpaperAsset(asset);
      const nextSettings = normalizeWallpaperSettings({ ...get().wallpaper, enabled: true });
      storage.saveWallpaper(nextSettings);
      set({
        wallpaperAsset: asset,
        wallpaperLoaded: true,
        wallpaperUploading: false,
        wallpaperOptimizing: false,
        wallpaper: nextSettings,
      });
      get().showNotice('wallpaper.saved');
      return asset;
    } catch (error) {
      set({ wallpaperUploading: false, wallpaperOptimizing: false });
      get().showNotice('wallpaper.uploadFailed', undefined, {
        detail: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  },
  removeWallpaper: async () => {
    if (wallpaperBlurDebounceTimer !== null) {
      clearTimeout(wallpaperBlurDebounceTimer);
      wallpaperBlurDebounceTimer = null;
    }
    set({ wallpaperUploading: true });
    try {
      await deleteWallpaperImage();
      writeCachedWallpaperAsset(null);
      set({
        wallpaperAsset: null,
        wallpaperLoaded: true,
        wallpaperUploading: false,
        wallpaperOptimizing: false,
      });
      get().showNotice('wallpaper.removed');
    } catch (error) {
      set({ wallpaperUploading: false });
      get().showNotice('wallpaper.uploadFailed', undefined, {
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  },
  updateWallpaper: (patch) => {
    const prevFocusBlur = get().wallpaper.focusBlur;
    const next = normalizeWallpaperSettings({ ...get().wallpaper, ...patch });
    set({ wallpaper: next });
    storage.saveWallpaper(next);
    if (next.focusBlur !== prevFocusBlur && get().wallpaperAsset) {
      if (wallpaperBlurDebounceTimer !== null) clearTimeout(wallpaperBlurDebounceTimer);
      wallpaperBlurDebounceTimer = setTimeout(() => {
        wallpaperBlurDebounceTimer = null;
        const current = get().wallpaperAsset;
        const targetBlur = get().wallpaper.focusBlur;
        if (!current) return;
        const syncMode = wallpaperVariantSyncMode(current, targetBlur);
        if (syncMode === 'none') return;
        const key = `${current.id}:${syncMode}:${Math.round(targetBlur)}`;
        if (wallpaperSyncInFlightKey === key) return;
        wallpaperSyncInFlightKey = key;
        set({ wallpaperOptimizing: true });
        void (async () => {
          try {
            const sourceUrl =
              syncMode === 'blur-only' && current.variants?.['display-sharp']?.url
                ? current.variants['display-sharp'].url
                : current.url;
            const resp = await fetch(sourceUrl);
            if (!resp.ok) return;
            const blob = await resp.blob();
            const processed = await generateWallpaperVariants(blob, {
              mode: syncMode,
              focusBlur: targetBlur,
            });
            if (get().wallpaperAsset?.id !== current.id) return;
            const updated = await persistWallpaperVariants(current.id, processed.variants);
            if (get().wallpaperAsset?.id !== current.id) return;
            writeCachedWallpaperAsset(updated);
            set({ wallpaperAsset: updated });
          } catch {
          } finally {
            if (wallpaperSyncInFlightKey === key) wallpaperSyncInFlightKey = null;
            set({ wallpaperOptimizing: false });
          }
        })();
      }, 140);
    }
  },
  resetWallpaperAppearance: () => {
    const prevFocusBlur = get().wallpaper.focusBlur;
    const next = normalizeWallpaperSettings({
      ...DEFAULT_WALLPAPER_SETTINGS,
      enabled: get().wallpaper.enabled,
    });
    set({ wallpaper: next });
    storage.saveWallpaper(next);
    if (next.focusBlur !== prevFocusBlur && get().wallpaperAsset) {
      void get().loadWallpaperAsset();
    }
  },
  setReduceMotion: (reduceMotion) => {
    set({ reduceMotion });
    storage.saveReduceMotion(reduceMotion);
  },
  setConfirmDel: (confirmDel) => {
    set({ confirmDel });
    storage.saveConfirmDel(confirmDel);
  },
  setGateAutoDecision: (gateAutoDecision) => {
    set({ gateAutoDecision });
    storage.saveGateAutoDecision(gateAutoDecision);
  },
  setShellKind: (shellKind) => {
    set({ shellKind });
    storage.saveShellKind(shellKind);
  },
  setAutoContinueConfig: (autoContinueConfig) => {
    set({ autoContinueConfig });
    storage.saveAutoContinueConfig(autoContinueConfig);
  },
  setAutoContinuePending: (conversationId, pending) =>
    set((state) => {
      const autoContinuePending = { ...state.autoContinuePending };
      if (pending) autoContinuePending[conversationId] = pending;
      else delete autoContinuePending[conversationId];
      return { autoContinuePending };
    }),
  setFontScale: () => {
    set({ fontScale: 1 });
  },
  setContextScale: (contextScale) => {
    const safe = Math.min(1.4, Math.max(0.8, contextScale));
    set({ contextScale: safe });
    storage.saveContextScale(safe);
  },
  setContextWidth: (contextWidth) => {
    const safe = Math.min(1400, Math.max(680, Math.round(contextWidth)));
    set({ contextWidth: safe });
    storage.saveContextWidth(safe);
  },
  setFontFamily: (fontFamily) => {
    set({ fontFamily });
    storage.saveFontFamily(fontFamily);
  },
  setSearchQuery: (searchQuery) => set({ searchQuery }),
  setComposerRole: (composerRole) => set({ composerRole }),
  queueComposerFiles: (files) =>
    set((state) => ({ composerQueuedFiles: [...state.composerQueuedFiles, ...files] })),
  clearComposerQueuedFiles: () => set({ composerQueuedFiles: [] }),

  markRunStopped: (id) =>
    set((state) => ({ stoppedRuns: { ...state.stoppedRuns, [id]: true } })),
  clearRunStopped: (id) =>
    set((state) => {
      if (!state.stoppedRuns[id]) return state;
      const next = { ...state.stoppedRuns };
      delete next[id];
      return { stoppedRuns: next };
    }),

  showNotice: (id, params, opts) => {
    const entry = makeNotice(id, params, opts);
    if (!entry) return;
    set((state) => {
      const next = reduceNotices({ notices: state.notices, history: state.noticeHistory }, entry);
      return { notices: next.notices, noticeHistory: next.history };
    });
  },
  dismissNotice: (key) =>
    set((state) => ({ notices: state.notices.filter((notice) => notice.key !== key) })),
  toggleNoticeHistory: () =>
    set((state) => ({ noticeHistoryExpanded: !state.noticeHistoryExpanded })),
  clearNoticeHistory: () => set({ noticeHistory: [], noticeHistoryExpanded: false }),
  setCompacting: (id) => set({ compactingId: id }),
  setLiveContext: (conversationId, telemetry, force = false) =>
    set((state) => {
      const conv = state.conversations.find((entry) => entry.id === conversationId);
      const currentLive = state.liveContext[conversationId] ?? conv?.liveContext;
      const nextLiveMap = { ...state.liveContext };
      let resolved: LiveContextTelemetry | undefined;
      if (telemetry) {
        const base = force
          ? telemetry
          : (pickNewerLiveContext(currentLive, telemetry) ?? telemetry);
        resolved = base;
        nextLiveMap[conversationId] = preserveLiveStreamTelemetry(currentLive, base);
      } else {
        delete nextLiveMap[conversationId];
      }
      const nextConversations = state.conversations.map((entry) => {
        if (entry.id !== conversationId) return entry;
        if (resolved) return { ...entry, liveContext: resolved };
        const rest = { ...entry };
        delete rest.liveContext;
        return rest;
      });
      return { liveContext: nextLiveMap, conversations: nextConversations };
    }),
  settleLiveContext: (conversationId, tokens) => {
    let settledConversations: Conversation[] | null = null;
    set((state) => {
      const conv = state.conversations.find((entry) => entry.id === conversationId);
      const current = state.liveContext[conversationId] ?? conv?.liveContext;
      if (!current) return {};
      const fallbackTotal =
        (current.buckets?.totalTokens ?? 0) > 0
          ? current.buckets!.totalTokens
          : current.promptTokens + current.completionTokens > 0
            ? current.promptTokens + current.completionTokens
            : current.liveContextTokens;
      const settled =
        typeof tokens === 'number' ? Math.max(0, tokens) : Math.max(0, fallbackTotal);
      const nextTelemetry: LiveContextTelemetry = {
        ...current,
        addedTokens: 0,
        liveContextTokens: settled,
        ratio: current.contextLimit ? Math.min(1, settled / current.contextLimit) : current.ratio,
        at: Date.now(),
      };
      settledConversations = state.conversations.map((entry) =>
        entry.id === conversationId ? { ...entry, liveContext: nextTelemetry } : entry,
      );
      return {
        liveContext: {
          ...state.liveContext,
          [conversationId]: nextTelemetry,
        },
        conversations: settledConversations,
      };
    });
    if (settledConversations) persist(settledConversations);
  },
  setGenRunning: (id, running) => {
    const next = { ...useStore.getState().genRunning };
    if (running) {
      next[id] = true;
    } else {
      delete next[id];
    }
    const started = { ...useStore.getState().genStartedAt };
    if (running && started[id] === undefined) started[id] = Date.now();
    if (!running) delete started[id];
    storage.saveGenStartedAt(started);
    storage.saveGenRunning(next);
    set({ genRunning: next, genStartedAt: started });
    if (running) return;
    flushPersist();
    void runServerSync();
  },
  addPendingSteer: (conversationId, id, text) =>
    set((state) => ({
      pendingSteers: { ...state.pendingSteers, [conversationId]: [...(state.pendingSteers[conversationId] ?? []), { id, text }] },
    })),
  addPendingSteerParts: (conversationId, id, parts) =>
    set((state) => ({
      pendingSteers: {
        ...state.pendingSteers,
        [conversationId]: [
          ...(state.pendingSteers[conversationId] ?? []),
          {
            id,
            text: parts
              .map((part) =>
                part.type === 'text'
                  ? part.text
                  : part.type === 'image_url'
                    ? '[image attached]'
                    : part.type === 'video_url'
                      ? '[video attached]'
                      : `[file attached: ${part.file.filename}]`,
              )
              .filter((line) => line.trim().length > 0)
              .join('\n\n'),
            parts,
          },
        ],
      },
    })),
  removePendingSteer: (conversationId, id) =>
    set((state) => ({
      pendingSteers: { ...state.pendingSteers, [conversationId]: (state.pendingSteers[conversationId] ?? []).filter((entry) => entry.id !== id) },
    })),
  clearPendingSteers: (conversationId) =>
    set((state) => ({
      pendingSteers: { ...state.pendingSteers, [conversationId]: [] },
    })),

  setCrashedRun: (id, run) =>
    set((state) => {
      const crashedRuns = { ...state.crashedRuns };
      if (run) crashedRuns[id] = run;
      else delete crashedRuns[id];
      return { crashedRuns };
    }),

  patchLiveStreamTelemetry: (conversationId, patch) =>
    set((state) => {
      if (!conversationId) return state;
      const existing = state.liveContext[conversationId];
      if (patch === null) {
        if (
          !existing ||
          (existing.tokensPerSec === undefined &&
            existing.streamPhase === undefined &&
            existing.ttftMs === undefined &&
            existing.streamOutputTokens === undefined &&
            existing.streamReasoningTokens === undefined)
        ) {
          return state;
        }
        const cleaned = { ...existing };
        delete cleaned.tokensPerSec;
        delete cleaned.ttftMs;
        delete cleaned.streamPhase;
        delete cleaned.streamOutputTokens;
        delete cleaned.streamReasoningTokens;
        return { liveContext: { ...state.liveContext, [conversationId]: cleaned } };
      }
      const base: LiveContextTelemetry = existing ?? {
        promptTokens: 0,
        completionTokens: 0,
        addedTokens: 0,
        liveContextTokens: 0,
        contextLimit: null,
        ratio: null,
        at: Date.now(),
      };
      const mergedTps =
        typeof patch.tokensPerSec === 'number' && patch.tokensPerSec > 0
          ? patch.tokensPerSec
          : base.tokensPerSec;
      const mergedTtft =
        typeof patch.ttftMs === 'number' && patch.ttftMs >= 0 ? patch.ttftMs : base.ttftMs;
      const mergedOut =
        typeof patch.streamOutputTokens === 'number' && patch.streamOutputTokens > 0
          ? Math.max(base.streamOutputTokens ?? 0, patch.streamOutputTokens)
          : base.streamOutputTokens;
      const mergedReason =
        typeof patch.streamReasoningTokens === 'number' && patch.streamReasoningTokens > 0
          ? Math.max(base.streamReasoningTokens ?? 0, patch.streamReasoningTokens)
          : base.streamReasoningTokens;
      const mergedPhase =
        patch.streamPhase !== undefined && patch.streamPhase !== 'connecting'
          ? patch.streamPhase
          : base.streamPhase;
      if (
        base.tokensPerSec === mergedTps &&
        base.streamPhase === mergedPhase &&
        base.ttftMs === mergedTtft &&
        base.streamOutputTokens === mergedOut &&
        base.streamReasoningTokens === mergedReason
      ) {
        return state;
      }
      return {
        liveContext: {
          ...state.liveContext,
          [conversationId]: {
            ...base,
            ...(mergedTps !== undefined ? { tokensPerSec: mergedTps } : {}),
            ...(mergedTtft !== undefined ? { ttftMs: mergedTtft } : {}),
            ...(mergedOut !== undefined ? { streamOutputTokens: mergedOut } : {}),
            ...(mergedReason !== undefined ? { streamReasoningTokens: mergedReason } : {}),
            ...(mergedPhase !== undefined ? { streamPhase: mergedPhase } : {}),
          },
        },
      };
    }),

  syncWorkspacePeers: (sessions, scope) =>
    set((state) => {
      const prev = state.workspacePeerSessions;
      let nextList: import('../types').WorkspacePeerSession[];
      if (scope && (scope.workspaceId || scope.workspacePath)) {
        const normPath = (p?: string) =>
          p ? p.trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase() : '';
        const targetPath = normPath(scope.workspacePath);
        const targetId = scope.workspaceId?.trim() || '';
        const inScope = (item: import('../types').WorkspacePeerSession) => {
          const itemPath = normPath(item.workspacePath);
          if (targetPath && itemPath) return itemPath === targetPath;
          if (targetId && item.workspaceId) return item.workspaceId === targetId;
          return false;
        };
        const merged = new Map<string, import('../types').WorkspacePeerSession>();
        for (const item of prev) {
          if (!inScope(item)) merged.set(item.conversationId, item);
        }
        for (const peer of sessions) merged.set(peer.conversationId, peer);
        nextList = [...merged.values()];
      } else {
        nextList = sessions;
      }
      if (
        prev.length === nextList.length &&
        prev.every(
          (item, i) =>
            item.conversationId === nextList[i]?.conversationId &&
            item.running === nextList[i]?.running &&
            item.phase === nextList[i]?.phase &&
            item.activeTool === nextList[i]?.activeTool &&
            item.activeTarget === nextList[i]?.activeTarget &&
            item.activeTodo === nextList[i]?.activeTodo &&
            item.stepCount === nextList[i]?.stepCount &&
            item.diffAdded === nextList[i]?.diffAdded &&
            item.diffRemoved === nextList[i]?.diffRemoved &&
            item.recentActions.length === nextList[i]?.recentActions.length,
        )
      ) {
        return state;
      }
      return { workspacePeerSessions: nextList };
    }),

  activeConversation: () => {
    const { conversations, activeId } = get();
    return conversations.find((conversation) => conversation.id === activeId);
  },

  activeProvider: () => {
    const { providers, providerId } = get();
    return providers.find((provider) => provider.id === providerId);
  },

  activeAgentWorkspace: () => {
    const { agentWorkspaces, activeAgentWorkspaceId } = get();
    return agentWorkspaces.find((workspace) => workspace.id === activeAgentWorkspaceId);
  },
}));


export function resolveCapability(
  providerId: string | undefined,
  modelId: string | undefined,
): ResolvedModelCapability | undefined {
  if (!modelId) return undefined;
  const state = useStore.getState();
  const catalogEntry =
    Object.keys(state.modelMeta).length > 0
      ? lookupModelMeta(state.modelMeta, modelId)
      : undefined;
  return resolveForProvider(
    state.providers,
    providerId || state.providerId,
    modelId,
    catalogEntry,
  );
}



export function useEffectiveSettings(): ChatSettings {
  const conversation = useStore((state) => state.conversations.find((c) => c.id === state.activeId));
  const pending = useStore((state) => state.pendingSettings);
  return conversation?.settings ?? pending;
}
