/*
 *  This file is part of CoCalc: Copyright © 2020 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { fromJS } from "immutable";
import { debounce } from "lodash";
import { message as antdMessage } from "antd";
import { alert_message } from "@cocalc/frontend/alerts";
import { Actions, redux } from "@cocalc/frontend/app-framework";
import { History as LanguageModelHistory } from "@cocalc/frontend/client/types";
import type { BaseEditorActions as CodeEditorActions } from "@cocalc/frontend/frame-editors/base-editor/actions-base";
import {
  modelDisplayName,
  modelMentionMarkup,
} from "@cocalc/frontend/frame-editors/ai/model-names";
import { openProjectDocs } from "@cocalc/frontend/docs/navigation";
import Fragment from "@cocalc/frontend/misc/fragment-id";
import { canUseSyncDocHistory } from "@cocalc/frontend/lib/syncdoc-history";
import { loadWithRetry } from "@cocalc/frontend/app/lazy-with-retry";
import { getLogger } from "@cocalc/conat/logger";

import { webapp_client } from "@cocalc/frontend/webapp-client";
import { ImmerDB } from "@cocalc/sync/editor/immer-db";
import {
  isLanguageModel,
  isLanguageModelService,
  type LanguageModel,
} from "@cocalc/util/db-schema/ai-models";
import { history_path, isValidUUID, uuid } from "@cocalc/util/misc";
import {
  normalizeCodexGoalSnapshot,
  validateCodexGoalCommand,
} from "@cocalc/util/ai/codex-goal";
import type {
  CodexGoalSnapshot,
  CodexGoalCommand,
  CodexGoalAck,
} from "@cocalc/util/ai/codex-goal";
import { messageToMarkdown } from "./message-to-markdown";
import { getSortedDates } from "./sorted-dates";
import { getUserName } from "./user-name";
import { ChatState, ChatStore } from "./store";
import { handleSyncDBChange, initFromSyncDB } from "./sync";
import {
  normalizeChatMessage,
  CURRENT_CHAT_MESSAGE_VERSION,
} from "./normalize";
import type {
  ChatMessage,
  ChatMessageTyped,
  Feedback,
  MessageHistory,
} from "./types";
import {
  CHAT_SCHEMA_V2,
  CHAT_THREAD_META_ROW_DATE,
  addToHistory,
  threadConfigRecordKey,
  CONTEXT_CLEARED_FIELD,
  CONTEXT_FENCE_VERSION,
  planThreadFork,
  buildForkedThread,
  sharedCodexThreadConfig,
  type ThreadForkSource,
  type ChatThreadAnchor,
  type ChatThreadResolvedMeta,
  type CodexThreadConfig,
  type CodexCompletionNotificationOverride,
} from "@cocalc/chat";
import { normalizeCodexCompletionNotificationOverride } from "@cocalc/util/notification-preferences";
import {
  chooseAnchorThread,
  parseThreadAnchor,
  parseThreadResolved,
} from "./anchors";
import {
  DEFAULT_CODEX_MODEL_NAME,
  normalizeCodexSessionId,
  resolveCodexServiceTier,
  resolveCodexSessionMode,
  isCodexModelName,
  type CodexSessionMode,
} from "@cocalc/util/ai/codex";
import {
  toISOString,
  toMsString,
  orderLinearThreadMessages,
  stableDraftKeyFromThreadKey,
} from "./utils";
import type { AcpChatContext } from "@cocalc/conat/ai/acp/types";
import {
  chatReaderStarsKey,
  chatReaderStateKey,
  openProjectReadState,
  type ProjectReadStateStore,
} from "@cocalc/conat/project/read-state";
import {
  readerItems,
  type ReaderChange,
  type ReaderState,
} from "./reader-model";
import {
  field,
  historyArray,
  dateValue,
  editingArray,
  parentMessageId,
  senderId,
} from "./access";
import { ChatMessageCache, type ThreadIndexEntry } from "./message-cache";
import { processAI as processAIExternal } from "./actions/ai";
import {
  hostCompatibleHarnessRuntime,
  parseAcpHarnessRuntime,
} from "@cocalc/util/ai/runtime";
import { readHarnessCredentialSelection } from "./harness-credential-selection";
import type { AcpHarnessRuntime } from "@cocalc/util/ai/runtime";
import { parseHarnessSessionSettings } from "@cocalc/util/ai/harness-controls";
import type { HarnessSessionSettings } from "@cocalc/util/ai/harness-controls";
import { getDefaultCodexSessionMode } from "./codex-defaults";
import {
  copyPaymentSelection,
  requireSavedPaymentSelectionToCopy,
} from "./payment-selection-store";
import {
  buildThreadNotificationPlan,
  sendThreadFollowerNotifications,
} from "./thread-notifications";
import { touchConversation } from "@cocalc/frontend/people/api";
import { isAnyChatOverlayOpen } from "./drawer-overlay-state";
import type {
  ChatArchiveExportOptions,
  ChatArchiveImportOptions,
  ChatArchiveImportResult,
  ChatExportOpenRequest,
} from "./export-types";
import type { ChatComposerDraftAppendRequest } from "./composer-draft-types";
import { validateArtifactFeedback } from "@cocalc/chat";
import type { ArtifactFeedback } from "@cocalc/chat";

const AUTOSAVE_INTERVAL = 15_000;
const logger = getLogger("frontend:chat:actions");
const THREAD_CONFIG_EVENT = "chat-thread-config";
const warnedMissingThreadIds = new Set<string>();
let lastGeneratedChatMessageMs = 0;

export function shouldOptimisticallyStopGeneratingLocally(opts?: {
  threadId?: string;
}): boolean {
  return `${opts?.threadId ?? ""}`.trim().length === 0;
}

function sanitizeImportFilename(value: string, fallback = "chat-import.zip") {
  const trimmed = `${value ?? ""}`.trim();
  if (!trimmed) return fallback;
  const sanitized = trimmed.replace(/[^A-Za-z0-9._-]+/g, "-");
  return sanitized || fallback;
}

function parentDirectoryOfChatPath(chatPath: string): string {
  const normalized = `${chatPath ?? ""}`.trim();
  if (!normalized) return ".";
  const index = normalized.lastIndexOf("/");
  return index <= 0 ? "." : normalized.slice(0, index);
}

function parseExecJsonResult(result: any): any {
  const stdout = `${result?.stdout ?? ""}`.trim();
  if (!stdout) return undefined;
  return JSON.parse(stdout);
}

function getChangeCount(changes: unknown): number {
  if (changes == null) {
    return 0;
  }
  if (Array.isArray(changes) || typeof (changes as any).length === "number") {
    return Math.max(0, Number((changes as any).length) || 0);
  }
  if (typeof (changes as any).size === "number") {
    return Math.max(0, Number((changes as any).size) || 0);
  }
  if (typeof (changes as any)[Symbol.iterator] === "function") {
    let count = 0;
    for (const _ of changes as Iterable<unknown>) {
      count += 1;
    }
    return count;
  }
  return 1;
}

function nextChatMessageDate(actions: ChatActions): Date {
  let candidate = Math.max(
    webapp_client.server_time().valueOf(),
    lastGeneratedChatMessageMs + 1,
  );
  let collisions = 0;
  while (
    actions.getMessageByDate?.(candidate) ??
    actions.getAllMessages?.().has(`${candidate}`)
  ) {
    collisions += 1;
    candidate += 1;
  }
  if (collisions > 0) {
    console.warn("chat send timestamp collision avoided", {
      collisions,
      candidate,
    });
  }
  lastGeneratedChatMessageMs = candidate;
  return new Date(candidate);
}

export type ThreadAgentKind = "acp" | "none";
export type ThreadAgentMode = "interactive" | "single_turn";

export interface NewThreadAgentOptions {
  mode: "codex" | "human" | "acp";
  runtime?: AcpHarnessRuntime;
  model?: string;
  codexConfig?: Partial<CodexThreadConfig>;
}

export interface NewThreadAppearanceOptions {
  color?: string;
  accentColor?: string;
  icon?: string;
  image?: string;
}

export interface PreparedChatSendIdentity {
  date: string;
  message_id: string;
  thread_id: string;
}

export interface ThreadMetadataSnapshot {
  agent_runtime?: AcpHarnessRuntime;
  agent_runtime_controls?: unknown;
  agent_session_id?: string;
  agent_session_generation?: string;
  context_generation?: string;
  context_cleared_at?: string;
  acp_goal?: CodexGoalSnapshot;
  acp_goal_request?: CodexGoalCommand;
  acp_goal_ack?: CodexGoalAck;
  thread_date?: string;
  name?: string;
  anchor?: ChatThreadAnchor;
  resolved?: ChatThreadResolvedMeta;
  thread_color?: string;
  thread_accent_color?: string;
  thread_icon?: string;
  thread_image?: string;
  archived_chat_rows?: number;
  latest_chat_date_ms?: number;
  pin?: boolean;
  archived?: boolean;
  agent_kind?: ThreadAgentKind;
  agent_model?: LanguageModel;
  agent_mode?: ThreadAgentMode;
  acp_config?: CodexThreadConfig | null;
  codex_completion_notification?: CodexCompletionNotificationOverride;
  notification_followers?: string[];
  notification_muted?: string[];
}

function deriveThreadAgentFromMetadata(args: {
  metadata?: ThreadMetadataSnapshot;
  codexConfig?: CodexThreadConfig;
}): NewThreadAgentOptions | undefined {
  const metadata = args.metadata;
  if (metadata?.agent_runtime != null)
    return {
      mode: "acp",
      runtime: parseAcpHarnessRuntime(metadata.agent_runtime),
    };
  const codexConfig = args.codexConfig;
  const agentModel =
    typeof metadata?.agent_model === "string" && metadata.agent_model.trim()
      ? metadata.agent_model.trim()
      : undefined;
  if (
    codexConfig != null ||
    metadata?.agent_kind === "acp" ||
    (agentModel != null && isCodexModelName(agentModel))
  ) {
    const model =
      codexConfig?.model?.trim() || agentModel || DEFAULT_CODEX_MODEL_NAME;
    return {
      mode: "codex",
      model,
      codexConfig: codexConfig ?? { model },
    };
  }
  if (metadata?.agent_kind === "none") {
    return {
      mode: "human",
    };
  }
  return undefined;
}

function deriveThreadAppearanceFromMetadata(
  metadata?: ThreadMetadataSnapshot,
): NewThreadAppearanceOptions | undefined {
  if (metadata == null) return undefined;
  const color = metadata.thread_color?.trim();
  const accentColor = metadata.thread_accent_color?.trim();
  const icon = metadata.thread_icon?.trim();
  const image = metadata.thread_image?.trim();
  if (!color && !accentColor && !icon && !image) {
    return undefined;
  }
  return {
    color,
    accentColor,
    icon,
    image,
  };
}

function normalizeAgentKind(value: unknown): ThreadAgentKind | undefined {
  if (value === "acp" || value === "none") return value;
  return undefined;
}

function normalizeAgentMode(value: unknown): ThreadAgentMode | undefined {
  if (value === "interactive" || value === "single_turn") return value;
  return undefined;
}

function normalizeSessionMode(
  config?: Partial<CodexThreadConfig>,
): CodexSessionMode | undefined {
  const mode = resolveCodexSessionMode(config as CodexThreadConfig);
  if (
    mode === "read-only" ||
    mode === "workspace-write" ||
    mode === "full-access"
  ) {
    return mode;
  }
  return undefined;
}

function buildNewThreadConfig({
  name,
  threadAgent,
  threadAppearance,
}: {
  name?: string;
  threadAgent?: NewThreadAgentOptions;
  threadAppearance?: NewThreadAppearanceOptions;
}): {
  threadConfigPatch: Record<string, unknown>;
  acpConfigOverride?: Partial<CodexThreadConfig>;
} {
  const threadConfigPatch: Record<string, unknown> = {};
  const trimmedName = name?.trim();
  if (trimmedName) {
    threadConfigPatch.name = trimmedName;
  }
  const threadColor = threadAppearance?.color?.trim();
  const threadAccentColor = threadAppearance?.accentColor?.trim();
  const threadIcon = threadAppearance?.icon?.trim();
  const threadImage = threadAppearance?.image?.trim();
  if (threadColor) {
    threadConfigPatch.thread_color = threadColor;
  }
  if (threadAccentColor) {
    threadConfigPatch.thread_accent_color = threadAccentColor;
  }
  if (threadIcon) {
    threadConfigPatch.thread_icon = threadIcon;
  }
  if (threadImage) {
    threadConfigPatch.thread_image = threadImage;
  }
  const agentMode = threadAgent?.mode;
  const agentModel = threadAgent?.model?.trim();
  let acpConfigOverride: Partial<CodexThreadConfig> | undefined;
  if (agentMode === "human") {
    threadConfigPatch.acp_config = null;
    threadConfigPatch.agent_kind = "none";
    threadConfigPatch.agent_model = null;
    threadConfigPatch.agent_mode = null;
  } else if (agentMode === "acp") {
    // Stored runtimes are read by hosts that may run an older release.
    threadConfigPatch.agent_runtime = hostCompatibleHarnessRuntime(
      parseAcpHarnessRuntime(threadAgent?.runtime),
    );
    threadConfigPatch.agent_kind = "acp";
    threadConfigPatch.agent_model = "acp-harness";
    threadConfigPatch.agent_mode = "interactive";
    threadConfigPatch.acp_config = null;
  } else if (agentMode === "codex") {
    const model = agentModel || DEFAULT_CODEX_MODEL_NAME;
    const defaultSessionMode = getDefaultCodexSessionMode();
    const codexConfig = {
      ...(threadAgent?.codexConfig ?? {}),
      model,
    } as CodexThreadConfig;
    const normalizedSessionMode = normalizeSessionMode(codexConfig);
    const sessionMode = normalizedSessionMode ?? defaultSessionMode;
    codexConfig.sessionMode = sessionMode;
    codexConfig.allowWrite = sessionMode !== "read-only";
    threadConfigPatch.acp_config = codexConfig;
    acpConfigOverride = codexConfig;
    threadConfigPatch.agent_kind = "acp";
    threadConfigPatch.agent_model = model;
    threadConfigPatch.agent_mode = "interactive";
  }
  return { threadConfigPatch, acpConfigOverride };
}

function showChatNotificationSuccessToast(
  user_map: any,
  account_ids: string[],
) {
  const ids = Array.from(new Set(account_ids)).filter((id) => isValidUUID(id));
  if (ids.length === 0) return;
  const shown = ids.slice(0, 3).map((id) => getUserName(user_map, id));
  const extra = ids.length - shown.length;
  const label =
    extra > 0 ? `${shown.join(", ")} and ${extra} more` : shown.join(", ");
  antdMessage.success({
    content: `Notified ${label} via chat follow-up.`,
    duration: 2,
  });
}

function readerStateFrom(
  store: ProjectReadStateStore,
  path: string,
  threadId: string,
): ReaderState {
  const entry = store.get(chatReaderStateKey(path, threadId));
  if (entry?.kind !== "chat-reader") return {};
  const { kind: _kind, t: _t, ...state } = entry;
  return state;
}

function readerStarsFrom(
  store: ProjectReadStateStore,
  path: string,
  threadId: string,
): string[] {
  const entry = store.get(chatReaderStarsKey(path, threadId));
  return entry?.kind === "chat-reader-stars" && Array.isArray(entry.s)
    ? entry.s.filter((id): id is string => typeof id === "string")
    : [];
}

export function collectThreadMessages({
  messages,
  threadId,
}: {
  messages: Map<string, ChatMessageTyped>;
  threadId: string;
}): ChatMessageTyped[] | undefined {
  if (!messages || messages.size === 0) return undefined;
  const normalized = typeof threadId === "string" ? threadId.trim() : "";
  if (!normalized) return undefined;
  const list: ChatMessageTyped[] = [];
  for (const msg of messages.values()) {
    if (field<string>(msg, "thread_id") === normalized) {
      list.push(msg);
    }
  }
  return orderLinearThreadMessages(list);
}

function chatRowWhere({
  sender_id,
  date,
  message_id,
  thread_id,
}: {
  sender_id?: string;
  date?: Date | string | number;
  message_id?: string;
  thread_id?: string;
}): Record<string, unknown> | undefined {
  const dateIso = toISOString(date);
  const senderId0 = `${sender_id ?? ""}`.trim();
  if (!dateIso || !senderId0) return undefined;
  const where: Record<string, unknown> = {
    event: "chat",
    date: dateIso,
    sender_id: senderId0,
  };
  const messageId0 = `${message_id ?? ""}`.trim();
  if (messageId0) {
    where.message_id = messageId0;
  }
  const threadId0 = `${thread_id ?? ""}`.trim();
  if (threadId0) {
    where.thread_id = threadId0;
  }
  return where;
}

export function resolveThreadAgentModel({
  date,
  messages,
  threadId,
  getThreadMetadata,
}: {
  date: Date;
  messages?: Map<string, ChatMessageTyped>;
  threadId?: string;
  getThreadMetadata: (
    threadKey: string,
    opts?: { threadId?: string },
  ) => ThreadMetadataSnapshot;
}): false | LanguageModel {
  const explicitThreadId =
    typeof threadId === "string" && threadId.trim().length > 0
      ? threadId.trim()
      : undefined;
  const derivedThreadId =
    explicitThreadId ??
    (() => {
      if (!messages || !date) return undefined;
      const msg = messages.get(`${date.valueOf()}`);
      const id = field<string>(msg, "thread_id");
      return typeof id === "string" && id.trim().length > 0
        ? id.trim()
        : undefined;
    })();
  if (!derivedThreadId) return false;
  const metadata = getThreadMetadata(derivedThreadId, {
    threadId: derivedThreadId,
  });
  const agentModel =
    typeof metadata.agent_model === "string" && metadata.agent_model.trim()
      ? metadata.agent_model.trim()
      : undefined;
  const configuredModel =
    typeof metadata.acp_config?.model === "string" &&
    metadata.acp_config.model.trim()
      ? metadata.acp_config.model.trim()
      : undefined;
  if (metadata.agent_kind === "acp" || metadata.acp_config != null) {
    return configuredModel ?? agentModel ?? DEFAULT_CODEX_MODEL_NAME;
  }
  if (agentModel && isCodexModelName(agentModel)) {
    return agentModel;
  }
  return false;
}

export class ChatActions extends Actions<ChatState> {
  public syncdb?: ImmerDB;
  public store?: ChatStore;
  // We use this to ensure at most once chatgpt output is streaming
  // at a time in a given chatroom.  I saw a bug where hundreds started
  // at once and it really did send them all to openai at once, and
  // this prevents that at least.
  public chatStreams: Set<string> = new Set([]);
  public frameId: string = "";
  // Whether agent turns sent from here are workbench-enabled (publish their
  // durable results as cards). On for every surface unless one turns it off.
  public workbenchEnabled = true;
  // this might not be set for deprecated side chat:
  public frameTreeActions?: CodeEditorActions;
  public openExportModal?: (opts?: ChatExportOpenRequest) => void;
  public openImportModal?: () => void;
  public appendToComposerDraft?: (
    request: ChatComposerDraftAppendRequest,
  ) => void;
  public stageArtifactFeedback?: (feedback: ArtifactFeedback) => Promise<void>;
  // Shared message cache for this actions instance; used by both React and actions.
  public messageCache?: ChatMessageCache;
  private chatStoreRegistrationAttempted: Set<string> = new Set();
  private projectReadState?: ProjectReadStateStore;
  private projectReadStateKey?: string;
  private projectReadStateInit?: Promise<ProjectReadStateStore | undefined>;
  private projectReadStateCleanup?: () => void;
  private codexAttentionOpenToken = 0;
  // Reader changes made before the read-state store opened: applied, in
  // order, to what it holds once it opens.
  private pendingReaderUpdates = new Map<string, ReaderChange[]>();
  private pendingReaderStars = new Map<
    string,
    ((starred: string[]) => string[])[]
  >();
  private pendingThreadReads: Map<
    string,
    { count: number; messageId: string; at: Date }
  > = new Map();
  private lastSyncdbNotReadyAlertAt = 0;

  set_syncdb = (
    syncdb: ImmerDB,
    store: ChatStore,
    messageCache: ChatMessageCache,
  ): void => {
    if (this.syncdb != null) {
      this.syncdb.removeListener("change", this.autosave);
    }
    this.syncdb = syncdb;
    this.store = store;

    this.messageCache = messageCache;

    // trigger react subscribers to re-render when syncdb attaches
    this.store?.setState({ syncdbReady: Date.now() });

    // save periodically to disk
    this.syncdb.on("change", this.autosave);
    this.ensureChatStoreRegistered();
    this.ensureProjectReadState();
  };

  private ensureChatStoreRegistered = (): void => {
    const project_id = this.store?.get("project_id");
    const path = this.store?.get("path");
    if (!project_id || !path) return;
    const key = `${project_id}:${path}`;
    const hubProjects = webapp_client.conat_client?.hub?.projects;
    if (!hubProjects) return;
    if (this.chatStoreRegistrationAttempted.has(key)) return;
    this.chatStoreRegistrationAttempted.add(key);
    void hubProjects
      .chatStoreStats({
        project_id,
        chat_path: path,
      })
      .catch((err) => {
        console.warn("chat offload registration failed", {
          project_id,
          path,
          err: `${err}`,
        });
      });
  };

  // Read the current chat messages directly from the SyncDoc (Immer).
  getAllMessages = (): Map<string, ChatMessageTyped> => {
    if (this.messageCache) {
      return this.messageCache.getMessages();
    }
    // empty fallback since syncdb isn't defined yet
    return new Map<string, ChatMessageTyped>();
  };

  // Thread index metadata for the current chatroom.
  getThreadIndex = (): Map<string, ThreadIndexEntry> => {
    if (this.messageCache) {
      return this.messageCache.getThreadIndex();
    }
    return new Map();
  };

  getMessageById = (messageId?: string): ChatMessageTyped | undefined => {
    if (!messageId || !this.messageCache) return;
    return this.messageCache.getByMessageId(messageId) as ChatMessageTyped;
  };

  getMessageDateKeyById = (messageId?: string): string | undefined => {
    if (!messageId || !this.messageCache) return;
    return this.messageCache.getMessageIdIndex().get(messageId);
  };

  getMessageByDate = (
    date?: Date | string | number,
  ): ChatMessageTyped | undefined => {
    if (!this.messageCache || date == null) return;
    const key = toMsString(date);
    return this.messageCache.getByDateKey(key) as ChatMessageTyped | undefined;
  };

  private toImmutableRecord(record: any): any {
    if (record == null) return null;
    return typeof record?.get === "function" ? record : fromJS(record);
  }

  isSyncdbReady = (): boolean => {
    if (this.syncdb == null) return false;
    const state = this.syncdb.get_state?.();
    return state == null || state === "ready";
  };

  isClosed = (): boolean => {
    if (this.syncdb == null) return true;
    return this.syncdb.get_state?.() === "closed";
  };

  debugChatState = () => {
    return {
      name: this.name,
      frameId: this.frameId,
      hasSyncdb: this.syncdb != null,
      syncdbState: this.syncdb?.get_state?.(),
      syncdbLiveConnected: this.syncdb?.is_live_connected?.(),
      syncdbDebug: this.syncdb?.debug_live_connection_state?.(),
      isClosed: this.isClosed(),
      isSyncdbReady: this.isSyncdbReady(),
      hasMessageCache: this.messageCache != null,
      messageCache: this.messageCache?.debugState?.(),
      store: {
        project_id: this.store?.get?.("project_id"),
        path: this.store?.get?.("path"),
        read_only: this.store?.get?.("read_only"),
        syncdbReady: this.store?.get?.("syncdbReady"),
        readStateVersion: this.store?.get?.("readStateVersion"),
      },
    };
  };

  reserveChatSendIdentity = ({
    reply_thread_id,
  }: {
    reply_thread_id?: string;
  } = {}): PreparedChatSendIdentity => {
    const date = nextChatMessageDate(this);
    const explicitReplyThreadId =
      typeof reply_thread_id === "string" ? reply_thread_id.trim() : "";
    return {
      date: date.toISOString(),
      message_id: uuid(),
      thread_id: explicitReplyThreadId || uuid(),
    };
  };

  private warnSyncdbNotReady = (): void => {
    const now = Date.now();
    if (now - this.lastSyncdbNotReadyAlertAt < 2000) return;
    this.lastSyncdbNotReadyAlertAt = now;
    alert_message({
      type: "warning",
      message: "Chat is still loading. Please wait a moment, then try again.",
    });
  };

  private setSyncdb = (obj: any): boolean => {
    if (!this.isSyncdbReady()) {
      this.warnSyncdbNotReady();
      return false;
    }
    this.syncdb?.set(obj);
    return true;
  };

  private getSyncdbOne(where: Record<string, unknown>): any | null {
    if (this.syncdb == null) return null;
    const state = this.syncdb.get_state?.();
    if (state != null && state !== "ready") return null;
    try {
      return this.syncdb.get_one(where) ?? null;
    } catch {
      return null;
    }
  }

  private getSyncdbMany(where: Record<string, unknown>): any[] {
    if (this.syncdb == null) return [];
    const state = this.syncdb.get_state?.();
    if (state != null && state !== "ready") return [];
    try {
      const rows = this.syncdb.get(where);
      // Chat syncdb is ImmerDB, so `get(...)` returns plain JS rows.
      if (Array.isArray(rows)) return rows;
    } catch {
      // ignore and return empty
    }
    return [];
  }

  // Dispose resources tied to this actions instance.
  dispose(): void {
    // do NOT dispose of messageCache and syncdb here; that's managed
    // elsewhere.
    this.openExportModal = undefined;
    this.openImportModal = undefined;
    this.messageCache = undefined;
    this.syncdb?.removeListener("change", this.autosave);
    this.syncdb = undefined;
    this.clearProjectReadState();
  }

  private touchReadStateVersion = (): void => {
    this.store?.setState({ readStateVersion: Date.now() });
  };

  private clearProjectReadState = (): void => {
    this.projectReadStateCleanup?.();
    this.projectReadStateCleanup = undefined;
    this.projectReadState?.close();
    this.projectReadState = undefined;
    this.projectReadStateKey = undefined;
    this.projectReadStateInit = undefined;
    this.pendingThreadReads.clear();
    this.pendingReaderUpdates.clear();
    this.pendingReaderStars.clear();
  };

  private flushPendingThreadReads = (
    store: ProjectReadStateStore,
    path: string,
  ): void => {
    const pendingReader = [...this.pendingReaderUpdates];
    this.pendingReaderUpdates.clear();
    for (const [threadId, changes] of pendingReader) {
      for (const change of changes) {
        this.applyReaderChange(store, path, threadId, change);
      }
    }
    const pendingStars = [...this.pendingReaderStars];
    this.pendingReaderStars.clear();
    for (const [threadId, changes] of pendingStars) {
      for (const change of changes) {
        this.applyReaderStars(store, path, threadId, change);
      }
    }
    if (this.pendingThreadReads.size === 0) {
      return;
    }
    for (const [threadId, pending] of this.pendingThreadReads.entries()) {
      store.markChatThreadRead(path, threadId, {
        message_id: pending.messageId,
        at: pending.at,
      });
    }
    this.pendingThreadReads.clear();
    this.touchReadStateVersion();
  };

  private ensureProjectReadState = (): ProjectReadStateStore | undefined => {
    const project_id = this.store?.get("project_id");
    const path = this.store?.get("path");
    const accountStore =
      this.redux?.getStore?.("account") ?? redux.getStore("account");
    const account_id = accountStore?.get_account_id?.();
    if (!project_id || !path || !account_id) {
      return undefined;
    }
    const key = `${project_id}:${account_id}`;
    if (this.projectReadStateKey === key && this.projectReadState != null) {
      if (!this.projectReadState.isClosed?.()) {
        return this.projectReadState;
      }
      this.clearProjectReadState();
    }
    if (this.projectReadStateKey === key && this.projectReadStateInit != null) {
      return undefined;
    }
    if (this.projectReadStateKey !== key) {
      this.clearProjectReadState();
      this.projectReadStateKey = key;
    }
    this.projectReadStateInit = webapp_client.conat_client
      .projectConat({
        project_id,
        caller: "ChatActions.ensureProjectReadState",
      })
      .then((client) =>
        openProjectReadState({
          account_id,
          project_id,
          client,
        }),
      )
      .then((store) => {
        if (this.projectReadStateKey !== key) {
          store.close();
          return undefined;
        }
        this.projectReadState = store;
        this.projectReadStateInit = undefined;
        this.projectReadStateCleanup = store.onChange(() => {
          this.touchReadStateVersion();
        });
        this.flushPendingThreadReads(store, path);
        this.touchReadStateVersion();
        return store;
      })
      .catch((err) => {
        if (this.projectReadStateKey === key) {
          this.projectReadStateInit = undefined;
        }
        console.warn("chat read-state init failed", {
          project_id,
          path,
          err: `${err}`,
        });
        return undefined;
      });
    return undefined;
  };

  private resolveReadWatermark = (
    threadKey: string,
    count: number,
  ):
    | { threadId: string; messageId: string; at: Date; count: number }
    | undefined => {
    const threadId = this.normalizeThreadId(threadKey);
    if (!threadId) {
      return undefined;
    }
    const threadMessages = this.getMessagesInThread(threadId) ?? [];
    if (threadMessages.length === 0) {
      return undefined;
    }
    const clamped = Math.max(
      0,
      Math.min(Math.floor(count), threadMessages.length),
    );
    if (clamped <= 0) {
      return undefined;
    }
    const message = threadMessages[clamped - 1];
    const messageId = `${(message as any)?.message_id ?? ""}`.trim();
    if (!messageId) {
      return undefined;
    }
    const at = dateValue(message) ?? new Date();
    return { threadId, messageId, at, count: clamped };
  };

  // Initialize the state of the store from the contents of the syncdb.
  init_from_syncdb = (): void => {
    if (this.syncdb == null) {
      return;
    }
    initFromSyncDB({ syncdb: this.syncdb, store: this.store });
  };

  syncdbChange = (changes): void => {
    if (this.syncdb == null) {
      return;
    }
    handleSyncDBChange({ changes, store: this.store, syncdb: this.syncdb });
  };

  feedback = (message: ChatMessageTyped, feedback: Feedback | null) => {
    if (this.syncdb == null) return;
    const date = dateValue(message);
    if (!(date instanceof Date)) return;
    const dateIso = toISOString(date);
    if (!dateIso) return;
    const account_id = this.redux.getStore("account").get_account_id();
    const messageId = field<string>(message, "message_id");
    const threadId = field<string>(message, "thread_id");
    const where = chatRowWhere({
      date: dateIso,
      sender_id: senderId(message),
      message_id: messageId,
      thread_id: threadId,
    });
    if (!where) return;
    const cur = this.getSyncdbOne(where);
    const feedbacksRaw = field<any>(cur, "feedback");
    const feedbacks =
      typeof (feedbacksRaw as any)?.toJS === "function"
        ? (feedbacksRaw as any).toJS()
        : (feedbacksRaw ?? {});
    const next = { ...feedbacks, [account_id]: feedback };
    this.setSyncdb({
      ...where,
      feedback: next,
    });
    this.syncdb.commit();
    const model = this.isLanguageModelThread(date);
    if (isLanguageModel(model)) {
    }
  };

  // The second parameter is used for sending a message by
  // chatgpt, which is currently managed by the frontend
  // (not the project).  Also the async doesn't finish until
  // chatgpt is totally done.
  sendChat = ({
    input,
    artifact_feedback,
    acp_prompt,
    acp_context,
    sender_id = this.redux.getStore("account").get_account_id(),
    reply_thread_id,
    tag,
    noNotification,
    submitMentionsRef,
    extraInput,
    send_mode,
    name,
    threadAgent,
    threadAppearance,
    preserveSelectedThread,
    skipModelDispatch,
    postOnly,
    parent_message_id,
    acpConfigOverride,
    chatIdentity,
    recoveredNotSent,
    skipDraftDelete,
  }: {
    input?: string;
    artifact_feedback?: ArtifactFeedback;
    acp_prompt?: string;
    /** For the agent only, after the prompt: e.g. which turn was open. */
    acp_context?: string;
    sender_id?: string;
    reply_thread_id?: string;
    tag?: string;
    noNotification?: boolean;
    submitMentionsRef?;
    extraInput?: string;
    send_mode?: "immediate";
    // if name is given, rename thread to have that name
    name?: string;
    // optional thread-level AI behavior for new root threads
    threadAgent?: NewThreadAgentOptions;
    // optional thread-level appearance defaults for new root threads
    threadAppearance?: NewThreadAppearanceOptions;
    // if true, keep the current selected thread after sending
    preserveSelectedThread?: boolean;
    // if true, append message but never dispatch to model/agent runtime
    skipModelDispatch?: boolean;
    postOnly?: boolean;
    // direct parent for linear thread placement
    parent_message_id?: string;
    // explicit ACP config snapshot to use for immediate dispatch
    acpConfigOverride?: Partial<CodexThreadConfig>;
    // stable identity reserved before clearing the composer/outbox entry
    chatIdentity?: PreparedChatSendIdentity;
    // recovered agent input should be visible as user-authored but not sent
    recoveredNotSent?: boolean;
    // recovery replay should not delete whatever the user is composing now
    skipDraftDelete?: boolean;
  }): string => {
    if (this.syncdb == null || this.store == null) {
      console.warn("attempt to sendChat before chat actions initialized");
      // WARNING: give an error or try again later?
      return "";
    }
    if (!this.isSyncdbReady()) {
      this.warnSyncdbNotReady();
      return "";
    }
    const time_stamp: Date = chatIdentity?.date
      ? new Date(chatIdentity.date)
      : nextChatMessageDate(this);
    if (!Number.isFinite(time_stamp.valueOf())) {
      console.warn("chat sendChat skipped: invalid reserved timestamp", {
        date: chatIdentity?.date,
      });
      return "";
    }
    const time_stamp_str = time_stamp.toISOString();
    const message_id = chatIdentity?.message_id ?? uuid();
    const trimmedAcpPrompt = `${acp_prompt ?? ""}`.trim() || undefined;
    let thread_id: string;
    let resolvedParentMessageId: string | undefined;
    const explicitReplyThreadId =
      typeof reply_thread_id === "string" ? reply_thread_id.trim() : "";
    if (!explicitReplyThreadId) {
      thread_id = chatIdentity?.thread_id ?? uuid();
    } else {
      thread_id = explicitReplyThreadId;
      if (!thread_id) {
        console.warn("chat sendChat reply skipped: missing reply_thread_id", {
          reply_thread_id,
        });
        return "";
      }
      const threadMessages = this.getMessagesInThread(thread_id) ?? [];
      const explicitParentMessageId =
        typeof parent_message_id === "string" ? parent_message_id.trim() : "";
      const latestMessageId =
        `${(threadMessages[threadMessages.length - 1] as any)?.message_id ?? ""}`.trim();
      resolvedParentMessageId =
        explicitParentMessageId || latestMessageId || undefined;
    }
    const mentionsInput =
      submitMentionsRef?.current?.({
        chat: `${time_stamp.valueOf()}`,
        thread: thread_id,
      }) ?? "";
    if (extraInput != null) {
      // Prefer mention-processed content when available; otherwise use explicit input.
      input = mentionsInput.trim().length > 0 ? mentionsInput : extraInput;
    } else if (mentionsInput.trim().length > 0) {
      input = mentionsInput;
    }
    input = input?.trim();
    if (!input) {
      // do not send when there is nothing to send.
      return "";
    }
    const previousThreadMessages = explicitReplyThreadId
      ? (this.getMessagesInThread(thread_id) ?? [])
      : [];
    const trimmedName = name?.trim();
    let effectiveAcpConfigOverride = acpConfigOverride;
    const message = {
      sender_id,
      event: "chat",
      schema_version: CURRENT_CHAT_MESSAGE_VERSION,
      history: [
        {
          author_id: sender_id,
          content: input,
          date: time_stamp_str,
        },
      ],
      date: time_stamp_str,
      message_id,
      thread_id,
      parent_message_id: resolvedParentMessageId,
      editing: {},
    } as ChatMessage;
    if (postOnly) (message as any).post_only = true;
    if (!postOnly && send_mode === "immediate") {
      (message as any).acp_send_mode = "immediate";
      if (recoveredNotSent !== true) {
        (message as any).acp_state = "sending";
      }
    }
    if (!postOnly && recoveredNotSent === true) {
      (message as any).acp_state = "not-sent";
    }
    if (trimmedAcpPrompt) {
      (message as any).acp_prompt = trimmedAcpPrompt;
    }
    const trimmedAcpContext = `${acp_context ?? ""}`.trim();
    if (trimmedAcpContext && !postOnly) {
      (message as any).acp_context = trimmedAcpContext.slice(0, 2000);
    }
    if (artifact_feedback) {
      const feedback = validateArtifactFeedback(artifact_feedback);
      if (feedback.thread_id !== thread_id) return "";
      (message as any).artifact_feedback = feedback;
    }
    if (trimmedName && !explicitReplyThreadId) {
      (message as any).name = trimmedName;
    }
    if (!this.setSyncdb(message)) {
      return "";
    }
    const initialAcpState = postOnly
      ? undefined
      : recoveredNotSent === true
        ? "not-sent"
        : send_mode === "immediate"
          ? "sending"
          : undefined;
    if (initialAcpState != null) {
      const nextAcpState = (this.store.get("acpState") ?? fromJS({})).set(
        `message:${message_id}`,
        initialAcpState,
      );
      this.store.setState({ acpState: nextAcpState });
    }
    if (!postOnly && send_mode === "immediate") {
      // Syncdoc changes are throttled, but guidance must move from the composer
      // into the running activity immediately. The authoritative row replaces
      // this exact message_id/date when the syncdoc change arrives.
      this.messageCache?.upsertLocalMessage(message);
    }
    if (!explicitReplyThreadId) {
      const threadKey = thread_id;
      const {
        threadConfigPatch,
        acpConfigOverride: newThreadAcpConfigOverride,
      } = buildNewThreadConfig({
        name: trimmedName,
        threadAgent,
        threadAppearance,
      });
      effectiveAcpConfigOverride =
        newThreadAcpConfigOverride ?? effectiveAcpConfigOverride;
      this.setThreadConfigRecord(threadKey, threadConfigPatch, {
        threadId: thread_id,
        date: time_stamp,
      });
    }
    let selectedThreadKey: string;
    if (!explicitReplyThreadId) {
      if (!skipDraftDelete) {
        this.deleteDraft(0);
      }
      if (!preserveSelectedThread) {
        this.clearAllFilters();
      }
      selectedThreadKey = thread_id;
    } else {
      selectedThreadKey = thread_id;
    }
    if (selectedThreadKey != "0" && !preserveSelectedThread) {
      this.setSelectedThread(selectedThreadKey);
    }
    if (trimmedName && explicitReplyThreadId) {
      this.renameThread(selectedThreadKey, trimmedName);
    }
    // Commit locally before async model dispatch. This does NOT wait for
    // backend/client propagation; it just finalizes the local patchflow state.
    this.syncdb.commit();
    const project_id = this.store?.get("project_id");
    const path = this.store?.get("path");
    if (!path) {
      throw Error("bug -- path must be defined");
    }
    const notificationProjectId =
      typeof project_id === "string" && project_id.trim()
        ? project_id
        : undefined;
    // set notification saying that we sent an actual chat
    let action;
    if (
      noNotification ||
      mentionsLanguageModel(input) ||
      this.isLanguageModelThread(undefined, thread_id)
    ) {
      // Note: don't mark it is a chat if it is with chatgpt,
      // since no point in notifying all collaborators of this.
      action = "edit";
    } else {
      action = "chat";
    }
    const threadNotificationPlan =
      action === "chat" && notificationProjectId
        ? buildThreadNotificationPlan({
            project_id: notificationProjectId,
            sender_id,
            input,
            threadMessages: previousThreadMessages,
            notificationState: this.getThreadMetadata(thread_id, {
              threadId: thread_id,
            }),
          })
        : undefined;
    if (threadNotificationPlan != null) {
      this.setThreadConfigRecord(thread_id, {
        notification_followers: threadNotificationPlan.nextFollowers,
        notification_muted: threadNotificationPlan.nextMuted,
      });
      this.syncdb.commit();
    }
    webapp_client.mark_file({
      project_id,
      path,
      action,
      ttl: 10000,
    });
    if (action === "chat" && notificationProjectId != null) {
      // Keeps the People conversation list current; a no-op for other files.
      touchConversation(notificationProjectId, path);
    }

    if (
      notificationProjectId != null &&
      threadNotificationPlan != null &&
      threadNotificationPlan.followerTargets.length > 0
    ) {
      (async () => {
        const { notified_account_ids } = await sendThreadFollowerNotifications({
          project_id: notificationProjectId,
          path,
          thread_id,
          message_id,
          date: time_stamp,
          input,
          target_account_ids: threadNotificationPlan.followerTargets,
        });
        if (notified_account_ids.length > 0) {
          showChatNotificationSuccessToast(
            this.redux.getStore("users")?.get("user_map"),
            notified_account_ids,
          );
        }
      })().catch((err) => {
        console.warn("Failed to notify chat thread followers", err);
      });
    }

    if (!skipModelDispatch && !postOnly) {
      (async () => {
        await this.processAI({
          message,
          tag,
          acpSendMode: send_mode,
          acpConfigOverride: effectiveAcpConfigOverride,
        });
      })();
    }
    return time_stamp_str;
  };

  createEmptyThread = ({
    name,
    threadAgent,
    threadAppearance,
    preserveSelectedThread,
    anchor,
    followers,
  }: {
    name?: string;
    threadAgent?: NewThreadAgentOptions;
    threadAppearance?: NewThreadAppearanceOptions;
    preserveSelectedThread?: boolean;
    anchor?: ChatThreadAnchor;
    // Accounts that follow the thread from the start, so its first message
    // notifies them (see buildThreadNotificationPlan).
    followers?: string[];
  } = {}): string => {
    if (this.syncdb == null || this.store == null) {
      console.warn(
        "attempt to createEmptyThread before chat actions initialized",
      );
      return "";
    }
    const thread_id = uuid();
    const time_stamp = nextChatMessageDate(this);
    const { threadConfigPatch } = buildNewThreadConfig({
      name,
      threadAgent,
      threadAppearance,
    });
    if (anchor != null) {
      (threadConfigPatch as Record<string, unknown>).anchor = anchor;
    }
    const initialFollowers = Array.from(
      new Set((followers ?? []).filter((id) => isValidUUID(id))),
    ).sort();
    if (initialFollowers.length > 0) {
      (threadConfigPatch as Record<string, unknown>).notification_followers =
        initialFollowers;
    }
    if (
      !this.setThreadConfigRecord(thread_id, threadConfigPatch, {
        threadId: thread_id,
        date: time_stamp,
      })
    ) {
      return "";
    }
    this.deleteDraft(0);
    if (!preserveSelectedThread) {
      this.clearAllFilters();
      this.setSelectedThread(thread_id);
    }
    this.syncdb.commit();

    const project_id = this.store?.get("project_id");
    const path = this.store?.get("path");
    if (path) {
      webapp_client.mark_file({
        project_id,
        path,
        action: "edit",
        ttl: 10000,
      });
    }
    return thread_id;
  };

  // Why the agent's context cannot be cleared right now, if it cannot. A hub
  // with the context fence lets a running turn finish in the old context; an
  // older hub would save that turn's session back and undo the clear, so
  // wait for its turn to end. Only the hub's thread state counts here.
  agentContextClearBlocked = (threadKey: string): string | undefined => {
    const thread_id = this.normalizeThreadId(threadKey);
    if (!thread_id) return undefined;
    let state = this.syncdb?.get_one?.({
      event: "chat-thread-state",
      thread_id,
    });
    if (typeof state?.toJS === "function") state = state.toJS();
    if (!["running", "queued"].includes(state?.state)) return undefined;
    if (Number(state?.context_fence) >= CONTEXT_FENCE_VERSION) return undefined;
    return "This agent's project runs an older version that cannot clear context during a turn. Stop the agent or wait for its turn to finish, then clear its context.";
  };

  // Clear the agent's context in place: its next turn starts a new session, and
  // a "Context cleared" line marks where. Earlier messages stay visible. The
  // line's id is the thread's new context generation, also kept in the thread
  // config: a turn already running finishes in the old context, and the hub
  // neither saves its session back nor steers new guidance into it.
  clearAgentContext = (threadKey: string): boolean => {
    if (!this.isSyncdbReady()) {
      this.warnSyncdbNotReady();
      return false;
    }
    const thread_id = this.normalizeThreadId(threadKey);
    if (!thread_id) return false;
    if (this.agentContextClearBlocked(thread_id)) return false;
    const date = nextChatMessageDate(this).toISOString();
    const generation = uuid();
    const context = {
      context_generation: generation,
      context_cleared_at: date,
    };
    const metadata = this.getThreadMetadata(threadKey, { threadId: thread_id });
    if (metadata?.agent_runtime != null) {
      // The stored empty session id is the harness's explicit reset marker.
      if (
        !this.setThreadConfigRecord(
          threadKey,
          { agent_session_id: "", ...context },
          { threadId: thread_id },
        )
      )
        return false;
    } else if (metadata?.acp_config != null || metadata?.agent_kind === "acp") {
      // Codex: forget the session; the generation keys the next one.
      const config = { ...(this.getCodexConfig(thread_id) ?? {}) };
      delete config.sessionId;
      if (
        !this.setThreadConfigRecord(
          threadKey,
          { acp_config: config, ...context },
          { threadId: thread_id },
        )
      )
        return false;
    } else {
      return false;
    }
    const sender_id = this.redux.getStore("account").get_account_id();
    const threadMessages = this.getMessagesInThread(thread_id) ?? [];
    const parent =
      `${(threadMessages[threadMessages.length - 1] as any)?.message_id ?? ""}`.trim();
    const marker = {
      event: "chat",
      sender_id,
      schema_version: CURRENT_CHAT_MESSAGE_VERSION,
      history: [{ author_id: sender_id, content: "Context cleared", date }],
      date,
      message_id: generation,
      thread_id,
      parent_message_id: parent || undefined,
      post_only: true,
      [CONTEXT_CLEARED_FIELD]: true,
    } as unknown as ChatMessage;
    if (!this.setSyncdb(marker)) return false;
    this.syncdb!.commit();
    void this.saveSyncdb();
    return true;
  };

  resetThread = (
    threadKey?: string,
    opts: {
      name?: string;
      preserveSelectedThread?: boolean;
      renameSourceTo?: string;
      pinNewThread?: boolean;
      unpinSourceThread?: boolean;
    } = {},
  ): string => {
    const sourceThreadKey =
      `${threadKey ?? this.store?.get?.("selectedThreadKey") ?? ""}`.trim() ||
      undefined;
    const sourceThreadId = sourceThreadKey;
    const sourceMetadata = sourceThreadKey
      ? this.getThreadMetadata(sourceThreadKey, {
          threadId: sourceThreadId,
        })
      : undefined;
    const sourceCodexConfig = sourceThreadKey
      ? this.getCodexConfig(sourceThreadKey)
      : undefined;
    const name =
      opts.name?.trim() ||
      (typeof sourceMetadata?.name === "string"
        ? sourceMetadata.name.trim()
        : "");
    const nextThreadKey = this.createEmptyThread({
      name: name || undefined,
      threadAgent: deriveThreadAgentFromMetadata({
        metadata: sourceMetadata,
        codexConfig: sourceCodexConfig,
      }),
      threadAppearance: deriveThreadAppearanceFromMetadata(sourceMetadata),
      preserveSelectedThread: opts.preserveSelectedThread,
    });
    if (!nextThreadKey) {
      return "";
    }
    const renamedSource = opts.renameSourceTo?.trim();
    if (sourceThreadKey && renamedSource) {
      this.renameThread(sourceThreadKey, renamedSource);
    }
    if (sourceThreadKey && opts.unpinSourceThread) {
      this.setThreadPin(sourceThreadKey, false);
    }
    if (opts.pinNewThread) {
      this.setThreadPin(nextThreadKey, true);
    }
    return nextThreadKey;
  };

  setEditing = (message: ChatMessageTyped, is_editing: boolean) => {
    if (this.syncdb == null) {
      // WARNING: give an error or try again later?
      return;
    }
    const author_id = this.redux.getStore("account").get_account_id();

    const editingIds = new Set(editingArray(message));
    if (is_editing) {
      if (editingIds.has(author_id)) {
        return;
      }
      editingIds.add(author_id);
    } else {
      if (!editingIds.has(author_id)) {
        return;
      }
      editingIds.delete(author_id);
    }

    const d = toISOString(dateValue(message));
    if (!d) {
      return;
    }
    this.setSyncdb({
      event: "chat",
      sender_id: senderId(message),
      message_id: field<string>(message, "message_id"),
      history: historyArray(message),
      editing: Array.from(editingIds),
      date: d,
    });
    // commit now so others users know this user is editing
    this.syncdb.commit();
  };

  // Used to edit sent messages.
  // NOTE: this is inefficient; it assumes
  //       the number of edits is small, which is reasonable -- nobody makes hundreds of distinct
  //       edits of a single message.
  sendEdit = (message: ChatMessageTyped, content: string): void => {
    if (this.syncdb == null) {
      // WARNING: give an error or try again later?
      return;
    }
    const author_id = this.redux.getStore("account").get_account_id();
    // OPTIMIZATION: send less data over the network?
    const date = webapp_client.server_time().toISOString();

    const d = toISOString(dateValue(message));
    if (!d) {
      return;
    }
    this.setSyncdb({
      event: "chat",
      sender_id: senderId(message),
      message_id: field<string>(message, "message_id"),
      history: addToHistory(historyArray(message) as MessageHistory[], {
        author_id,
        content,
        date,
      }),
      editing: [],
      date: d,
    });
    const draftKey = dateValue(message)?.valueOf();
    if (draftKey != null) {
      this.deleteDraft(draftKey);
    }
  };

  saveHistory = (
    message: {
      date: string | Date;
      history?: MessageHistory[];
      sender_id?: string;
      message_id?: string;
      thread_id?: string;
      parent_message_id?: string;
    },
    content: string,
    author_id: string,
    generating: boolean = false,
  ): {
    date: string;
    prevHistory: MessageHistory[];
  } => {
    const date = toISOString(message.date);
    if (!date) {
      throw Error("invalid date");
    }
    if (this.syncdb == null) {
      return { date, prevHistory: [] };
    }
    const prevHistory: MessageHistory[] = message.history ?? [];
    this.setSyncdb({
      event: "chat",
      sender_id: message.sender_id ?? author_id,
      message_id: message.message_id,
      thread_id: message.thread_id,
      parent_message_id: message.parent_message_id,
      history: addToHistory(prevHistory, {
        author_id,
        content,
      }),
      date,
      generating,
    });
    return { date, prevHistory };
  };

  saveAcpPrompt = (
    message: {
      date: string | Date;
      history?: MessageHistory[];
      sender_id?: string;
      message_id?: string;
      thread_id?: string;
      parent_message_id?: string;
    },
    acp_prompt: string,
  ): boolean => {
    const date = toISOString(message.date);
    if (!date || this.syncdb == null) {
      return false;
    }
    this.setSyncdb({
      event: "chat",
      sender_id: message.sender_id,
      message_id: message.message_id,
      thread_id: message.thread_id,
      parent_message_id: message.parent_message_id,
      history: message.history ?? [],
      acp_prompt: `${acp_prompt ?? ""}`.trim() || undefined,
      date,
    });
    this.syncdb.commit();
    return true;
  };

  sendReply = ({
    message,
    reply,
    from,
    noNotification,
    submitMentionsRef,
  }: {
    message: {
      date: string | Date;
      thread_id?: string;
      message_id?: string;
    };
    reply?: string;
    from?: string;
    noNotification?: boolean;
    submitMentionsRef?;
  }): string => {
    const store = this.store;
    if (store == null) {
      return "";
    }
    const reply_thread_id = `${message.thread_id ?? ""}`.trim();
    if (!reply_thread_id) {
      console.warn("sendReply skipped: missing thread_id");
      return "";
    }
    const time_stamp_str = this.sendChat({
      input: reply,
      submitMentionsRef,
      sender_id: from ?? this.redux.getStore("account").get_account_id(),
      reply_thread_id,
      parent_message_id: `${message.message_id ?? ""}`.trim() || undefined,
      noNotification,
    });
    if (time_stamp_str) {
      this.deleteDraft(stableDraftKeyFromThreadKey(reply_thread_id));
    }
    return time_stamp_str;
  };

  deleteDraft = (
    date: number,
    commit: boolean = true,
    sender_id: string | undefined = undefined,
  ) => {
    if (!this.syncdb) return;
    if (this.syncdb.get_state?.() !== "ready") {
      return;
    }
    sender_id = sender_id ?? this.redux.getStore("account").get_account_id();
    this.syncdb.delete({
      event: "draft",
      sender_id,
      date,
    });
    if (commit) {
      this.syncdb.commit();
    }
  };

  // Make sure everything saved to DISK periodically.
  // This is not necessary, especially for side chat, but is good
  // for clear visibility of state to users and for revision control.
  save_to_disk = async (): Promise<void> => {
    if (this.syncdb?.isClosed() || this.syncdb == null) return;
    await this.syncdb.save_to_disk();
  };

  private autosaveToDisk = async (): Promise<void> => {
    try {
      await this.save_to_disk();
    } catch (err) {
      if (this.syncdb == null || this.syncdb.isClosed?.()) return;
      // The SyncDoc keeps its unsaved state, so a later autosave can retry.
      // This promise is fire-and-forget and must not become a page-level crash.
      logger.warn("chat autosave to disk failed; will retry after changes", {
        err: `${err}`,
        project_id: this.store?.get?.("project_id"),
        path: this.store?.get?.("path"),
      });
    }
  };

  private autosave = debounce(
    (changes?: unknown): void => {
      // SyncDoc emits an initial empty change event after the ready replay.
      // Saving on that no-op creates a fresh timetravel revision on every reload.
      if (getChangeCount(changes) === 0) {
        return;
      }
      void this.autosaveToDisk();
    },
    AUTOSAVE_INTERVAL,
    {
      leading: true,
      trailing: true,
    },
  );

  // returns number of deleted messages
  // threadKey = thread_id (UUID or migrated legacy-thread-*)
  deleteThread = (threadKey: string): number => {
    if (this.syncdb == null) {
      return 0;
    }
    const messages = this.getAllMessages();
    const threadIdTarget = this.normalizeThreadId(threadKey);
    if (!threadIdTarget) {
      return 0;
    }
    let deleted = 0;
    for (const [_, message] of messages) {
      if (message == null) continue;
      const d = dateValue(message);
      const dateValueMs = d?.valueOf();
      const dateIso = toISOString(d);
      if (dateValueMs == null || dateIso == null) {
        continue;
      }
      const messageThreadId = field<string>(message, "thread_id");
      if (messageThreadId !== threadIdTarget) {
        continue;
      }
      const where = chatRowWhere({
        date: dateIso,
        sender_id: senderId(message),
        message_id: field<string>(message, "message_id"),
        thread_id: messageThreadId,
      });
      if (where) {
        this.syncdb.delete(where);
      }
      deleted++;
    }
    const hasConfig =
      this.getSyncdbOne({
        event: THREAD_CONFIG_EVENT,
        thread_id: threadIdTarget,
      }) != null;
    const hasState =
      this.getSyncdbOne({
        event: "chat-thread-state",
        thread_id: threadIdTarget,
      }) != null;
    if (hasConfig || hasState || deleted > 0) {
      this.syncdb.delete({
        event: THREAD_CONFIG_EVENT,
        thread_id: threadIdTarget,
      });
      this.syncdb.delete({
        event: "chat-thread-state",
        thread_id: threadIdTarget,
      });
      if (deleted === 0 && (hasConfig || hasState)) {
        // allow deleting archived/config-only threads from the UI
        deleted = 1;
      }
    }
    if (deleted > 0) {
      this.syncdb.commit();
    }
    return deleted;
  };

  deleteMessage = (message: ChatMessageTyped): boolean => {
    if (this.syncdb == null) {
      return false;
    }
    const targetDate = dateValue(message);
    const targetDateIso = toISOString(targetDate);
    const targetSenderId = senderId(message);
    if (!targetDateIso || !targetSenderId) {
      return false;
    }

    const targetThreadId =
      `${field<string>(message, "thread_id") ?? ""}`.trim();
    const targetMessageId =
      `${field<string>(message, "message_id") ?? ""}`.trim() || undefined;
    const targetParentId = parentMessageId(message);
    const targetParent = this.getMessageById(targetParentId);
    const targetParentDateIso = toISOString(dateValue(targetParent));
    const messages = this.getAllMessages();

    let remainingInThread = 0;
    for (const candidate of messages.values()) {
      if (candidate == null || candidate === message) continue;
      if (
        `${field<string>(candidate, "thread_id") ?? ""}`.trim() !==
        targetThreadId
      )
        continue;
      const candidateDateIso = toISOString(dateValue(candidate));
      const candidateSenderId = senderId(candidate);
      if (
        candidateDateIso === targetDateIso &&
        candidateSenderId === targetSenderId
      ) {
        continue;
      }
      remainingInThread += 1;
    }

    for (const child of messages.values()) {
      if (child == null || child === message) continue;
      const childDateIso = toISOString(dateValue(child));
      const childSenderId = senderId(child);
      if (!childDateIso || !childSenderId) {
        continue;
      }
      const childParentId = parentMessageId(child);
      const childThreadId = `${field<string>(child, "thread_id") ?? ""}`.trim();
      const childReplyTo = `${field<string>(child, "reply_to") ?? ""}`.trim();
      const sameThreadOrLegacy =
        !targetThreadId || !childThreadId || childThreadId === targetThreadId;
      const matchesParentId =
        targetMessageId != null && childParentId === targetMessageId;
      const matchesLegacyReplyTo =
        !childParentId &&
        sameThreadOrLegacy &&
        !!targetDateIso &&
        childReplyTo === targetDateIso;
      if (!matchesParentId && !matchesLegacyReplyTo) {
        continue;
      }
      const childRecord =
        typeof (child as any)?.toJS === "function"
          ? (child as any).toJS()
          : { ...(child as any) };
      this.setSyncdb({
        ...childRecord,
        event: "chat",
        date: childDateIso,
        sender_id: childSenderId,
        parent_message_id: targetParentId ?? null,
        reply_to_message_id: targetParentId ?? null,
        reply_to: targetParentDateIso ?? null,
      });
    }

    const targetWhere = chatRowWhere({
      date: targetDateIso,
      sender_id: targetSenderId,
      message_id: targetMessageId,
      thread_id: targetThreadId,
    });
    if (targetWhere) {
      this.syncdb.delete(targetWhere);
    }

    if (targetThreadId && remainingInThread === 0) {
      this.syncdb.delete({
        event: THREAD_CONFIG_EVENT,
        thread_id: targetThreadId,
      });
      this.syncdb.delete({
        event: "chat-thread-state",
        thread_id: targetThreadId,
      });
    }

    this.syncdb.commit();
    return true;
  };

  renameThread = (threadKey: string, name: string): boolean => {
    return this.setThreadAppearance(threadKey, { name });
  };

  setThreadAppearance = (
    threadKey: string,
    opts: {
      name?: string;
      color?: string;
      accentColor?: string;
      icon?: string;
      image?: string;
    },
  ): boolean => {
    if (this.syncdb == null) {
      return false;
    }
    const configPatch: Record<string, unknown> = {};
    if ("name" in opts) {
      const trimmed = (opts.name ?? "").trim();
      configPatch.name = trimmed || null;
    }
    if ("color" in opts) {
      const trimmed = (opts.color ?? "").trim();
      configPatch.thread_color = trimmed || null;
    }
    if ("accentColor" in opts) {
      const trimmed = (opts.accentColor ?? "").trim();
      configPatch.thread_accent_color = trimmed || null;
    }
    if ("icon" in opts) {
      const trimmed = (opts.icon ?? "").trim();
      configPatch.thread_icon = trimmed || null;
    }
    if ("image" in opts) {
      const trimmed = (opts.image ?? "").trim();
      configPatch.thread_image = trimmed || null;
    }
    if (!this.setThreadConfigRecord(threadKey, configPatch)) {
      return false;
    }
    this.syncdb.commit();
    return true;
  };

  setThreadPin = (threadKey: string, pinned: boolean): boolean => {
    if (this.syncdb == null) {
      return false;
    }
    if (
      !this.setThreadConfigRecord(threadKey, {
        pin: pinned,
      })
    ) {
      return false;
    }
    this.syncdb.commit();
    return true;
  };

  setThreadArchived = (threadKey: string, archived: boolean): boolean => {
    if (this.syncdb == null) {
      return false;
    }
    if (
      !this.setThreadConfigRecord(threadKey, {
        archived,
      })
    ) {
      return false;
    }
    this.syncdb.commit();
    return true;
  };

  setThreadAnchor = (
    threadKey: string,
    anchor: ChatThreadAnchor | null,
  ): boolean => {
    if (this.syncdb == null) {
      return false;
    }
    if (
      !this.setThreadConfigRecord(threadKey, {
        anchor: anchor ?? null,
      })
    ) {
      return false;
    }
    this.syncdb.commit();
    return true;
  };

  // List every thread whose live anchor id equals anchorId (there can be
  // more than one thread per anchor).  Resolved threads never match.
  listAnchoredThreadKeys = (anchorId: string): string[] => {
    const id = `${anchorId ?? ""}`.trim();
    if (!id) return [];
    const keys: string[] = [];
    for (const row of this.listThreadConfigRows()) {
      const threadId = `${(row as any)?.thread_id ?? ""}`.trim();
      if (!threadId) continue;
      if (parseThreadResolved((row as any)?.resolved) != null) continue;
      const anchor = parseThreadAnchor((row as any)?.anchor);
      if (anchor?.id === id) {
        keys.push(threadId);
      }
    }
    return keys;
  };

  // Sort key for a thread: newest message time, falling back to the
  // config row's updated_at (config-only threads have no messages yet).
  private threadRecencyTime = (threadId: string, row?: any): number => {
    const fromIndex =
      this.messageCache?.getThreadIndex?.()?.get(threadId)?.newestTime ?? 0;
    const updatedAt = Date.parse(`${row?.updated_at ?? ""}`);
    return Math.max(fromIndex, Number.isFinite(updatedAt) ? updatedAt : 0);
  };

  // Select the newest existing thread anchored to anchorId, or create a
  // new empty anchored thread.  Returns the selected/created thread key.
  // The selection policy (archived / resolved / hydration-race
  // semantics) lives in chooseAnchorThread -- see anchors.ts.
  findOrCreateAnchorThread = ({
    anchorId,
    label,
    path,
  }: {
    anchorId: string;
    label?: string;
    path?: string;
  }): string => {
    const id = `${anchorId ?? ""}`.trim();
    if (!id) return "";
    const choice = chooseAnchorThread({
      rows: this.listThreadConfigRows(),
      anchorId: id,
      recencyTime: this.threadRecencyTime,
    });
    if (choice.action === "select") {
      this.clearAllFilters();
      this.setSelectedThread(choice.key);
      return choice.key;
    }
    return this.createAnchorThread({ anchorId: id, label, path });
  };

  // Always create a fresh empty thread anchored to anchorId.
  createAnchorThread = ({
    anchorId,
    label,
    path,
  }: {
    anchorId: string;
    label?: string;
    path?: string;
  }): string => {
    const id = `${anchorId ?? ""}`.trim();
    if (!id) return "";
    const anchor: ChatThreadAnchor = { id };
    if (path) {
      anchor.path = path;
    }
    return this.createEmptyThread({
      name: label?.trim() || undefined,
      anchor,
    });
  };

  // Resolve an anchored thread: move the live anchor into resolved
  // metadata so it no longer matches its source location.  Idempotent.
  resolveAnchoredThread = (
    threadKey: string,
    opts: { label?: string } = {},
  ): boolean => {
    if (this.syncdb == null) {
      return false;
    }
    const metadata = this.getThreadMetadata(threadKey, { threadId: threadKey });
    if (metadata.resolved != null) {
      return true;
    }
    const anchor = metadata.anchor;
    if (anchor == null) {
      return false;
    }
    const account_id = this.redux.getStore("account").get_account_id() ?? "";
    const resolved: ChatThreadResolvedMeta = {
      account_id,
      at: new Date().toISOString(),
      anchorId: anchor.id,
    };
    if (anchor.path) {
      resolved.path = anchor.path;
    }
    const label = opts.label?.trim();
    if (label) {
      resolved.label = label;
    }
    if (
      !this.setThreadConfigRecord(threadKey, {
        anchor: null,
        resolved,
        // Resolved threads are archival: hide them from the normal
        // thread sections and unread rollups (reuses the existing
        // archive semantics); the composer is disabled separately.
        archived: true,
      })
    ) {
      return false;
    }
    this.syncdb.commit();
    return true;
  };

  markThreadRead = (
    threadKey: string,
    count: number,
    _commit = true,
  ): boolean => {
    if (!Number.isFinite(count)) {
      return false;
    }
    const path = this.store?.get("path");
    if (!path) {
      return false;
    }
    const watermark = this.resolveReadWatermark(threadKey, count);
    if (!watermark) {
      return false;
    }
    this.pendingThreadReads.set(watermark.threadId, {
      count: watermark.count,
      messageId: watermark.messageId,
      at: watermark.at,
    });
    const store = this.ensureProjectReadState();
    if (store != null) {
      store.markChatThreadRead(path, watermark.threadId, {
        message_id: watermark.messageId,
        at: watermark.at,
      });
    }
    this.touchReadStateVersion();
    return true;
  };

  private normalizeThreadId = (
    threadKey?: string,
    optsThreadId?: string,
  ): string | undefined => {
    const isThreadId = (value: string): boolean =>
      value.length > 0 && value !== "__COMBINED_FEED__";
    const explicit = `${optsThreadId ?? ""}`.trim();
    if (explicit) {
      return isThreadId(explicit) ? explicit : undefined;
    }
    const key = `${threadKey ?? ""}`.trim();
    if (!key) return undefined;
    return isThreadId(key) ? key : undefined;
  };

  private getThreadConfigRecord = (threadKey: string): any | null => {
    if (this.syncdb == null) return null;
    const threadId = this.normalizeThreadId(threadKey);
    return this.getThreadConfigRecordById(threadId);
  };

  private pickPreferredThreadConfigRecord = (
    rows: any[],
    threadId: string,
  ): Record<string, unknown> | undefined => {
    if (!Array.isArray(rows) || rows.length === 0) return undefined;
    const canonical = threadConfigRecordKey(threadId);
    const rank = (row: Record<string, unknown>): number => {
      const isCanonical =
        field<string>(row as any, "sender_id") === canonical.sender_id &&
        field<string>(row as any, "date") === canonical.date;
      const updatedAt = Date.parse(
        `${field<string>(row as any, "updated_at") ?? ""}`,
      );
      const rowDate = Date.parse(`${field<string>(row as any, "date") ?? ""}`);
      return (
        (isCanonical ? 1_000_000_000_000_000 : 0) +
        (Number.isFinite(updatedAt) ? updatedAt : 0) +
        (Number.isFinite(rowDate) ? rowDate : 0)
      );
    };
    let best: Record<string, unknown> | undefined;
    let bestRank = Number.NEGATIVE_INFINITY;
    for (const row0 of rows) {
      if ((row0 as any)?.event !== THREAD_CONFIG_EVENT) continue;
      const row = row0 as Record<string, unknown>;
      const currentRank = rank(row);
      if (best == null || currentRank > bestRank) {
        best = row;
        bestRank = currentRank;
      }
    }
    return best;
  };

  private getThreadRootDateIso = (threadId?: string): string | undefined => {
    const normalized = this.normalizeThreadId(threadId);
    if (!normalized) return undefined;
    const rootKey = this.messageCache?.getThreadKeyByThreadId?.(normalized);
    const rootMs = Number(rootKey);
    if (Number.isFinite(rootMs)) {
      return new Date(rootMs).toISOString();
    }
    const current = this.getThreadConfigRecordById(normalized);
    const currentObj =
      current && typeof current.toJS === "function" ? current.toJS() : current;
    const fallback = asIsoDateString(field<string>(currentObj, "date"));
    if (fallback && fallback !== CHAT_THREAD_META_ROW_DATE) {
      return fallback;
    }
    return undefined;
  };

  private getThreadConfigRecordById = (threadId?: string): any | null => {
    if (!threadId) return null;
    const syncState = this.syncdb?.get_state?.();
    if (this.syncdb != null && (syncState == null || syncState === "ready")) {
      const rows = this.getSyncdbMany({
        event: THREAD_CONFIG_EVENT,
        thread_id: threadId,
      });
      const preferred = this.pickPreferredThreadConfigRecord(rows, threadId);
      if (preferred != null) {
        // ImmerDB and chat accessors use plain objects, including nested
        // acp_config. Converting here hides the saved model from recovery.
        return preferred;
      }
      return (
        this.getSyncdbOne({
          event: THREAD_CONFIG_EVENT,
          thread_id: threadId,
        }) ?? null
      );
    }
    return this.messageCache?.getThreadConfigPreviewById?.(threadId) ?? null;
  };

  private setThreadConfigRecord = (
    threadKey: string,
    patch: Record<string, unknown>,
    opts?: { threadId?: string; date?: Date | string | number },
  ): boolean => {
    if (this.syncdb == null) return false;
    const state = this.syncdb.get_state?.();
    if (state != null && state !== "ready") {
      return false;
    }
    const thread_id = this.normalizeThreadId(threadKey, opts?.threadId);
    if (!thread_id) {
      if (!warnedMissingThreadIds.has(threadKey)) {
        warnedMissingThreadIds.add(threadKey);
        console.warn(
          "chat thread-config write skipped: missing or invalid thread_id",
          { threadKey },
        );
      }
      return false;
    }
    const current = this.getThreadConfigRecordById(thread_id);
    const currentObj =
      current && typeof current.toJS === "function" ? current.toJS() : current;
    const updated_by =
      this.redux.getStore("account").get_account_id() || "__thread_config__";
    this.syncdb.delete({
      event: THREAD_CONFIG_EVENT,
      thread_id,
    });
    this.setSyncdb({
      ...(currentObj ?? {}),
      ...threadConfigRecordKey(thread_id),
      updated_at: new Date().toISOString(),
      updated_by,
      schema_version: CHAT_SCHEMA_V2,
      ...patch,
    });
    return true;
  };

  setCodexGoal = async (
    threadKey: string,
    change: Omit<CodexGoalCommand, "id" | "sessionId">,
  ): Promise<void> => {
    const metadata = this.getThreadMetadata(threadKey);
    const command: CodexGoalCommand = {
      ...change,
      id: uuid(),
      sessionId: metadata.acp_config?.sessionId || metadata.acp_goal?.sessionId,
    };
    validateCodexGoalCommand(command);
    if (!this.setThreadConfigRecord(threadKey, { acp_goal_request: command }))
      throw Error("Chat is not ready to save a goal change");
    await this.syncdb!.save();
  };

  getThreadMetadata = (
    threadKey: string,
    opts?: { threadId?: string },
  ): ThreadMetadataSnapshot => {
    const cfgRow =
      this.getThreadConfigRecordById(opts?.threadId) ??
      this.getThreadConfigRecord(threadKey);
    const cfg =
      cfgRow && typeof cfgRow.toJS === "function" ? cfgRow.toJS() : cfgRow;
    const parsePin = (value: any): boolean | undefined =>
      value === true || value === "true" || value === 1 || value === "1"
        ? true
        : value === false || value === "false" || value === 0 || value === "0"
          ? false
          : undefined;
    const parseCount = (value: any): number | undefined => {
      if (typeof value === "number" && Number.isFinite(value)) {
        return Math.max(0, Math.floor(value));
      }
      if (typeof value === "string") {
        const parsed = parseInt(value, 10);
        if (Number.isFinite(parsed)) {
          return Math.max(0, parsed);
        }
      }
      return undefined;
    };
    const parseEpochMs = (value: any): number | undefined => {
      if (typeof value === "number" && Number.isFinite(value)) {
        return Math.floor(value);
      }
      if (typeof value === "string") {
        const asNum = Number(value);
        if (Number.isFinite(asNum)) return Math.floor(asNum);
        const d = new Date(value).valueOf();
        if (Number.isFinite(d)) return Math.floor(d);
      }
      return undefined;
    };
    const parseAccountIdList = (value: any): string[] | undefined => {
      if (!Array.isArray(value)) return undefined;
      const accountIds = Array.from(
        new Set(
          value.map((x) => `${x ?? ""}`.trim()).filter((x) => isValidUUID(x)),
        ),
      );
      return accountIds.length > 0 ? accountIds : undefined;
    };
    const readString = (
      key:
        | "name"
        | "agent_session_id"
        | "thread_color"
        | "thread_accent_color"
        | "thread_icon"
        | "thread_image",
    ): string | undefined => {
      const fromCfg = field<string>(cfg, key);
      if (typeof fromCfg === "string" && fromCfg.trim()) {
        return fromCfg.trim();
      }
      return undefined;
    };
    const pin = parsePin(field<any>(cfg, "pin"));
    const archived = parsePin(field<any>(cfg, "archived"));
    let agent_kind = normalizeAgentKind(field<string>(cfg, "agent_kind"));
    let agent_mode = normalizeAgentMode(field<string>(cfg, "agent_mode"));
    const acp_config = field<CodexThreadConfig | null>(cfg, "acp_config");
    const agent_model_raw =
      field<string>(cfg, "agent_model") ??
      (typeof acp_config?.model === "string" ? acp_config.model : undefined);
    const agent_model =
      typeof agent_model_raw === "string" && agent_model_raw.trim().length > 0
        ? (agent_model_raw as LanguageModel)
        : undefined;
    if (agent_kind == null && acp_config) {
      agent_kind = "acp";
    }
    if (agent_mode == null && acp_config) {
      agent_mode = "interactive";
    }
    const normalizedThreadId = this.normalizeThreadId(
      threadKey,
      opts?.threadId,
    );
    return {
      thread_date: this.getThreadRootDateIso(normalizedThreadId),
      acp_goal: normalizeCodexGoalSnapshot(field<any>(cfg, "acp_goal")),
      acp_goal_request: field<CodexGoalCommand>(cfg, "acp_goal_request"),
      acp_goal_ack: field<CodexGoalAck>(cfg, "acp_goal_ack"),
      name: readString("name"),
      anchor: parseThreadAnchor(field<any>(cfg, "anchor")),
      resolved: parseThreadResolved(field<any>(cfg, "resolved")),
      thread_color: readString("thread_color"),
      thread_accent_color: readString("thread_accent_color"),
      thread_icon: readString("thread_icon"),
      thread_image: readString("thread_image"),
      archived_chat_rows: parseCount(field<any>(cfg, "archived_chat_rows")),
      latest_chat_date_ms: parseEpochMs(field<any>(cfg, "latest_chat_date_ms")),
      pin,
      archived,
      agent_kind,
      agent_model,
      agent_mode,
      agent_runtime: field<AcpHarnessRuntime>(cfg, "agent_runtime"),
      agent_runtime_controls: field(cfg, "agent_runtime_controls"),
      // Preserve the explicit reset marker instead of treating it as missing.
      agent_session_id:
        field(cfg, "agent_session_id") === ""
          ? ""
          : readString("agent_session_id"),
      // Exact, including "": they identify context generations.
      ...Object.fromEntries(
        (
          [
            "agent_session_generation",
            "context_generation",
            "context_cleared_at",
          ] as const
        )
          .map((key) => [key, field<unknown>(cfg, key)])
          .filter(([, value]) => typeof value === "string"),
      ),
      acp_config,
      codex_completion_notification:
        normalizeCodexCompletionNotificationOverride(
          field<any>(cfg, "codex_completion_notification"),
          acp_config,
        ),
      notification_followers: parseAccountIdList(
        field<any>(cfg, "notification_followers"),
      ),
      notification_muted: parseAccountIdList(
        field<any>(cfg, "notification_muted"),
      ),
    };
  };

  setThreadNotificationMuted = (
    threadKey: string,
    muted: boolean,
    accountId?: string,
  ): boolean => {
    if (this.syncdb == null) return false;
    const account_id =
      `${accountId ?? this.redux.getStore("account").get_account_id() ?? ""}`.trim();
    if (!isValidUUID(account_id)) return false;
    const metadata = this.getThreadMetadata(threadKey, { threadId: threadKey });
    const followers = new Set(metadata.notification_followers ?? []);
    const mutedAccounts = new Set(metadata.notification_muted ?? []);
    if (muted) {
      followers.delete(account_id);
      mutedAccounts.add(account_id);
    } else {
      mutedAccounts.delete(account_id);
      followers.add(account_id);
    }
    if (
      !this.setThreadConfigRecord(threadKey, {
        notification_followers: Array.from(followers).sort(),
        notification_muted: Array.from(mutedAccounts).sort(),
      })
    ) {
      return false;
    }
    this.syncdb.commit();
    return true;
  };

  getThreadReadCount = (threadKey: string, accountId?: string): number => {
    const account_id = `${accountId ?? ""}`.trim();
    if (!account_id) return 0;
    const threadId = this.normalizeThreadId(threadKey);
    if (!threadId) return 0;
    const path = this.store?.get("path");
    const store = this.ensureProjectReadState();
    const messageId = path
      ? store?.getChatThread(path, threadId)?.m
      : undefined;
    let storeCount = 0;
    if (messageId) {
      const threadMessages = this.getMessagesInThread(threadId) ?? [];
      const index = threadMessages.findIndex(
        (message) =>
          `${(message as any)?.message_id ?? ""}`.trim() === messageId,
      );
      if (index >= 0) {
        storeCount = index + 1;
      }
    }
    const pending = this.pendingThreadReads.get(threadId);
    if (pending != null) {
      if (storeCount >= pending.count) {
        this.pendingThreadReads.delete(threadId);
      } else {
        return pending.count;
      }
    }
    if (storeCount > 0) {
      return storeCount;
    }
    const readKey = `read-${account_id}`;
    const cfgRow = this.getThreadConfigRecordById(threadId);
    const cfg =
      cfgRow && typeof cfgRow.toJS === "function" ? cfgRow.toJS() : cfgRow;
    const fromCfg = (cfg as any)?.[readKey];
    const parsedCfg =
      typeof fromCfg === "number"
        ? fromCfg
        : typeof fromCfg === "string"
          ? parseInt(fromCfg, 10)
          : NaN;
    if (Number.isFinite(parsedCfg) && parsedCfg > 0) {
      return parsedCfg;
    }
    return 0;
  };

  /**
   * Reader items marked unread again at or before the watermark: messages
   * minus the watermark does not count them, so unread totals add them.
   */
  getReaderUnreadBeforeWatermark = (
    threadKey: string,
    accountId: string,
  ): number => {
    const threadId = this.normalizeThreadId(threadKey);
    if (!threadId) return 0;
    const unread = this.getReaderState(threadId).u;
    if (!unread?.length) return 0;
    const watermark = this.getThreadReadCount(threadId, accountId) - 1;
    const ids = new Set(unread);
    // The same items the reader shows: a running turn (known from the live
    // state) takes the messages that arrive while it runs.
    return readerItems(this.getMessagesInThread(threadId) ?? [], {
      acpState: this.store?.get?.("acpState"),
    }).filter((item) => ids.has(item.id) && item.lastIndex <= watermark).length;
  };

  /**
   * The whole thread was read (in the log): the reader's read and unread
   * exceptions say nothing more; archives stay.
   */
  clearReaderReadExceptions = (threadKey: string): void => {
    // Before the read state opens the saved exceptions are not known yet:
    // queue the clear anyway (it applies to what the store holds).
    const state = this.getReaderState(threadKey);
    if (
      this.isProjectReadStateReady() &&
      !state.u?.length &&
      !Object.keys(state.r ?? {}).length
    )
      return;
    // Only the read and unread exceptions go: archives (one by one, or all
    // at once) stay.
    this.updateReaderState(threadKey, (current) => {
      const { r: _read, u: _unread, ...kept } = current;
      return { state: kept };
    });
  };

  /** The reader view's state for a thread: {} until there is any. */
  getReaderState = (threadKey: string): ReaderState => {
    const threadId = this.normalizeThreadId(threadKey);
    const path = this.store?.get("path");
    if (!threadId || !path) return {};
    const store = this.ensureProjectReadState();
    // Not open yet: what the queued changes make of nothing, meanwhile.
    const pending = this.pendingReaderUpdates.get(threadId) ?? [];
    const watermark = this.readerWatermark(threadId);
    return pending.reduce(
      (current, change) => change(current, watermark).state,
      store ? readerStateFrom(store, path, threadId) : {},
    );
  };

  // The index of the last message read in order (-1 for none).
  private readerWatermark = (threadId: string): number => {
    const accountStore =
      this.redux?.getStore?.("account") ?? redux.getStore("account");
    const account_id = accountStore?.get_account_id?.();
    return (account_id ? this.getThreadReadCount(threadId, account_id) : 0) - 1;
  };

  // Both the reader state and the watermark come from this one transition,
  // on the stored state and the watermark as they are now.
  private applyReaderChange = (
    store: ProjectReadStateStore,
    path: string,
    threadId: string,
    change: ReaderChange,
  ): void => {
    const watermark = this.readerWatermark(threadId);
    const next = change(readerStateFrom(store, path, threadId), watermark);
    // The watermark first: if it cannot move (e.g. a message without an
    // id), the reader keeps its own record of what was read.
    const moved =
      next.watermarkCount == null ||
      next.watermarkCount <= watermark + 1 ||
      this.markThreadRead(threadId, next.watermarkCount) !== false;
    store.set(chatReaderStateKey(path, threadId), {
      kind: "chat-reader",
      t: new Date(),
      ...(moved ? next.state : (next.unmoved ?? next.state)),
    });
  };

  /**
   * Change a thread's reader state. Before the read state opens, the change
   * waits and is applied to what it holds then, not to a guess.
   */
  updateReaderState = (threadKey: string, change: ReaderChange): boolean => {
    const threadId = this.normalizeThreadId(threadKey);
    const path = this.store?.get("path");
    if (!threadId || !path) return false;
    // Opening it first: a new store starts with no pending changes.
    const store = this.ensureProjectReadState();
    if (store == null) {
      this.pendingReaderUpdates.set(threadId, [
        ...(this.pendingReaderUpdates.get(threadId) ?? []),
        change,
      ]);
      this.touchReadStateVersion();
      return true;
    }
    this.applyReaderChange(store, path, threadId, change);
    this.touchReadStateVersion();
    return true;
  };

  /** A thread's starred reader items (their ids), oldest first. */
  getReaderStars = (threadKey: string): string[] => {
    const threadId = this.normalizeThreadId(threadKey);
    const path = this.store?.get("path");
    if (!threadId || !path) return [];
    const store = this.ensureProjectReadState();
    const pending = this.pendingReaderStars.get(threadId) ?? [];
    return pending.reduce(
      (current, change) => change(current),
      store ? readerStarsFrom(store, path, threadId) : [],
    );
  };

  private applyReaderStars = (
    store: ProjectReadStateStore,
    path: string,
    threadId: string,
    change: (starred: string[]) => string[],
  ): void => {
    store.set(chatReaderStarsKey(path, threadId), {
      kind: "chat-reader-stars",
      t: new Date(),
      s: change(readerStarsFrom(store, path, threadId)),
    });
  };

  /**
   * Star or unstar a thread's reader item. Before the read state opens, the
   * change waits and is applied to what it holds then.
   */
  updateReaderStars = (
    threadKey: string,
    change: (starred: string[]) => string[],
  ): boolean => {
    const threadId = this.normalizeThreadId(threadKey);
    const path = this.store?.get("path");
    if (!threadId || !path) return false;
    const store = this.ensureProjectReadState();
    if (store == null) {
      this.pendingReaderStars.set(threadId, [
        ...(this.pendingReaderStars.get(threadId) ?? []),
        change,
      ]);
    } else {
      this.applyReaderStars(store, path, threadId, change);
    }
    this.touchReadStateVersion();
    return true;
  };

  isProjectReadStateReady = (): boolean => {
    return this.ensureProjectReadState() != null;
  };

  listThreadConfigRows = (): any[] => {
    const syncState = this.syncdb?.get_state?.();
    if (this.syncdb != null && (syncState == null || syncState === "ready")) {
      const rows = this.getSyncdbMany({
        event: THREAD_CONFIG_EVENT,
      });
      const byThreadId = new Map<string, Record<string, unknown>>();
      for (const row0 of rows) {
        const threadId = `${(row0 as any)?.thread_id ?? ""}`.trim();
        if (!threadId) continue;
        const current = byThreadId.get(threadId);
        byThreadId.set(
          threadId,
          this.pickPreferredThreadConfigRecord(
            current ? [current, row0] : [row0],
            threadId,
          ) ?? (row0 as Record<string, unknown>),
        );
      }
      return Array.from(byThreadId.values());
    }
    return this.messageCache?.listThreadConfigPreviewRows?.() ?? [];
  };

  save_scroll_state = (position, height, offset): void => {
    if (height == 0) {
      // height == 0 means chat room is not rendered
      return;
    }
    this.store?.setState({ saved_position: position, height, offset });
  };

  // scroll to the bottom of the chat log
  // if date is given, scrolls to the bottom of the chat *thread*
  // that starts with that date.
  // safe to call after closing actions.
  clearScrollRequest = () => {
    this.frameTreeActions?.set_frame_data({
      id: this.frameId,
      scrollToIndex: null,
      scrollToDate: null,
    });
  };

  scrollToIndex = (index: number = -1) => {
    if (this.syncdb == null) return;
    if (isAnyChatOverlayOpen()) return;
    // we first clear, then set it, since scroll to needs to
    // work even if it is the same as last time.
    // TODO: alternatively, we could get a reference
    // to virtuoso and directly control things from here.
    this.clearScrollRequest();
    setTimeout(() => {
      if (isAnyChatOverlayOpen()) return;
      this.frameTreeActions?.set_frame_data({
        id: this.frameId,
        scrollToIndex: index,
        scrollToDate: null,
      });
    }, 1);
  };

  scrollToBottom = () => {
    this.scrollToIndex(Number.MAX_SAFE_INTEGER);
  };

  // this scrolls the message with given date into view and optionally keeps
  // the message selected via the fragment state.
  scrollToDate = (
    date,
    opts?: {
      persistFragment?: boolean;
    },
  ) => {
    if (isAnyChatOverlayOpen()) return;
    this.clearScrollRequest();
    if (opts?.persistFragment !== false) {
      this.frameTreeActions?.set_frame_data({
        id: this.frameId,
        fragmentId: toMsString(date),
      });
      this.setFragment(date);
    }
    setTimeout(() => {
      if (isAnyChatOverlayOpen()) return;
      this.frameTreeActions?.set_frame_data({
        id: this.frameId,
        // string version of ms since epoch, which is the key
        // in the messages immutable Map
        scrollToDate: toMsString(date),
        scrollToIndex: null,
      });
    }, 1);
  };

  // Exports the currently visible chats to a markdown file and opens it.
  export_to_markdown = async (): Promise<void> => {
    if (!this.syncdb || !this.store) return;
    const messages = this.getAllMessages();
    const path = this.store.get("path") + ".md";
    const project_id = this.store.get("project_id");
    if (project_id == null) return;
    const account_id = this.redux.getStore("account").get_account_id();
    const { dates } = getSortedDates(messages, account_id);
    const v: string[] = [];
    for (const date of dates) {
      const message = this.getMessageByDate(parseFloat(date));
      if (message == null) continue;
      v.push(messageToMarkdown(message));
    }
    const content = v.join("\n\n---\n\n");
    await webapp_client.project_client.write_text_file({
      project_id,
      path,
      content,
    });
    this.redux
      .getProjectActions(project_id)
      .open_file({ path, foreground: true });
  };

  exportThreadToMarkdown = async ({
    threadKey,
    path,
    includeLogs = false,
  }: {
    threadKey: string;
    path: string;
    includeLogs?: boolean;
  }): Promise<void> => {
    if (!this.store) return;
    const messages = this.getAllMessages();
    if (messages == null || messages.size === 0) return;
    const project_id = this.store.get("project_id");
    if (project_id == null) return;
    const outputPath = path?.trim();
    if (!outputPath) return;

    const list = this.getMessagesInThread(threadKey);
    if (!list?.length) return;

    const logRenderer = includeLogs
      ? (
          await loadWithRetry(() => import("./message"), {
            name: "chat log export renderer",
          })
        ).message_to_markdown
      : undefined;
    const content = list
      .map((msg) =>
        logRenderer != null
          ? logRenderer(msg, { includeLog: true })
          : messageToMarkdown(msg),
      )
      .join("\n\n---\n\n");

    await webapp_client.project_client.write_text_file({
      project_id,
      path: outputPath,
      content,
    });
    this.redux
      .getProjectActions(project_id)
      .open_file({ path: outputPath, foreground: true });
  };

  exportChatArchive = async ({
    scope,
    threadId,
    outputPath,
    includeBlobs = false,
    includeCodexContext = false,
  }: ChatArchiveExportOptions): Promise<void> => {
    if (!this.store) return;
    const project_id = this.store.get("project_id");
    const chatPath = this.store.get("path");
    if (project_id == null || !chatPath) return;

    const args = [
      "export",
      "chat",
      chatPath,
      "--scope",
      scope,
      "--project-id",
      project_id,
      "--out",
      outputPath,
      "--json",
    ];
    if (scope === "current-thread" && threadId?.trim()) {
      args.push("--thread-id", threadId.trim());
    }
    if (includeBlobs) {
      args.push("--include-blobs");
      if (typeof window !== "undefined" && window.location?.origin) {
        args.push("--blob-base-url", window.location.origin);
      }
    }
    if (includeCodexContext) {
      args.push("--include-codex-context");
    }

    await webapp_client.project_client.exec({
      project_id,
      command: "cocalc",
      args,
      filesystem: true,
      timeout: includeBlobs ? 180 : 120,
    });
    this.redux
      .getProjectActions(project_id)
      .open_file({ path: outputPath, foreground: true });
  };

  importChatArchive = async ({
    file,
  }: ChatArchiveImportOptions): Promise<
    ChatArchiveImportResult | undefined
  > => {
    if (!this.store) return;
    const project_id = this.store.get("project_id");
    const chatPath = this.store.get("path");
    if (project_id == null || !chatPath || !file) return;

    const safeFilename = sanitizeImportFilename(file.name);
    const parentDir = parentDirectoryOfChatPath(chatPath);
    const stagingPath = `${parentDir}/.${Date.now()}-${safeFilename}`;
    const importStream = file.stream();

    await webapp_client.project_client.writeFile({
      project_id,
      path: stagingPath,
      // ProjectClient.writeFile already supports browser Blob streams at
      // runtime; the shared conat type is just narrower than what browsers
      // expose here.
      // @ts-expect-error browser File.stream() is a ReadableStream
      stream: importStream,
    });

    try {
      const result = await webapp_client.project_client.exec({
        project_id,
        command: "cocalc",
        args: [
          "import",
          "chat",
          stagingPath,
          "--target",
          chatPath,
          "--project-id",
          project_id,
          "--json",
        ],
        filesystem: true,
        timeout: 300,
      });
      return parseExecJsonResult(result) as ChatArchiveImportResult | undefined;
    } finally {
      try {
        await webapp_client.project_client.exec({
          project_id,
          command: "rm",
          args: ["-f", "--", stagingPath],
          filesystem: true,
          path: parentDir,
          err_on_exit: false,
          timeout: 30,
        });
      } catch {
        // ignore cleanup failures for staged imports
      }
    }
  };

  help = () => {
    const projectId = this.store?.get("project_id");
    if (projectId != null) {
      openProjectDocs({ projectId, slug: "collaboration/chat" });
    }
  };

  undo = () => {
    const syncdb = this.syncdb;
    if (syncdb == null || !canUseSyncDocHistory(syncdb)) return;
    syncdb.undo();
  };

  redo = () => {
    const syncdb = this.syncdb;
    if (syncdb == null || !canUseSyncDocHistory(syncdb)) return;
    syncdb.redo();
  };

  /**
   * Returns the configured model for a thread. Thread identity comes from
   * thread_config metadata, not root-message heuristics.
   */
  isLanguageModelThread = (
    date?: Date,
    threadId?: string,
  ): false | LanguageModel => {
    if (this.store == null) {
      return false;
    }
    const explicitThreadId =
      typeof threadId === "string" && threadId.trim().length > 0
        ? threadId.trim()
        : undefined;
    const derivedThreadId =
      explicitThreadId ??
      (() => {
        if (!date) return undefined;
        const msg = this.getMessageByDate(date);
        const id = field<string>(msg, "thread_id");
        return typeof id === "string" && id.trim().length > 0
          ? id.trim()
          : undefined;
      })();
    if (!derivedThreadId) return false;
    return resolveThreadAgentModel({
      date: date ?? new Date(0),
      messages: this.getAllMessages(),
      threadId: derivedThreadId,
      getThreadMetadata: (threadKey, opts) =>
        this.getThreadMetadata(threadKey, opts),
    });
  };

  isCodexThread = (date?: Date): boolean => {
    const model = this.isLanguageModelThread(date);
    return typeof model === "string" && model.trim().length > 0;
  };

  private processAI = async ({
    message,
    tag,
    llm,
    dateLimit,
    acpSendMode,
    acpConfigOverride,
  }: {
    message: ChatMessage;
    tag?: string;
    llm?: LanguageModel;
    dateLimit?: Date; // only for regenerate, filter history
    acpSendMode?: "immediate";
    acpConfigOverride?: Partial<CodexThreadConfig>;
  }) => {
    if (this.syncdb == null || !this.store) {
      console.warn("processAI called before chat actions initialized");
      return;
    }
    if (tag !== "regenerate" && !isValidUUID(message.history?.[0]?.author_id)) {
      return;
    }

    const threadId = field<string>(message, "thread_id") ?? undefined;
    const threadMetadata = threadId
      ? this.getThreadMetadata(threadId, { threadId })
      : undefined;
    const threadModel = threadId
      ? this.isLanguageModelThread(undefined, threadId)
      : null;

    await processAIExternal({
      actions: this,
      message,
      tag,
      llm,
      threadModel,
      isAcpThread:
        threadMetadata?.agent_kind === "acp" ||
        threadMetadata?.acp_config != null,
      dateLimit,
      acpSendMode,
      acpConfigOverride,
    });
  };

  /**
   * @param threadId - thread_id UUID
   * @returns messages in the thread, sorted by date
   */
  getMessagesInThread = (threadId: string): ChatMessageTyped[] | undefined => {
    const messages = this.getAllMessages();
    return collectThreadMessages({
      messages,
      threadId,
    });
  };

  hydrateArchivedRows = (
    rows: unknown[],
  ): { applied: number; skipped: number } => {
    if (!this.messageCache) {
      return { applied: 0, skipped: Array.isArray(rows) ? rows.length : 0 };
    }
    return this.messageCache.hydrateArchivedRows(rows);
  };

  private saveSyncdb = async (): Promise<void> => {
    if (!this.syncdb) return;
    try {
      await this.syncdb.save();
    } catch (err) {
      console.error("chat: failed to save syncdb", err);
    }
  };

  computeThreadKey = (baseDate?: number): string | undefined => {
    if (baseDate == null || Number.isNaN(baseDate)) return undefined;
    const message = this.getMessageByDate(baseDate);
    const threadId = field<string>(message, "thread_id");
    if (typeof threadId === "string" && threadId.trim().length > 0) {
      return threadId.trim();
    }
    return undefined;
  };

  // the input and output for the thread ending in the
  // given message, formatted for querying a language model, and heuristically
  // truncated to not exceed a limit in size.
  getLLMHistory = (threadId: string): LanguageModelHistory => {
    const history: LanguageModelHistory = [];
    const normalizedThreadId = `${threadId ?? ""}`.trim();
    if (!normalizedThreadId) {
      return history;
    }
    const threadMessages = this.getMessagesInThread(normalizedThreadId);
    if (!threadMessages) return history;

    for (const message of threadMessages) {
      if (field<boolean>(message, "post_only")) continue;
      const mostRecent = historyArray(message)[0];
      // there must be at least one history entry, otherwise the message is broken
      if (!mostRecent) continue;
      const content = stripMentions(mostRecent.content);
      // We take the message's sender ID, not the most recent version from the history
      // Why? e.g. a user could have edited an AI message, which should still count as an AI message
      // otherwise the forth-and-back between AI and human would be broken.
      const sender_id = senderId(message);
      const role = isLanguageModelService(sender_id) ? "assistant" : "user";
      const date = dateValue(message);
      history.push({ content, role, date });
    }
    return history;
  };

  getCodexConfig = (threadId?: string): CodexThreadConfig | undefined => {
    if (this.store == null) return;
    const normalizedThreadId = this.normalizeThreadId(threadId);
    if (!normalizedThreadId) return;
    const threadConfig = this.getThreadConfigRecordById(normalizedThreadId);
    // Preferred SyncDB records are Immutable, while cache records are plain.
    const cfgFromThread = field<CodexThreadConfig>(
      threadConfig?.toJS?.() ?? threadConfig,
      "acp_config",
    );
    if (cfgFromThread == null) return;
    return cfgFromThread;
  };

  recordThreadAgentModel = (
    threadId: string | undefined,
    model: LanguageModel,
  ): void => {
    if (this.syncdb == null) return;
    const normalizedThreadId = this.normalizeThreadId(threadId);
    if (!normalizedThreadId) {
      console.warn("chat recordThreadAgentModel skipped: missing thread_id", {
        threadId,
      });
      return;
    }
    const metadata = this.getThreadMetadata(normalizedThreadId, {
      threadId: normalizedThreadId,
    });
    if (metadata.agent_runtime != null) return;
    if (
      !isCodexModelName(model) &&
      metadata.agent_kind !== "acp" &&
      metadata.acp_config == null
    ) {
      return;
    }
    if (
      !this.setThreadConfigRecord(
        normalizedThreadId,
        {
          agent_kind: "acp",
          agent_model: model,
          agent_mode: "interactive",
        },
        {
          threadId: normalizedThreadId,
        },
      )
    ) {
      return;
    }
    this.syncdb.commit();
  };

  setCodexConfig = (
    threadKey: string,
    config: Partial<CodexThreadConfig>,
  ): void => {
    if (this.syncdb == null) return;
    const threadId = this.normalizeThreadId(threadKey);
    if (!threadId) {
      throw Error(`setCodexConfig: invalid threadKey ${threadKey}`);
    }
    const currentConfig = this.getCodexConfig(threadId) ?? {};
    // Thread config is shared with collaborators: never save a subscription
    // in it, and drop one an older client saved.
    const mergedConfig: Partial<CodexThreadConfig> = sharedCodexThreadConfig({
      ...currentConfig,
      ...config,
    });
    const model = mergedConfig.model ?? DEFAULT_CODEX_MODEL_NAME;
    const sessionId = normalizeCodexSessionId(mergedConfig.sessionId);
    const nextConfig: CodexThreadConfig = {
      ...mergedConfig,
      model,
      serviceTier: resolveCodexServiceTier(mergedConfig),
      ...(sessionId ? { sessionId } : {}),
    } as CodexThreadConfig;
    if (!sessionId) {
      delete (nextConfig as any).sessionId;
    }
    delete (nextConfig as any).notifyOnTurnFinish;
    const currentMetadata = this.getThreadMetadata(threadKey, { threadId });
    const completionOverride = normalizeCodexCompletionNotificationOverride(
      currentMetadata.codex_completion_notification,
      currentConfig,
    );
    if (
      !this.setThreadConfigRecord(
        threadKey,
        {
          acp_config: nextConfig,
          agent_kind: "acp",
          agent_model: model,
          agent_mode: "interactive",
          codex_completion_notification: completionOverride,
        },
        { threadId },
      )
    ) {
      return;
    }
    this.syncdb.commit();
    void this.saveSyncdb();
  };

  discoverHarnessControls = async (threadKey: string) => {
    const thread_id = this.normalizeThreadId(threadKey);
    const project_id = this.store?.get("project_id");
    const path = this.store?.get("path");
    if (!thread_id || !project_id || !path || !this.syncdb)
      throw Error("ACP conversation is not ready");
    await this.saveSyncdb();
    const { readHarnessCredentialSelection } =
      await import("./harness-credential-selection");
    const result = await webapp_client.conat_client.controlAcp({
      project_id,
      path,
      thread_id,
      user_message_id: thread_id,
      action: "discover_harness_v1",
      harness_credential: readHarnessCredentialSelection({
        accountId: redux.getStore("account")?.get("account_id"),
        projectId: project_id,
        threadKey,
      }),
    });
    if (!result.ok || !result.harness)
      throw Error("ACP discovery is unavailable on this host");
    return result.harness;
  };

  setHarnessSessionSettings = (
    threadKey: string,
    settings: HarnessSessionSettings,
  ): void => {
    const runtime = parseAcpHarnessRuntime(
      this.getThreadMetadata(threadKey).agent_runtime,
    );
    const next = hostCompatibleHarnessRuntime({
      ...runtime,
      settings: parseHarnessSessionSettings(settings),
    });
    if (!this.setThreadConfigRecord(threadKey, { agent_runtime: next }))
      throw Error("Unable to save ACP settings");
    this.syncdb?.commit();
    void this.saveSyncdb();
  };

  setHarnessWorkingDirectory = (threadKey: string, cwd: string): void => {
    const metadata = this.getThreadMetadata(threadKey);
    const runtime = parseAcpHarnessRuntime(metadata.agent_runtime);
    const next = hostCompatibleHarnessRuntime(
      parseAcpHarnessRuntime({
        ...runtime,
        profile: { ...runtime.profile, cwd },
      }),
    );
    if (
      !this.setThreadConfigRecord(threadKey, {
        agent_runtime: next,
        acp_config: { ...metadata.acp_config, workingDirectory: cwd },
      })
    )
      throw Error("Unable to save ACP working directory");
    this.syncdb?.commit();
    void this.saveSyncdb();
  };

  setCodexCompletionNotificationOverride = (
    threadKey: string,
    value: CodexCompletionNotificationOverride,
  ): void => {
    if (this.syncdb == null) return;
    const threadId = this.normalizeThreadId(threadKey);
    if (!threadId) {
      throw Error(
        `setCodexCompletionNotificationOverride: invalid threadKey ${threadKey}`,
      );
    }
    if (
      !this.setThreadConfigRecord(
        threadKey,
        { codex_completion_notification: value },
        { threadId },
      )
    ) {
      return;
    }
    this.syncdb.commit();
    void this.saveSyncdb();
  };

  setThreadAgentMode = (
    threadKey: string,
    mode: "codex" | "none",
    patch?: Partial<CodexThreadConfig>,
  ): void => {
    if (this.syncdb == null) return;
    const threadId = this.normalizeThreadId(threadKey);
    if (!threadId) {
      throw Error(`setThreadAgentMode: invalid threadKey ${threadKey}`);
    }
    if (mode === "none") {
      if (
        !this.setThreadConfigRecord(
          threadKey,
          {
            acp_config: null,
            agent_kind: "none",
            agent_model: null,
            agent_mode: null,
          },
          { threadId },
        )
      ) {
        return;
      }
      this.syncdb.commit();
      void this.saveSyncdb();
      return;
    }
    const current =
      this.getThreadMetadata(threadKey, { threadId }).acp_config ?? {};
    const next: CodexThreadConfig = {
      ...current,
      ...patch,
      model: patch?.model ?? current.model ?? DEFAULT_CODEX_MODEL_NAME,
    };
    this.setCodexConfig(threadKey, next);
  };

  forkThread = async ({
    threadKey,
    title,
    sourceTitle,
    isAI,
    selectNewThread = true,
  }: {
    threadKey: string;
    title: string;
    sourceTitle: string;
    isAI: boolean;
    selectNewThread?: boolean;
  }): Promise<string> => {
    if (!this.syncdb || !this.store) {
      throw new Error("Chat actions are not initialized");
    }
    const projectId = this.store.get("project_id");
    if (!projectId) throw Error("Missing project id for agent copy");
    const sourceThreadId = this.normalizeThreadId(threadKey);
    if (!sourceThreadId) {
      throw new Error("Invalid thread id");
    }
    if (isAI) {
      // The fork gets the choice the original has now, so that one must be
      // settled first. If it was refused, nothing is forked.
      await requireSavedPaymentSelectionToCopy({
        accountId: this.redux.getStore("account").get_account_id(),
        projectId,
        threadKey: sourceThreadId,
      });
    }
    const sourceMetadata = this.getThreadMetadata(sourceThreadId, {
      threadId: sourceThreadId,
    });
    const threadConfig = this.getThreadConfigRecordById(sourceThreadId);
    const source: ThreadForkSource = {
      threadId: sourceThreadId,
      config: {
        ...((threadConfig?.toJS?.() ?? threadConfig) || {}),
        ...sourceMetadata,
        acp_config:
          sourceMetadata.acp_config ?? this.getCodexConfig(sourceThreadId),
      },
      messages: (this.getMessagesInThread(sourceThreadId) ?? []) as any[],
      latestChatDateMs: sourceMetadata.latest_chat_date_ms,
      rootDateIso: this.getThreadRootDateIso(sourceThreadId),
    };
    const plan = planThreadFork({ source, isAI });
    const harnessCredential =
      plan.kind === "harness" && plan.runtime.profile.id === "claude-code"
        ? readHarnessCredentialSelection({
            accountId: this.redux.getStore("account").get_account_id(),
            projectId,
            threadKey: sourceThreadId,
          })
        : undefined;
    let forkedSessionId: string | undefined;
    if (plan.kind === "harness") {
      await this.syncdb.save();
      const result = await webapp_client.conat_client.controlAcp({
        project_id: projectId,
        path: this.store.get("path"),
        thread_id: sourceThreadId,
        user_message_id: sourceThreadId,
        action: "fork_harness_v1",
        expected_session_id: plan.sessionId,
        expected_runtime: hostCompatibleHarnessRuntime(plan.runtime),
        harness_credential: harnessCredential,
      });
      if (!result.ok) {
        throw Error("The harness did not return an independent copied session");
      }
      forkedSessionId = result.forked_session_id;
    } else if (plan.kind === "codex") {
      const { sessionId } = await webapp_client.conat_client.forkAcpSession({
        project_id: projectId,
        sessionId: plan.sessionId,
      });
      forkedSessionId = sessionId;
    }

    const sender_id = this.redux.getStore("account").get_account_id();
    const forked = buildForkedThread({
      source,
      plan,
      forkedSessionId,
      title,
      sourceTitle,
      isAI,
      senderId: sender_id,
      now: webapp_client.server_time(),
      messageId: uuid(),
      threadId: uuid(),
    });
    const newThreadId = forked.threadId;
    this.setSyncdb(forked.rootMessage as ChatMessage);
    if (
      !this.setThreadConfigRecord(newThreadId, forked.configPatch, {
        threadId: newThreadId,
        date: forked.rootMessage.date,
      })
    ) {
      return newThreadId;
    }
    this.syncdb.commit();
    void this.saveSyncdb();

    if (forked.copyPaymentSelection || plan.kind === "harness") {
      // The fork keeps this account's choice: a ChatGPT subscription, a Claude
      // credential, or "Auto" for Claude, which is not one credential.
      void copyPaymentSelection({
        accountId: sender_id,
        from: { project_id: projectId, thread_id: sourceThreadId },
        to: {
          project_id: projectId,
          thread_id: newThreadId,
          path: this.store.get("path"),
        },
      });
    }

    if (selectNewThread) {
      this.setSelectedThread(newThreadId);
    }
    return newThreadId;
  };

  languageModelStopGenerating = async (
    date: Date,
    options?: {
      threadId?: string;
      senderId?: string;
      expectedMessageId?: string;
      expectedSessionId?: string;
    },
  ): Promise<boolean> => {
    if (this.syncdb == null) return false;
    if (!shouldOptimisticallyStopGeneratingLocally(options)) {
      return await this.requestCodexInterrupt({
        threadId: options!.threadId!,
        messageDate: date,
        expectedMessageId: options?.expectedMessageId,
        expectedSessionId: options?.expectedSessionId,
      });
    }
    const targetSenderId =
      options?.senderId ?? senderId(this.getMessageByDate(date));
    if (!targetSenderId) return false;
    const targetMessage = this.getMessageByDate(date);
    const where = chatRowWhere({
      date,
      sender_id: targetSenderId,
      message_id: field<string>(targetMessage, "message_id"),
      thread_id: field<string>(targetMessage, "thread_id"),
    });
    this.setSyncdb({
      ...(where ?? {}),
      generating: false,
    });
    this.syncdb.commit();
    void this.saveSyncdb();
    return true;
  };

  /** Stop a turn that waits to be resumed, after its agent's program died
   * (`acp_resume_at`). False: it isn't waiting any more. */
  stopWaitingResume = async (message: ChatMessage): Promise<boolean> => {
    const project_id = this.store?.get("project_id");
    const path = this.store?.get("path");
    const message_id = field<string>(message, "message_id");
    const thread_id = field<string>(message, "thread_id");
    const message_date = toISOString(dateValue(message));
    const sender_id = senderId(message);
    if (
      !project_id ||
      !path ||
      !message_id ||
      !thread_id ||
      !message_date ||
      !sender_id
    )
      return false;
    const result = await webapp_client.conat_client.interruptAcp({
      project_id,
      threadId: thread_id,
      chat: {
        project_id,
        path,
        sender_id,
        message_date,
        message_id,
        thread_id,
      },
      expected_message_id: message_id,
    });
    return result?.ok === true;
  };

  private async requestCodexInterrupt({
    threadId,
    messageDate,
    expectedMessageId,
    expectedSessionId,
  }: {
    threadId: string;
    messageDate: Date;
    expectedMessageId?: string;
    expectedSessionId?: string;
  }): Promise<boolean> {
    if (!threadId || !this.store) return false;
    const project_id = this.store.get("project_id");
    const path = this.store.get("path");
    if (!project_id || !path) return false;
    const targetMessage = this.getMessageByDate(messageDate);
    const sender_id = senderId(targetMessage);
    if (!sender_id) return false;
    const message_date = toISOString(messageDate);
    if (!message_date) return false;
    const message_id = field<string>(targetMessage, "message_id");
    if (expectedMessageId && message_id !== expectedMessageId) return false;
    const chat: AcpChatContext = {
      project_id,
      path,
      sender_id,
      message_date,
      message_id: message_id || undefined,
      thread_id: threadId,
    };
    try {
      const result = await webapp_client.conat_client.interruptAcp({
        project_id,
        threadId,
        chat,
        expected_message_id: expectedMessageId,
        expected_session_id: expectedSessionId,
      });
      if (
        result?.state === "interrupted" ||
        result?.state === "repaired" ||
        result?.state === "missing"
      ) {
        this.markAcpTurnInterrupted({
          message: targetMessage,
          messageDate,
          threadId,
          note:
            result.state === "missing"
              ? "Conversation interrupted locally after the backend confirmed that no running session exists."
              : "Conversation interrupted.",
        });
        return true;
      }
      return result?.ok === true;
    } catch (err) {
      console.warn("failed to interrupt codex turn", err);
      return false;
    }
  }

  private markAcpTurnInterrupted({
    message,
    messageDate,
    threadId,
    note,
  }: {
    message?: ChatMessage;
    messageDate: Date;
    threadId: string;
    note: string;
  }): boolean {
    if (!this.syncdb || !this.store) return false;
    const targetSenderId = senderId(message);
    const targetMessageId = field<string>(message, "message_id");
    const targetThreadId = field<string>(message, "thread_id") ?? threadId;
    const where = chatRowWhere({
      date: messageDate,
      sender_id: targetSenderId,
      message_id: targetMessageId,
      thread_id: targetThreadId,
    });
    if (!where || !targetThreadId) return false;

    this.setSyncdb({
      ...where,
      acp_state: null,
      acp_interrupted: true,
      acp_interrupted_text: note,
    });
    this.syncdb.delete({
      event: "chat-thread-state",
      thread_id: targetThreadId,
    });
    this.setSyncdb({
      event: "chat-thread-state",
      sender_id: `__thread_state__:${targetThreadId}`,
      date: CHAT_THREAD_META_ROW_DATE,
      thread_id: targetThreadId,
      active_message_id: targetMessageId ?? null,
      state: "interrupted",
    });
    this.syncdb.commit();
    void this.saveSyncdb();

    let next = this.store.get("acpState") ?? new Map();
    if (targetMessageId) {
      next = next.delete(`message:${targetMessageId}`);
    }
    next = next.delete(`thread:${targetThreadId}`);
    this.store.setState({ acpState: next });
    return true;
  }

  summarizeThread = async ({
    model,
    thread_id,
    returnInfo,
    short,
  }: {
    model: LanguageModel;
    thread_id?: string;
    returnInfo?: boolean; // do not send, but return prompt + info}
    short: boolean;
  }) => {
    const threadId = this.normalizeThreadId(thread_id);
    if (!threadId) {
      return;
    }
    const user_map = redux.getStore("users").get("user_map");
    if (!user_map) {
      return;
    }
    const threadMessages = this.getMessagesInThread(threadId);
    if (!threadMessages) {
      return;
    }

    const history: { author: string; content: string }[] = [];
    for (const message of threadMessages) {
      if (field<boolean>(message, "post_only")) continue;
      const mostRecent = historyArray(message)[0];
      if (!mostRecent) continue;
      const sender_id: string = senderId(message) ?? "";
      const author = getUserName(user_map, sender_id);
      const content = stripMentions(mostRecent.content);
      history.push({ author, content });
    }

    const txtFull = [
      "<details><summary>Chat history</summary>",
      ...history.map(({ author, content }) => `${author}:\n${content}`),
      "</details>",
    ].join("\n\n");

    // do not import until needed -- it is HUGE!
    const { truncateMessage, getMaxTokens, numTokensUpperBound } =
      await import("@cocalc/frontend/misc/ai-model-tokens");
    const maxTokens = getMaxTokens(model);
    const txt = truncateMessage(txtFull, maxTokens);
    const m = returnInfo
      ? `@${modelDisplayName(model)}`
      : modelMentionMarkup(model);
    const instruction = short
      ? `Briefly summarize the provided chat conversation in one paragraph`
      : `Summarize the provided chat conversation. Make a list of all topics, the main conclusions, assigned tasks, and a sentiment score.`;
    const prompt = `${m} ${instruction}:\n\n${txt}`;

    if (returnInfo) {
      const tokens = numTokensUpperBound(prompt, getMaxTokens(model));
      return { prompt, tokens, truncated: txtFull != txt };
    } else {
      this.sendChat({
        input: prompt,
        tag: `chat:summarize`,
        noNotification: true,
      });
      this.scrollToIndex();
    }
  };

  regenerateLLMResponse = async (date0: Date, llm?: LanguageModel) => {
    if (this.syncdb == null) return;
    const raw = this.getMessageByDate(date0);
    if (raw == null) {
      return;
    }
    const obj = this.toImmutableRecord(raw);
    const { message } = normalizeChatMessage(
      (obj.toJS?.() ?? obj) as ChatMessage,
    );
    if (message == null) {
      return;
    }
    await this.processAI({
      message,
      tag: "regenerate",
      llm,
      dateLimit: date0,
    });
  };

  showTimeTravelInNewTab = () => {
    const store = this.store;
    if (store == null) return;
    redux.getProjectActions(store.get("project_id")!).open_file({
      path: history_path(store.get("path")!),
      foreground: true,
      foreground_project: true,
    });
  };

  clearAllFilters = () => {
    // Filtering is no longer supported; keep this for older call sites.
  };

  setFragment = (date?) => {
    let fragmentId;
    if (!date) {
      Fragment.clear();
      fragmentId = "";
    } else {
      fragmentId = toMsString(date);
      Fragment.set({ chat: fragmentId });
    }
    this.frameTreeActions?.set_frame_data({ id: this.frameId, fragmentId });
  };

  openCodexAttention = (date: string | number, attentionId: string) => {
    const attentionDate = toMsString(date);
    const normalizedAttentionId = `${attentionId ?? ""}`.trim();
    if (!Number.isFinite(Number(attentionDate)) || !normalizedAttentionId) {
      return;
    }
    this.codexAttentionOpenToken += 1;
    this.frameTreeActions?.set_frame_data({
      id: this.frameId,
      codexAttentionDate: attentionDate,
      codexAttentionId: normalizedAttentionId,
      codexAttentionOpenToken: this.codexAttentionOpenToken,
    });
  };

  setSelectedThread = (threadKey: string | null) => {
    this.frameTreeActions?.set_frame_data({
      id: this.frameId,
      selectedThreadKey: threadKey,
    });
  };

  /** The person chose this thread (thread list, a link, find or search):
   * select it and tell an embedding page. Code-driven selections use
   * setSelectedThread alone, so they can never move the embedder. */
  selectThreadByUser(threadKey: string): void {
    this.setSelectedThread(threadKey);
    (this.frameTreeActions as any)?.userSelectedThread?.(threadKey);
  }
}

function asIsoDateString(value: unknown): string | undefined {
  if (value == null) return undefined;
  if (value instanceof Date) {
    if (Number.isNaN(value.valueOf())) return undefined;
    return value.toISOString();
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return undefined;
    try {
      return new Date(value).toISOString();
    } catch {
      return undefined;
    }
  }
  if (typeof value === "string") {
    const s = value.trim();
    if (!s) return undefined;
    if (/^\d+$/.test(s)) {
      const ms = Number(s);
      if (!Number.isFinite(ms)) return undefined;
      try {
        return new Date(ms).toISOString();
      } catch {
        return undefined;
      }
    }
    const d = new Date(s);
    if (Number.isNaN(d.valueOf())) return undefined;
    return d.toISOString();
  }
  return undefined;
}

// We strip out any cased version of the string @codex and also all mentions.
function stripMentions(value: string): string {
  for (const name of ["@codex"]) {
    while (true) {
      const i = value.toLowerCase().indexOf(name);
      if (i == -1) break;
      value = value.slice(0, i) + value.slice(i + name.length);
    }
  }
  // The mentions look like this: <span class="user-mention" account-id=...>@Codex</span> ...
  while (true) {
    const i = value.indexOf('<span class="user-mention"');
    if (i == -1) break;
    const j = value.indexOf("</span>", i);
    if (j == -1) break;
    value = value.slice(0, i) + value.slice(j + "</span>".length);
  }
  return value.trim();
}

// not necessary
// // Remove instances of <details> and </details> from value:
// function stripDetails(value: string): string {
//   return value.replace(/<details>/g, "").replace(/<\/details>/g, "");
// }

function mentionsLanguageModel(input?: string): boolean {
  const x = input?.toLowerCase() ?? "";
  if (x.includes("openai-codex-agent") || x.includes("@codex")) return true;
  return false;
}
