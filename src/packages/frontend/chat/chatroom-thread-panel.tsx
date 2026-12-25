/*
 *  This file is part of CoCalc: Copyright © 2020 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { createPortal } from "react-dom";
import { agentWorkingDirectory } from "./agent-working-directory";
import {
  Alert,
  Button,
  Input,
  message as antdMessage,
  Modal,
  Popconfirm,
  Popover,
  Radio,
  Select,
  Space,
} from "antd";
import {
  React,
  useAccountOtherSetting,
  useCallback,
  useEffect,
  useMemo,
  useProjectMapField,
  useProjectFromMap,
  useRef,
  useState,
  useTypedRedux,
} from "@cocalc/frontend/app-framework";
import { ChatReaderView } from "./reader-view";
import {
  AttentionPanel,
  AttentionPanelButton,
  isFailedDelivery,
  isWaitingAttention,
} from "./attention-panel";
import {
  isOpenAttention,
  readerItemAttention,
  readerItemThreadIndex,
  readerItemWaitsFor,
  runningTurnWaitsFor,
  readerItemWorking,
} from "./reader-item-log";
import { readerItems, type ReaderItem } from "./reader-model";
import { itemPriority, itemSubject, itemTurnMeta } from "./reader-turn-meta";
import { ThreadPanelToolbar } from "./thread-panel-toolbar";
import { debounce } from "lodash";
import { ColorButton } from "@cocalc/frontend/components/color-picker";
import { containingPath, humanSize } from "@cocalc/util/misc";
import { chatSearchIndex } from "@cocalc/util/chat-search";
import { COLORS } from "@cocalc/util/theme";
import { UI_COLORS } from "@cocalc/util/appearance-palette";
import {
  codexModelSupportsFastMode,
  DEFAULT_CODEX_MODEL_NAME,
  DEFAULT_CODEX_MODELS,
  isCodexModelName,
  resolveCodexSessionMode,
  type CodexReasoningLevel,
  type CodexReasoningId,
  type CodexPaymentSourcePreference,
  type CodexServiceTier,
  type CodexSessionMode,
} from "@cocalc/util/ai/codex";
import { deriveAcpLogRefs, type CodexThreadConfig } from "@cocalc/chat";
import type { AcpAttentionRecord } from "@cocalc/conat/ai/acp/types";
import { ChatLog } from "./chat-log";
import { SearchHitTime } from "./search-hit-time";
import { ArtifactBrowserButton } from "./artifact-discovery";
import { THREAD_SEARCH_EVENT } from "./thread-search-request";
import { useChatEmbeddingOptions } from "./embedding-options";
import { AgentMessageStatus } from "./agent-message-status";
import { RunningTurnLine } from "./running-turn-line";
import CodexConfigButton, { codexModelOptionsForCatalog } from "./codex";
import { ThreadAnchorButton } from "./thread-anchor-button";
import { ThreadBadge } from "./thread-badge";
import { ThreadResolveButton } from "./thread-resolve-button";
import type { ChatActions } from "./actions";
import type { ChatMessages } from "./types";
import type * as immutable from "immutable";
import type { ThreadIndexEntry } from "./message-cache";
import type { ThreadListItem, ThreadMeta } from "./threads";
import { dateValue, field, isAcpAssistantMessage } from "./access";
import { getThreadRootDate, newest_content } from "./utils";
import type {
  CodexModelCapabilityInfo,
  CodexPaymentSourceInfo,
} from "@cocalc/conat/hub/api/system";
import type {
  ChatStoreArchivedRow,
  ChatStoreStats,
  ChatStoreSearchHit,
} from "@cocalc/conat/hub/api/projects";
import { ChatIconPicker } from "./chat-icon-picker";
import {
  codexNewChatDefaultsEqual,
  getDefaultCodexNewChatDefaults,
  getCodexNewChatModeOptions,
  getDefaultCodexSessionMode,
  OTHER_SETTINGS_CODEX_NEW_CHAT_DEFAULTS,
  saveCodexNewChatDefaults,
} from "./codex-defaults";
import { Icon, Tooltip } from "@cocalc/frontend/components";
import { lite } from "@cocalc/frontend/lite";
import { webapp_client } from "@cocalc/frontend/webapp-client";
import { useAnyChatOverlayOpen } from "./drawer-overlay-state";
import { resolveThreadStatusDot } from "./chatroom-sidebar";
import {
  chatPanelOwnsThreadSearchShortcut,
  shouldOpenThreadSearchShortcut,
} from "./chatroom-thread-panel-shortcuts";
import { resolveAgentSessionIdForThread } from "./thread-session";
import { useCodexLiveActivityStatus } from "./use-codex-log";
import { CodexFullAccessNotice } from "./codex-full-access";
import { getCodexPaymentSourceOptions } from "./use-codex-payment-source";
import { getCodexSubscriptionDisplayName } from "./codex-subscription-label";
import {
  clearCachedCodexModelCatalog,
  getLiveCodexUsageStatus,
  readCachedCodexModelCatalog,
  subscribeToCodexModelCatalogInvalidation,
  writeCachedCodexModelCatalog,
} from "@cocalc/frontend/account/codex-usage";

const CHAT_LOG_STYLE: React.CSSProperties = {
  padding: "0",
  background: UI_COLORS.page,
  flex: "1 1 0",
  minHeight: 0,
  position: "relative",
} as const;

const SETUP_CARD_STYLE: React.CSSProperties = {
  width: "min(840px, 96%)",
  margin: "0 auto",
  padding: "18px 20px",
  border: `1px solid ${UI_COLORS.border}`,
  borderRadius: 12,
  background: UI_COLORS.surface,
} as const;

const DEFAULT_CODEX_MODEL = DEFAULT_CODEX_MODEL_NAME;
const ARCHIVED_SEARCH_LIMIT = 20;
const ARCHIVED_HISTORY_LIMIT = 50;
const ARCHIVED_INLINE_PREVIEW_LIMIT = 6;
const CHAT_ARCHIVE_DEBUG_STORAGE_KEY = "cocalc.debug.chatArchive";
const ACP_ACTIVE_STATES = new Set(["queue", "sending", "sent", "running"]);
const gitRepoCheckCache = new Map<string, boolean>();
const gitRepoCheckInFlight = new Map<string, Promise<boolean>>();

function gitRepoCheckKey(
  projectId: string | undefined,
  path: string | undefined,
): string | undefined {
  if (!projectId || !path) {
    return undefined;
  }
  return `${projectId}:${path}`;
}

async function checkPathIsInGitRepo({
  projectId,
  path,
  directory,
}: {
  projectId: string;
  path: string;
  // Check this directory itself (e.g. the agent's working directory) rather
  // than the folder containing `path`.
  directory?: string;
}): Promise<boolean> {
  const key = gitRepoCheckKey(projectId, directory ? `dir:${directory}` : path);
  if (key == null) {
    return false;
  }
  const cached = gitRepoCheckCache.get(key);
  if (cached != null) {
    return cached;
  }
  const inflight = gitRepoCheckInFlight.get(key);
  if (inflight != null) {
    return await inflight;
  }
  const cwd = directory || containingPath(path) || ".";
  const promise = webapp_client.project_client
    .exec({
      project_id: projectId,
      path: cwd,
      command: "git",
      args: ["rev-parse", "--show-toplevel"],
      err_on_exit: false,
      max_output: 1024,
      timeout: 10,
    })
    .then((result) => result.exit_code === 0)
    .catch(() => false)
    .then((isGitRepo) => {
      gitRepoCheckCache.set(key, isGitRepo);
      gitRepoCheckInFlight.delete(key);
      return isGitRepo;
    });
  gitRepoCheckInFlight.set(key, promise);
  return await promise;
}

function useShowGitBrowserButton({
  project_id,
  path,
  directory,
}: {
  project_id?: string;
  path?: string;
  directory?: string;
}): boolean {
  const project = useProjectFromMap(project_id);
  const projectIsRunning = project?.getIn?.(["state", "state"]) === "running";
  const [showGitButton, setShowGitButton] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setShowGitButton(false);
    if (!projectIsRunning || !project_id || !path) {
      return;
    }
    const key = gitRepoCheckKey(
      project_id,
      directory ? `dir:${directory}` : path,
    );
    const cached = key != null ? gitRepoCheckCache.get(key) : undefined;
    if (cached != null) {
      setShowGitButton(cached);
      return;
    }
    (async () => {
      const isGitRepo = await checkPathIsInGitRepo({
        projectId: project_id,
        path,
        directory,
      });
      if (!cancelled) {
        setShowGitButton(isGitRepo);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [directory, path, project_id, projectIsRunning]);

  return showGitButton;
}

function isActiveAcpState(state: unknown): boolean {
  if (typeof state !== "string") return false;
  return ACP_ACTIVE_STATES.has(state.trim().toLowerCase());
}

function isTerminalAcpState(state: unknown): boolean {
  if (typeof state !== "string") return false;
  const normalized = state.trim().toLowerCase();
  return normalized.length > 0 && !ACP_ACTIVE_STATES.has(normalized);
}

function isLocalStorageFlagEnabled(key: string): boolean {
  try {
    const value = globalThis.localStorage?.getItem(key)?.trim().toLowerCase();
    if (!value) return false;
    return !["0", "false", "off", "no"].includes(value);
  } catch {
    return false;
  }
}

function logChatArchiveDiagnostic(
  message: string,
  details: Record<string, unknown>,
): void {
  if (!isLocalStorageFlagEnabled(CHAT_ARCHIVE_DEBUG_STORAGE_KEY)) return;
  console.log(`[chat-archive] ${message}`, details);
}

export type NewThreadAgentMode = "codex" | "human";
export interface NewThreadSetup {
  title: string;
  icon?: string;
  color?: string;
  image?: string;
  agentMode: NewThreadAgentMode;
  model: string;
  codexConfig: Partial<CodexThreadConfig>;
}

export function getDefaultNewThreadSetup(): NewThreadSetup {
  const defaults = getDefaultCodexNewChatDefaults();
  return {
    title: "",
    icon: undefined,
    color: undefined,
    image: "",
    agentMode: "codex",
    model: defaults.model,
    codexConfig: {
      model: defaults.model,
      sessionMode: defaults.sessionMode,
      reasoning: defaults.reasoning,
      serviceTier: defaults.serviceTier,
      paymentSource: "auto",
    },
  };
}

export const DEFAULT_NEW_THREAD_SETUP: NewThreadSetup =
  getDefaultNewThreadSetup();

export function getNewThreadPaymentSourceOptions(
  paymentSource?: CodexPaymentSourceInfo,
) {
  return getCodexPaymentSourceOptions(paymentSource).flatMap((option) => {
    if (option.value !== "subscription") return [option];
    const subscriptions = paymentSource?.subscriptions ?? [];
    if (!subscriptions.length) return [option];
    return subscriptions.map((credential) => ({
      value: `subscription:${credential.id}`,
      label: getCodexSubscriptionDisplayName(credential, subscriptions),
      description: credential.plan
        ? `Use this ChatGPT ${credential.plan} subscription.`
        : option.description,
    }));
  });
}

export function reconcileNewThreadSetupWithCodexCatalog({
  setup,
  catalog,
}: {
  setup: NewThreadSetup;
  catalog?: CodexModelCapabilityInfo[];
}): NewThreadSetup {
  if (!catalog?.length) return setup;
  const selectedModel =
    setup.codexConfig.model ?? setup.model ?? DEFAULT_CODEX_MODEL;
  const options = codexModelOptionsForCatalog(catalog, selectedModel);
  const selected = options.find(({ value }) => value === selectedModel);
  const model =
    selected && !selected.disabled
      ? selectedModel
      : (options.find(({ default: isDefault, disabled }) =>
          Boolean(isDefault && !disabled),
        )?.value ?? options.find(({ disabled }) => !disabled)?.value);
  if (!model) return setup;
  const reasoning = getReasoningForModel({
    models: options,
    modelValue: model,
    desired: setup.codexConfig.reasoning,
  });
  const serviceTier = resolveNewThreadCodexServiceTier({
    models: options,
    model,
    serviceTier: setup.codexConfig.serviceTier,
  });
  if (
    setup.model === model &&
    setup.codexConfig.model === model &&
    setup.codexConfig.reasoning === reasoning &&
    (setup.codexConfig.serviceTier ?? "standard") === serviceTier
  ) {
    return setup;
  }
  return applyNewThreadSetupPatch(setup, {
    model,
    codexConfig: {
      ...setup.codexConfig,
      model,
      reasoning,
      serviceTier,
    },
  });
}

const NO_ATTENTION: readonly AcpAttentionRecord[] = [];

export function resolveActiveThreadSearchMatchDate({
  threadSearchOpen,
  matchCount,
  normalizedCursor,
  threadSearchMatches,
}: {
  threadSearchOpen: boolean;
  matchCount: number;
  normalizedCursor: number;
  threadSearchMatches: string[];
}): string | undefined {
  if (!threadSearchOpen || !matchCount) return undefined;
  return threadSearchMatches[normalizedCursor];
}

export function resolveThreadSearchHighlightQuery({
  threadSearchOpen,
  threadSearchQuery,
}: {
  threadSearchOpen: boolean;
  threadSearchQuery: string;
}): string {
  return threadSearchOpen ? threadSearchQuery : "";
}

export function threadSearchExcerpt(
  content: string,
  query: string,
  maxLength = 180,
): string {
  const text = content
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!text || text.length <= maxLength) return text;
  const match = text.toLowerCase().indexOf(query.trim().toLowerCase());
  const start = Math.max(0, match < 0 ? 0 : match - Math.floor(maxLength / 3));
  const end = Math.min(text.length, start + maxLength);
  return `${start > 0 ? "…" : ""}${text.slice(start, end).trim()}${end < text.length ? "…" : ""}`;
}

export function resolveCompactThreadBadgeAppearance({
  thread,
  acpState,
  activityNow,
}: {
  thread?: ThreadMeta;
  acpState: immutable.Map<string, string>;
  activityNow: number;
}): { badgeColor?: string; badgeSize: number } {
  if (!thread?.hasCustomAppearance) {
    return { badgeColor: thread?.threadColor, badgeSize: 18 };
  }
  if (`${thread.threadImage ?? ""}`.trim()) {
    return { badgeColor: thread.threadColor, badgeSize: 18 };
  }
  const status = resolveThreadStatusDot({
    thread,
    acpState,
    activityNow,
  });
  if (!status.showDot) {
    return { badgeColor: thread.threadColor, badgeSize: 18 };
  }
  return {
    badgeColor: status.dotColor,
    badgeSize: 16,
  };
}

export function applyNewThreadSetupPatch(
  current: NewThreadSetup,
  patch: Partial<NewThreadSetup>,
): NewThreadSetup {
  return { ...current, ...patch };
}

export function resolveSelectedThreadRunningCodexMessage(
  threadMessages: ChatMessages | any[] | undefined,
  acpState?: immutable.Map<string, string>,
) {
  const entries = Array.isArray(threadMessages) ? threadMessages : [];
  let sawNewerTerminalAcpTurn = false;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const message = entries[i];
    if (message == null) continue;
    if (!isAcpAssistantMessage(message)) continue;
    const messageId = field<string>(message, "message_id");
    const messageDate = dateValue(message);
    const messageState =
      (messageId ? acpState?.get?.(`message:${messageId}`) : undefined) ??
      (messageDate != null
        ? acpState?.get?.(`${messageDate.valueOf()}`)
        : undefined);
    const rowState = `${field<string>(message, "acp_state") ?? ""}`
      .trim()
      .toLowerCase();
    if (
      isTerminalAcpState(messageState) ||
      (rowState && isTerminalAcpState(rowState))
    ) {
      sawNewerTerminalAcpTurn = true;
      continue;
    }
    if (field<boolean>(message, "acp_interrupted") === true) {
      sawNewerTerminalAcpTurn = true;
      continue;
    }
    if (field<boolean>(message, "generating") !== true) {
      sawNewerTerminalAcpTurn = true;
      continue;
    }
    if (sawNewerTerminalAcpTurn) continue;
    if (
      isActiveAcpState(messageState) ||
      (rowState && isActiveAcpState(rowState))
    ) {
      return message;
    }
    return message;
  }
  return undefined;
}

function getAcpStartedAtMs(message: any): number | undefined {
  const value = field<number | string>(message, "acp_started_at_ms");
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value;
  }
  if (typeof value === "string") {
    const parsed = Number(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return undefined;
}

function normalizeThreadKey(value?: string | null): string | undefined {
  const key = `${value ?? ""}`.trim();
  if (!key) return undefined;
  return key;
}

interface ChatRoomThreadPanelProps {
  actions: ChatActions;
  project_id?: string;
  path?: string;
  messages: ChatMessages;
  threadIndex?: Map<string, ThreadIndexEntry>;
  docVersion?: number;
  acpState: immutable.Map<string, string>;
  scrollToBottomRef: React.MutableRefObject<any>;
  scrollCacheId: string;
  fontSize?: number;
  selectedThreadKey: string | null;
  selectedThread?: ThreadMeta | ThreadListItem;
  variant: "compact" | "default";
  scrollToIndex: number | null;
  scrollToDate: string | null;
  fragmentId: string | null;
  threadsCount: number;
  onNewChat: () => void;
  codexPaymentSource?: CodexPaymentSourceInfo;
  codexPaymentSourceLoading?: boolean;
  codexCredentialId?: string;
  onCodexCredentialIdChange?: (credentialId: string) => void;
  refreshCodexPaymentSource?: () => void;
  newThreadSetup: NewThreadSetup;
  onNewThreadSetupChange: React.Dispatch<React.SetStateAction<NewThreadSetup>>;
  onCreateThread: () => void | Promise<void>;
  showThreadImagePreview?: boolean;
  hideChatTypeSelector?: boolean;
  activityJumpDate?: string;
  activityJumpToken?: number;
  activityJumpAttentionId?: string;
  attentionRecords?: readonly AcpAttentionRecord[];
  shortcutEnabled?: boolean;
  isVisible?: boolean;
  hideTopControls?: boolean;
  codexConfigInComposer?: boolean;
  hideCompactThreadHeader?: boolean;
  allowSidebarToggle?: boolean;
  sidebarHidden?: boolean;
  onToggleSidebar?: () => void;
  topRightControlsPrefix?: React.ReactNode;
  compactTopRightControls?: boolean;
  topRightControlsPortal?: HTMLElement | null;
  onOpenGitBrowser?: (request: {
    threadKey: string;
    cwdOverride?: string;
    commitHash?: string;
  }) => void;
  readOnly?: boolean;
  mobile?: boolean;
  /** Show the selected thread in the reader instead of the log. */
  readerMode?: boolean;
  /** This chat's reader and composer (see reader-viewed-turn). */
  readerScope?: string;
  /** Over the whole chat (its composer too): where the questions panel goes. */
  attentionPanelHost?: HTMLElement | null;
  onReaderModeChange?: (on: boolean) => void;
  /** Move the keyboard focus into the reader as it appears. */
  readerAutoFocus?: boolean;
  readStateVersion?: number;
  onMobileToolsAction?: () => void;
}

export function ChatRoomThreadPanel({
  actions,
  project_id,
  path,
  messages,
  threadIndex,
  docVersion,
  acpState,
  scrollToBottomRef,
  scrollCacheId,
  fontSize,
  selectedThreadKey,
  selectedThread,
  variant,
  scrollToIndex,
  scrollToDate,
  fragmentId,
  threadsCount,
  onNewChat,
  codexPaymentSource,
  codexPaymentSourceLoading,
  codexCredentialId,
  onCodexCredentialIdChange,
  refreshCodexPaymentSource,
  newThreadSetup,
  onNewThreadSetupChange,
  onCreateThread,
  showThreadImagePreview = true,
  hideChatTypeSelector = false,
  activityJumpDate,
  activityJumpToken,
  activityJumpAttentionId,
  attentionRecords = [],
  shortcutEnabled = true,
  isVisible = true,
  hideTopControls = false,
  codexConfigInComposer = false,
  hideCompactThreadHeader = false,
  allowSidebarToggle = false,
  sidebarHidden = false,
  onToggleSidebar,
  topRightControlsPrefix,
  compactTopRightControls = false,
  topRightControlsPortal,
  onOpenGitBrowser,
  readOnly = false,
  mobile = false,
  readerMode = false,
  readerScope,
  attentionPanelHost,
  onReaderModeChange,
  readerAutoFocus = false,
  readStateVersion,
  onMobileToolsAction,
}: ChatRoomThreadPanelProps) {
  const defaultSessionMode = getDefaultCodexSessionMode();
  const accountId = useTypedRedux("account", "account_id");
  const codexRuntimeVersion = useProjectMapField<string>(project_id, [
    "state",
    "tools_version",
  ]);
  const codexNewChatDefaultsSetting = useAccountOtherSetting(
    OTHER_SETTINGS_CODEX_NEW_CHAT_DEFAULTS,
  );
  const defaultNewChatCodexDefaults = useMemo(
    () => getDefaultCodexNewChatDefaults(),
    [codexNewChatDefaultsSetting],
  );
  const embeddingOptions = useChatEmbeddingOptions();
  const [threadSearchOpen, setThreadSearchOpen] = useState(false);
  const [newThreadCodexModelCatalog, setNewThreadCodexModelCatalog] = useState<
    CodexModelCapabilityInfo[] | undefined
  >(undefined);
  const [newThreadCodexModelsLoading, setNewThreadCodexModelsLoading] =
    useState(false);
  const [newThreadCodexModelRefreshNonce, setNewThreadCodexModelRefreshNonce] =
    useState(0);
  const lastNewThreadCodexModelRefreshRef = useRef(0);
  const lastNewThreadCodexModelScopeRef = useRef<string | undefined>(undefined);
  const [threadSearchInput, setThreadSearchInput] = useState("");
  const [threadSearchQuery, setThreadSearchQuery] = useState("");
  const [threadSearchCursor, setThreadSearchCursor] = useState(0);
  const [threadSearchJumpToken, setThreadSearchJumpToken] = useState(0);
  // In the reader, a hit opens the item that holds it: the current hit, or
  // one opened from the backend's results once its message is loaded.
  const [readerSearchJump, setReaderSearchJump] = useState<{
    date: string;
    token: number;
  }>();
  const [archivedSearchLoading, setArchivedSearchLoading] = useState(false);
  const [archivedSearchHits, setArchivedSearchHits] = useState<
    ChatStoreSearchHit[]
  >([]);
  const [archivedSearchTotal, setArchivedSearchTotal] = useState(0);
  const [archivedSearchError, setArchivedSearchError] = useState("");
  const [archivedHistoryOpen, setArchivedHistoryOpen] = useState(false);
  const [archivedHistoryLoading, setArchivedHistoryLoading] = useState(false);
  const [archivedHistoryRows, setArchivedHistoryRows] = useState<
    ChatStoreArchivedRow[]
  >([]);
  const [archivedHistoryError, setArchivedHistoryError] = useState("");
  const [archivedHistoryNextOffset, setArchivedHistoryNextOffset] = useState<
    number | undefined
  >(undefined);
  const [archivedLoadInProgress, setArchivedLoadInProgress] = useState(false);
  const [archivedLoadMode, setArchivedLoadMode] = useState<
    "more" | "all" | null
  >(null);
  const [archivedLoadError, setArchivedLoadError] = useState("");
  const [archivedLoadOffsetByThread, setArchivedLoadOffsetByThread] = useState<
    Record<string, number>
  >({});
  const [archivedLoadDoneByThread, setArchivedLoadDoneByThread] = useState<
    Record<string, boolean>
  >({});
  const [maintenanceOpen, setMaintenanceOpen] = useState(false);
  const [maintenanceLoading, setMaintenanceLoading] = useState(false);
  const [maintenanceBusy, setMaintenanceBusy] = useState<string | null>(null);
  const [maintenanceError, setMaintenanceError] = useState("");
  const [maintenanceStatus, setMaintenanceStatus] = useState("");
  const [maintenanceStats, setMaintenanceStats] =
    useState<ChatStoreStats | null>(null);
  const [maintenanceDeleteDays, setMaintenanceDeleteDays] = useState("30");
  const [deleteOlderConfirmOpen, setDeleteOlderConfirmOpen] = useState(false);
  const maintenanceDeleteDaysNumber = Number(maintenanceDeleteDays);
  const maintenanceDeleteDaysInteger = Math.floor(maintenanceDeleteDaysNumber);
  const [threadNearTop, setThreadNearTop] = useState(false);
  const anyOverlayOpen = useAnyChatOverlayOpen();
  const panelRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<any>(null);

  useEffect(
    () =>
      subscribeToCodexModelCatalogInvalidation({
        accountId,
        onInvalidate: () => {
          setNewThreadCodexModelCatalog(undefined);
          setNewThreadCodexModelRefreshNonce((nonce) => nonce + 1);
        },
      }),
    [accountId],
  );

  useEffect(() => {
    const shouldLoad =
      !selectedThreadKey &&
      newThreadSetup.agentMode === "codex" &&
      codexPaymentSource?.source === "subscription";
    if (!shouldLoad) {
      setNewThreadCodexModelsLoading(false);
      return;
    }
    let cancelled = false;
    const scope = `${accountId ?? ""}\0${project_id ?? ""}\0${codexRuntimeVersion ?? ""}\0${codexPaymentSource.subscriptionRevision ?? ""}`;
    const scopeChanged = lastNewThreadCodexModelScopeRef.current !== scope;
    lastNewThreadCodexModelScopeRef.current = scope;
    const forceRefresh =
      newThreadCodexModelRefreshNonce !==
      lastNewThreadCodexModelRefreshRef.current;
    lastNewThreadCodexModelRefreshRef.current = newThreadCodexModelRefreshNonce;
    const cacheScope = {
      accountId,
      projectId: project_id,
      runtimeVersion: codexRuntimeVersion,
      subscriptionRevision: codexPaymentSource.subscriptionRevision,
    };
    const cachedCatalog = forceRefresh
      ? undefined
      : readCachedCodexModelCatalog(cacheScope);
    const staleCatalog =
      forceRefresh || cachedCatalog
        ? undefined
        : readCachedCodexModelCatalog({ ...cacheScope, allowExpired: true });
    const applyCatalog = (catalog: CodexModelCapabilityInfo[]) => {
      onNewThreadSetupChange((current) =>
        reconcileNewThreadSetupWithCodexCatalog({ setup: current, catalog }),
      );
      setNewThreadCodexModelCatalog(catalog);
    };
    if (cachedCatalog) {
      applyCatalog(cachedCatalog.models);
      setNewThreadCodexModelsLoading(false);
      return;
    }
    if (staleCatalog) {
      applyCatalog(staleCatalog.models);
    } else if (scopeChanged) {
      setNewThreadCodexModelCatalog(undefined);
    }
    setNewThreadCodexModelsLoading(true);
    void getLiveCodexUsageStatus({
      projectId: project_id,
      includeModels: true,
      refreshModels: forceRefresh,
      credentialId: codexPaymentSource.credentialId,
    })
      .then((status) => {
        if (cancelled || !status.models?.length) return;
        applyCatalog(status.models);
        const checkedAt = Date.parse(status.modelsCheckedAt ?? "");
        writeCachedCodexModelCatalog({
          ...cacheScope,
          models: status.models,
          cachedAt: Number.isFinite(checkedAt) ? checkedAt : Date.now(),
        });
      })
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) setNewThreadCodexModelsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [
    accountId,
    codexPaymentSource?.source,
    codexPaymentSource?.subscriptionRevision,
    codexRuntimeVersion,
    newThreadCodexModelRefreshNonce,
    newThreadSetup.agentMode,
    onNewThreadSetupChange,
    project_id,
    selectedThreadKey,
  ]);

  const selectedThreadId = useMemo(
    () => normalizeThreadKey(selectedThreadKey),
    [selectedThreadKey],
  );
  const selectedThreadMeta =
    selectedThreadId != null
      ? actions.getThreadMetadata(selectedThreadId, {
          threadId: selectedThreadId,
        })
      : undefined;
  // The agent's working directory (Codex or Claude), where its repository is;
  // agent chat files themselves usually live outside any repository.
  const threadWorkingDirectory = agentWorkingDirectory(selectedThreadMeta);
  const showGitBrowserButton = useShowGitBrowserButton({
    project_id,
    path,
    directory: threadWorkingDirectory,
  });
  const archivedRowsCount = (() => {
    const value = selectedThreadMeta?.archived_chat_rows;
    if (typeof value !== "number" || !Number.isFinite(value)) return 0;
    return Math.max(0, Math.floor(value));
  })();
  const archivedRowsLogRef = useRef<{
    projectId?: string;
    path?: string;
    threadId?: string;
    archivedRowsCount: number;
    selectedThreadMessageCount: number;
  } | null>(null);
  const selectedThreadLookup = selectedThreadId;
  const showReader = readerMode && !!selectedThreadId;
  // Wide, the reader's toolbar keeps a place for the running turn's status;
  // narrow, it is shown above, as for the log.
  const readerStatusSlot = showReader && !(mobile || variant === "compact");
  const readerMessages = useMemo(
    () =>
      showReader && selectedThreadId
        ? (actions.getMessagesInThread(selectedThreadId) ?? [])
        : [],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [showReader, actions, selectedThreadId, messages, docVersion],
  );
  // The thread's running turn, as the panel finds it (not a stale flag).
  const readerRunningMessage = useMemo(
    () =>
      showReader
        ? resolveSelectedThreadRunningCodexMessage(readerMessages, acpState)
        : undefined,
    [showReader, readerMessages, acpState],
  );
  // Each item's questions and approvals, for its log and its list row.
  const readerAttention = useMemo(
    () =>
      showReader
        ? readerItemAttention(
            attentionRecords,
            readerItems(readerMessages, { acpState }),
          )
        : new Map<string, readonly AcpAttentionRecord[]>(),
    [showReader, attentionRecords, readerMessages, acpState],
  );
  const selectedThreadMessages = useMemo(
    () =>
      selectedThreadLookup != null
        ? (actions.getMessagesInThread(selectedThreadLookup) ?? [])
        : [],
    [actions, selectedThreadLookup, messages],
  );
  // What the thread's agents wait for from the person is answered in a
  // panel beside the chat, never in the log.
  const [attentionPanelOpen, setAttentionPanelOpen] = useState(false);
  const [attentionFocus, setAttentionFocus] = useState<{
    id?: string;
    token: number;
  }>({ token: 0 });
  // Open requests and late questions (still answerable as a new message).
  const openAttention = useMemo(
    () => attentionRecords.filter(isWaitingAttention),
    [attentionRecords],
  );
  const projectedAttention = useMemo(() => {
    const ids = new Set<string>();
    for (const message of selectedThreadMessages) {
      const projection = field<any>(message, "acp_attention_response");
      const id = projection?.get?.("attention_id") ?? projection?.attention_id;
      if (id) ids.add(`${id}`);
    }
    return ids;
  }, [selectedThreadMessages]);
  const failedAttention = useMemo(
    () =>
      attentionRecords.filter((record) =>
        isFailedDelivery(record, projectedAttention),
      ),
    [attentionRecords, projectedAttention],
  );
  // Where the keys go back to when the panel is hidden.
  const attentionButtonRef = useRef<HTMLSpanElement>(null);
  const closeAttentionPanel = useCallback(() => {
    setAttentionPanelOpen(false);
    requestAnimationFrame(() => {
      // The button, else (nothing waits any more) the chat itself.
      const content = attentionButtonRef.current?.parentElement;
      const target =
        attentionButtonRef.current?.querySelector<HTMLElement>("button") ??
        content?.querySelector<HTMLElement>("[data-virtuoso-scroller]") ??
        content?.querySelector<HTMLElement>('[role="listbox"]') ??
        panelRef.current;
      if (
        target &&
        !target.hasAttribute("tabindex") &&
        target.tagName !== "BUTTON"
      )
        target.tabIndex = -1;
      target?.focus({ preventScroll: true });
    });
  }, []);
  useEffect(() => {
    setAttentionPanelOpen(false);
  }, [selectedThreadKey]);
  // A jump to a request (from its turn's activity or a notification) opens
  // the panel at it, once, as soon as the request is loaded.
  const appliedAttentionJumpRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!activityJumpAttentionId) return;
    const jump = `${activityJumpAttentionId}:${activityJumpToken ?? 0}`;
    if (appliedAttentionJumpRef.current === jump) return;
    if (
      !attentionRecords.some(
        ({ attention_id }) => attention_id === activityJumpAttentionId,
      )
    )
      return;
    appliedAttentionJumpRef.current = jump;
    setAttentionPanelOpen(true);
    setAttentionFocus({ id: activityJumpAttentionId, token: Date.now() });
  }, [activityJumpAttentionId, activityJumpToken, attentionRecords]);
  const selectedRunningCodexMessage = useMemo(
    () =>
      resolveSelectedThreadRunningCodexMessage(
        selectedThreadMessages,
        acpState,
      ),
    [acpState, selectedThreadMessages],
  );
  const selectedRunningCodexDate = useMemo(
    () => dateValue(selectedRunningCodexMessage)?.valueOf(),
    [selectedRunningCodexMessage],
  );
  const selectedRunningAcpStartedAtMs = useMemo(
    () => getAcpStartedAtMs(selectedRunningCodexMessage),
    [selectedRunningCodexMessage],
  );
  const selectedRunningMessageId = useMemo(
    () => field<string>(selectedRunningCodexMessage, "message_id"),
    [selectedRunningCodexMessage],
  );
  const selectedRunningThreadId = useMemo(
    () =>
      field<string>(selectedRunningCodexMessage, "thread_id") ??
      selectedThreadId,
    [selectedRunningCodexMessage, selectedThreadId],
  );
  const selectedRunningThreadRootMs = useMemo(() => {
    if (selectedRunningCodexDate == null) return undefined;
    const root = getThreadRootDate({
      date: selectedRunningCodexDate,
      messages,
    });
    const rootMs =
      root?.valueOf?.() ?? (typeof root === "number" ? root : undefined);
    return Number.isFinite(rootMs)
      ? (rootMs as number)
      : selectedRunningCodexDate;
  }, [messages, selectedRunningCodexDate]);
  const selectedRunningFallbackLogRefs = useMemo(() => {
    const derived =
      project_id && path && selectedRunningThreadId && selectedRunningMessageId
        ? deriveAcpLogRefs({
            project_id,
            path,
            thread_id: selectedRunningThreadId,
            message_id: selectedRunningMessageId,
          })
        : undefined;
    return {
      store: derived?.store,
      key: derived?.key,
      subject: derived?.subject,
      liveStream: derived?.liveStream,
      previewStream: derived?.previewStream,
    };
  }, [path, project_id, selectedRunningMessageId, selectedRunningThreadId]);
  const selectedRunningLogStore = useMemo(
    () =>
      field<string>(selectedRunningCodexMessage, "acp_log_store") ??
      selectedRunningFallbackLogRefs.store,
    [selectedRunningCodexMessage, selectedRunningFallbackLogRefs.store],
  );
  const selectedRunningLogKey = useMemo(
    () =>
      field<string>(selectedRunningCodexMessage, "acp_log_key") ??
      selectedRunningFallbackLogRefs.key,
    [selectedRunningCodexMessage, selectedRunningFallbackLogRefs.key],
  );
  const selectedRunningLogSubject = useMemo(
    () =>
      field<string>(selectedRunningCodexMessage, "acp_log_subject") ??
      selectedRunningFallbackLogRefs.subject,
    [selectedRunningCodexMessage, selectedRunningFallbackLogRefs.subject],
  );
  const selectedRunningLiveLogStream = useMemo(
    () =>
      field<string>(selectedRunningCodexMessage, "acp_live_log_stream") ??
      selectedRunningFallbackLogRefs.liveStream,
    [selectedRunningCodexMessage, selectedRunningFallbackLogRefs.liveStream],
  );
  const selectedRunningLivePreviewStream = useMemo(
    () =>
      field<string>(selectedRunningCodexMessage, "acp_live_preview_stream") ??
      selectedRunningFallbackLogRefs.previewStream,
    [selectedRunningCodexMessage, selectedRunningFallbackLogRefs.previewStream],
  );
  const selectedRunningCodexActivity = useCodexLiveActivityStatus({
    projectId: project_id,
    liveLogStream: selectedRunningLivePreviewStream,
    enabled: selectedRunningCodexMessage != null,
  });
  const selectedRunningSessionIdForInterrupt = useMemo(() => {
    if (!selectedThreadId) return undefined;
    const resolved = resolveAgentSessionIdForThread({
      actions,
      threadId: selectedThreadId,
      threadKey: selectedThreadId,
      persistedSessionId: selectedThreadMeta?.acp_config?.sessionId,
    });
    return (
      field<string>(selectedRunningCodexMessage, "acp_thread_id") ?? resolved
    );
  }, [
    actions,
    selectedRunningCodexMessage,
    selectedThreadId,
    selectedThreadMeta,
  ]);
  const showTurnOutputRef = useRef<((messageId: string) => void) | undefined>(
    undefined,
  );
  const [interruptRequested, setInterruptRequested] = useState(false);
  const threadSearchResults = useMemo(() => {
    const needle = threadSearchQuery.trim().toLowerCase();
    if (!needle) return [] as Array<{ date: string; excerpt: string }>;
    const matches: Array<{ date: string; excerpt: string }> = [];
    for (const message of selectedThreadMessages) {
      const content = newest_content(message);
      if (chatSearchIndex(content, needle) < 0) continue;
      const d = dateValue(message);
      if (!d) continue;
      matches.push({
        date: `${d.valueOf()}`,
        excerpt: threadSearchExcerpt(content, threadSearchQuery),
      });
    }
    return matches.sort((a, b) => Number(b.date) - Number(a.date));
  }, [threadSearchQuery, selectedThreadMessages]);
  const threadSearchMatches = useMemo(
    () => threadSearchResults.map(({ date }) => date),
    [threadSearchResults],
  );
  const matchCount = threadSearchMatches.length;
  const normalizedCursor = useMemo(() => {
    if (!matchCount) return 0;
    const c = threadSearchCursor % matchCount;
    return c >= 0 ? c : c + matchCount;
  }, [threadSearchCursor, matchCount]);
  const activeSearchMatchDate = useMemo(
    () =>
      resolveActiveThreadSearchMatchDate({
        threadSearchOpen,
        matchCount,
        normalizedCursor,
        threadSearchMatches,
      }),
    [matchCount, normalizedCursor, threadSearchMatches, threadSearchOpen],
  );
  const threadSearchHighlightQuery = useMemo(
    () =>
      resolveThreadSearchHighlightQuery({
        threadSearchOpen,
        threadSearchQuery,
      }),
    [threadSearchOpen, threadSearchQuery],
  );
  const archivedMatchCount = archivedSearchHits.length;
  const archivedLoadedOffset = selectedThreadId
    ? (archivedLoadOffsetByThread[selectedThreadId] ?? 0)
    : 0;
  const archivedLoadDone = selectedThreadId
    ? !!archivedLoadDoneByThread[selectedThreadId]
    : false;
  const showArchivedBanner =
    !!selectedThreadId &&
    archivedRowsCount > 0 &&
    (threadSearchOpen || threadNearTop);

  useEffect(() => {
    setThreadNearTop(false);
  }, [selectedThreadId]);

  useEffect(() => {
    if (selectedRunningCodexMessage == null) {
      setInterruptRequested(false);
    }
  }, [selectedRunningCodexDate, selectedRunningCodexMessage]);

  const handleInterruptSelectedRunningTurn = useCallback(async () => {
    if (
      interruptRequested ||
      selectedRunningCodexMessage == null ||
      selectedRunningCodexDate == null
    ) {
      return;
    }
    setInterruptRequested(true);
    const ok = await actions.languageModelStopGenerating(
      new Date(selectedRunningCodexDate),
      {
        threadId: selectedRunningSessionIdForInterrupt,
        senderId: field<string>(selectedRunningCodexMessage, "sender_id"),
        // Only the turn the person saw: a delayed or replayed request (say, a
        // phone tab restored later) must not stop a newer turn instead.
        expectedMessageId:
          field<string>(selectedRunningCodexMessage, "message_id") || undefined,
      },
    );
    if (!ok) {
      setInterruptRequested(false);
      antdMessage.error("Failed to interrupt Codex turn.");
    }
  }, [
    actions,
    interruptRequested,
    selectedRunningCodexDate,
    selectedRunningCodexMessage,
    selectedRunningSessionIdForInterrupt,
  ]);

  const loadArchivedHistory = useCallback(
    async (offset = 0, append = false) => {
      if (!project_id || !path || !selectedThreadId) {
        setArchivedHistoryRows([]);
        setArchivedHistoryNextOffset(undefined);
        return;
      }
      const hubProjects = webapp_client.conat_client?.hub?.projects;
      if (!hubProjects) {
        setArchivedHistoryError("Conat project API is unavailable.");
        setArchivedHistoryRows([]);
        setArchivedHistoryNextOffset(undefined);
        return;
      }
      setArchivedHistoryLoading(true);
      setArchivedHistoryError("");
      try {
        const result = await hubProjects.chatStoreReadArchived({
          project_id,
          chat_path: path,
          thread_id: selectedThreadId,
          limit: ARCHIVED_HISTORY_LIMIT,
          offset,
        });
        setArchivedHistoryRows((prev) =>
          append ? [...prev, ...(result.rows ?? [])] : (result.rows ?? []),
        );
        setArchivedHistoryNextOffset(result.next_offset);
      } catch (err) {
        setArchivedHistoryError(`${err}`);
      } finally {
        setArchivedHistoryLoading(false);
      }
    },
    [project_id, path, selectedThreadId],
  );

  const loadArchivedIntoThread = useCallback(
    async (mode: "more" | "all" = "more") => {
      if (!project_id || !path || !selectedThreadId) {
        setArchivedLoadError("");
        return;
      }
      const hubProjects = webapp_client.conat_client?.hub?.projects;
      if (!hubProjects) {
        setArchivedLoadError("Conat project API is unavailable.");
        return;
      }
      if (archivedLoadInProgress) return;
      const anchorDateMs = (() => {
        const oldestVisible = selectedThreadMessages[0];
        const d = oldestVisible ? dateValue(oldestVisible) : undefined;
        return d ? d.valueOf() : undefined;
      })();
      const startOffset = archivedLoadOffsetByThread[selectedThreadId] ?? 0;
      let offset = startOffset;
      let totalRows = 0;
      let totalApplied = 0;
      let finished = false;
      setArchivedLoadInProgress(true);
      setArchivedLoadMode(mode);
      setArchivedLoadError("");
      try {
        for (let i = 0; i < 200; i++) {
          const result = await hubProjects.chatStoreReadArchived({
            project_id,
            chat_path: path,
            thread_id: selectedThreadId,
            limit: ARCHIVED_HISTORY_LIMIT,
            offset,
          });
          const rows = result.rows ?? [];
          const hydrate = actions.hydrateArchivedRows(
            rows.map((row) => row.row).filter((row) => row != null),
          );
          totalRows += rows.length;
          totalApplied += hydrate.applied;
          if (rows.length === 0 || result.next_offset == null) {
            finished = true;
            break;
          }
          offset = result.next_offset;
          if (mode !== "all") break;
        }
        if (totalRows > 0) {
          const nextOffset = startOffset + totalRows;
          setArchivedLoadOffsetByThread((prev) => ({
            ...prev,
            [selectedThreadId]: nextOffset,
          }));
        }
        if (finished) {
          setArchivedLoadDoneByThread((prev) => ({
            ...prev,
            [selectedThreadId]: true,
          }));
        }
        if (totalRows > 0 && totalApplied === 0) {
          setArchivedLoadError(
            "No additional backend-stored messages were loaded.",
          );
        }
        if (
          totalApplied > 0 &&
          typeof anchorDateMs === "number" &&
          Number.isFinite(anchorDateMs)
        ) {
          setTimeout(() => {
            actions.scrollToDate(anchorDateMs);
          }, 0);
        }
      } catch (err) {
        setArchivedLoadError(`${err}`);
      } finally {
        setArchivedLoadInProgress(false);
        setArchivedLoadMode(null);
      }
    },
    [
      actions,
      archivedLoadInProgress,
      archivedLoadOffsetByThread,
      path,
      project_id,
      selectedThreadMessages,
      selectedThreadId,
    ],
  );

  const openArchivedSearchHit = useCallback(
    async (hit: ChatStoreSearchHit) => {
      if (!project_id || !path) return;
      const hubProjects = webapp_client.conat_client?.hub?.projects;
      if (!hubProjects) return;
      try {
        const hydrated = await hubProjects.chatStoreReadArchivedHit({
          project_id,
          chat_path: path,
          row_id:
            typeof hit.row_id === "number" && Number.isFinite(hit.row_id)
              ? hit.row_id
              : undefined,
          message_id: `${hit.message_id ?? ""}`.trim() || undefined,
          thread_id: `${hit.thread_id ?? ""}`.trim() || undefined,
        });
        const hydratedRow = hydrated?.row?.row;
        if (hydratedRow != null) {
          actions.hydrateArchivedRows([hydratedRow]);
        }
        const hydratedDateMs = Number(
          hydrated?.row?.date_ms ??
            (hydratedRow as any)?.date_ms ??
            hit.date_ms,
        );
        if (!Number.isFinite(hydratedDateMs)) return;
        setReaderSearchJump({ date: `${hydratedDateMs}`, token: Date.now() });
        actions.scrollToDate(hydratedDateMs);
      } catch (err) {
        setArchivedSearchError(`${err}`);
        const fallbackDateMs =
          typeof hit.date_ms === "number" && Number.isFinite(hit.date_ms)
            ? hit.date_ms
            : undefined;
        if (fallbackDateMs == null) return;
        actions.scrollToDate(fallbackDateMs);
      }
    },
    [actions, path, project_id],
  );

  const loadMaintenanceStats = useCallback(async () => {
    if (!project_id || !path) {
      setMaintenanceStats(null);
      return;
    }
    const hubProjects = webapp_client.conat_client?.hub?.projects;
    if (!hubProjects) {
      setMaintenanceError("Conat project API is unavailable.");
      return;
    }
    setMaintenanceLoading(true);
    setMaintenanceError("");
    try {
      const stats = await hubProjects.chatStoreStats({
        project_id,
        chat_path: path,
      });
      setMaintenanceStats(stats);
    } catch (err) {
      setMaintenanceError(`${err}`);
    } finally {
      setMaintenanceLoading(false);
    }
  }, [path, project_id]);

  useEffect(() => {
    const open = (event: Event) => {
      const detail = (event as CustomEvent).detail;
      if (
        !isVisible ||
        detail?.projectId !== project_id ||
        detail?.path !== path ||
        detail?.threadId !== selectedThreadId
      )
        return;
      if (detail.mode === "history" && !embeddingOptions.agentWorkspace) {
        setArchivedHistoryOpen(true);
        void loadArchivedHistory(0, false);
      } else if (
        detail.mode === "maintenance" &&
        !embeddingOptions.agentWorkspace
      ) {
        setMaintenanceOpen(true);
        void loadMaintenanceStats();
      } else if (!detail.mode || detail.mode === "search") {
        setThreadSearchOpen(true);
        setTimeout(() => searchInputRef.current?.focus?.(), 0);
      }
    };
    window.addEventListener(THREAD_SEARCH_EVENT, open);
    return () => window.removeEventListener(THREAD_SEARCH_EVENT, open);
  }, [
    project_id,
    path,
    selectedThreadId,
    isVisible,
    embeddingOptions.agentWorkspace,
    loadArchivedHistory,
    loadMaintenanceStats,
  ]);

  const runMaintenanceAction = useCallback(
    async (label: string, action: () => Promise<any>) => {
      setMaintenanceBusy(label);
      setMaintenanceError("");
      setMaintenanceStatus("");
      logChatArchiveDiagnostic("maintenance started", {
        action: label,
        project_id,
        chat_path: path,
        thread_id: selectedThreadId,
        archived_chat_rows: archivedRowsCount,
      });
      try {
        const result = await action();
        logChatArchiveDiagnostic("maintenance finished", {
          action: label,
          project_id,
          chat_path: path,
          thread_id: selectedThreadId,
          archived_chat_rows: archivedRowsCount,
          result,
        });
        setMaintenanceStatus(
          typeof result?.reason === "string" && result.reason.trim().length > 0
            ? `${label}: ${result.reason}`
            : `${label}: complete`,
        );
        await loadMaintenanceStats();
      } catch (err) {
        logChatArchiveDiagnostic("maintenance failed", {
          action: label,
          project_id,
          chat_path: path,
          thread_id: selectedThreadId,
          archived_chat_rows: archivedRowsCount,
          error: `${err}`,
        });
        setMaintenanceError(`${err}`);
      } finally {
        setMaintenanceBusy(null);
      }
    },
    [
      archivedRowsCount,
      loadMaintenanceStats,
      path,
      project_id,
      selectedThreadId,
    ],
  );

  const setSearchQueryDebounced = useMemo(
    () =>
      debounce((value: string) => {
        setThreadSearchQuery(value);
      }, 300),
    [],
  );

  useEffect(() => {
    return () => {
      setSearchQueryDebounced.cancel();
    };
  }, [setSearchQueryDebounced]);

  useEffect(() => {
    if (!project_id || !path || !selectedThreadId) {
      archivedRowsLogRef.current = null;
      return;
    }
    const next = {
      projectId: project_id,
      path,
      threadId: selectedThreadId,
      archivedRowsCount,
      selectedThreadMessageCount: selectedThreadMessages.length,
    };
    const prev = archivedRowsLogRef.current;
    archivedRowsLogRef.current = next;
    if (prev == null) return;
    if (
      prev.projectId !== project_id ||
      prev.path !== path ||
      prev.threadId !== selectedThreadId
    ) {
      return;
    }
    if (prev.archivedRowsCount !== archivedRowsCount) {
      logChatArchiveDiagnostic("archived row count changed", {
        project_id,
        chat_path: path,
        thread_id: selectedThreadId,
        previous_archived_chat_rows: prev.archivedRowsCount,
        archived_chat_rows: archivedRowsCount,
        delta_archived_chat_rows: archivedRowsCount - prev.archivedRowsCount,
        previous_visible_thread_rows: prev.selectedThreadMessageCount,
        visible_thread_rows: selectedThreadMessages.length,
      });
    }
    if (
      archivedRowsCount > prev.archivedRowsCount &&
      selectedThreadMessages.length < prev.selectedThreadMessageCount
    ) {
      logChatArchiveDiagnostic("possible archive head rewrite observed", {
        project_id,
        chat_path: path,
        thread_id: selectedThreadId,
        previous_archived_chat_rows: prev.archivedRowsCount,
        archived_chat_rows: archivedRowsCount,
        previous_visible_thread_rows: prev.selectedThreadMessageCount,
        visible_thread_rows: selectedThreadMessages.length,
        removed_visible_thread_rows:
          prev.selectedThreadMessageCount - selectedThreadMessages.length,
      });
    }
  }, [
    archivedRowsCount,
    path,
    project_id,
    selectedThreadId,
    selectedThreadMessages.length,
  ]);

  useEffect(() => {
    setThreadSearchCursor(0);
  }, [threadSearchQuery, selectedThreadKey]);

  useEffect(() => {
    setThreadSearchInput("");
    setThreadSearchQuery("");
    setThreadSearchOpen(false);
    setArchivedSearchHits([]);
    setArchivedSearchTotal(0);
    setArchivedSearchError("");
    setArchivedHistoryRows([]);
    setArchivedHistoryError("");
    setArchivedHistoryNextOffset(undefined);
    setArchivedHistoryOpen(false);
    setArchivedLoadError("");
  }, [selectedThreadKey]);

  useEffect(() => {
    if (!matchCount) return;
    if (threadSearchCursor >= matchCount) {
      setThreadSearchCursor(matchCount - 1);
    }
  }, [threadSearchCursor, matchCount]);

  useEffect(() => {
    if (!activeSearchMatchDate) return;
    setThreadSearchJumpToken((n) => n + 1);
  }, [activeSearchMatchDate]);

  useEffect(() => {
    if (!activeSearchMatchDate) return;
    setReaderSearchJump({ date: activeSearchMatchDate, token: Date.now() });
  }, [activeSearchMatchDate, threadSearchJumpToken]);
  // One jump for the reader and its open item's log alike.
  const readerJump = threadSearchOpen ? readerSearchJump : undefined;
  const readerSearchDates = useMemo(
    () =>
      threadSearchOpen && threadSearchMatches.length
        ? new Set(threadSearchMatches)
        : undefined,
    [threadSearchOpen, threadSearchMatches],
  );

  useEffect(() => {
    const query = threadSearchQuery.trim();
    if (
      !threadSearchOpen ||
      !query ||
      !project_id ||
      !path ||
      !selectedThreadId
    ) {
      setArchivedSearchLoading(false);
      setArchivedSearchHits([]);
      setArchivedSearchTotal(0);
      setArchivedSearchError("");
      return;
    }
    let canceled = false;
    setArchivedSearchLoading(true);
    setArchivedSearchError("");
    void (async () => {
      const hubProjects = webapp_client.conat_client?.hub?.projects;
      if (!hubProjects) {
        setArchivedSearchLoading(false);
        setArchivedSearchHits([]);
        setArchivedSearchTotal(0);
        setArchivedSearchError("Conat project API is unavailable.");
        return;
      }
      try {
        const result = await hubProjects.chatStoreSearch({
          project_id,
          chat_path: path,
          query,
          thread_id: selectedThreadId,
          limit: ARCHIVED_SEARCH_LIMIT,
          offset: 0,
        });
        if (canceled) return;
        setArchivedSearchHits(result.hits ?? []);
        setArchivedSearchTotal(
          parseArchivedTotalCount(result, (result.hits ?? []).length),
        );
      } catch (err) {
        if (canceled) return;
        setArchivedSearchHits([]);
        setArchivedSearchTotal(0);
        setArchivedSearchError(`${err}`);
      } finally {
        if (!canceled) {
          setArchivedSearchLoading(false);
        }
      }
    })();
    return () => {
      canceled = true;
    };
  }, [threadSearchOpen, threadSearchQuery, project_id, path, selectedThreadId]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        !shouldOpenThreadSearchShortcut(event, anyOverlayOpen, shortcutEnabled)
      ) {
        return;
      }
      if (!chatPanelOwnsThreadSearchShortcut(panelRef.current, event)) return;
      event.preventDefault();
      setThreadSearchOpen(true);
      setTimeout(() => {
        searchInputRef.current?.focus?.();
      }, 0);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [anyOverlayOpen, shortcutEnabled]);

  const onSearchInputChange = (value: string) => {
    setThreadSearchInput(value);
    if (!value.trim()) {
      setSearchQueryDebounced.cancel();
      setThreadSearchQuery("");
      return;
    }
    setSearchQueryDebounced(value);
  };
  if (!selectedThreadKey) {
    type ModelOption = {
      value: string;
      label: string;
      description?: string;
      reasoning?: CodexReasoningLevel[];
      serviceTiers?: string[];
      default?: boolean;
      disabled?: boolean;
    };
    const update = (patch: Partial<NewThreadSetup>) =>
      onNewThreadSetupChange((current) =>
        applyNewThreadSetupPatch(current, patch),
      );
    const codexModel = newThreadSetup.codexConfig.model ?? DEFAULT_CODEX_MODEL;
    const codexModelOptions: ModelOption[] =
      codexPaymentSource?.source === "subscription"
        ? codexModelOptionsForCatalog(newThreadCodexModelCatalog, codexModel)
        : DEFAULT_CODEX_MODELS.map((model) => ({
            value: model.name,
            label: model.name,
            description: model.description,
            reasoning: model.reasoning,
            serviceTiers: model.serviceTiers?.map(({ id }) => id),
          }));
    const codexReasoningOptions = (
      codexModelOptions.find((model) => model.value === codexModel)
        ?.reasoning ?? []
    ).map((r) => ({
      value: r.id,
      label: r.label,
      description: r.description,
      default: r.default,
    }));
    const stagedCodexDefaults = {
      model: codexModel,
      reasoning: getReasoningForModel({
        models: codexModelOptions,
        modelValue: codexModel,
        desired: newThreadSetup.codexConfig.reasoning,
      }),
      serviceTier: resolveNewThreadCodexServiceTier({
        models: codexModelOptions,
        model: codexModel,
        serviceTier: newThreadSetup.codexConfig.serviceTier,
      }),
      sessionMode:
        normalizeSessionMode(newThreadSetup.codexConfig) ?? defaultSessionMode,
    };
    const codexFastModeSupported =
      codexModelOptions
        .find(({ value }) => value === codexModel)
        ?.serviceTiers?.includes("fast") ??
      codexModelSupportsFastMode(codexModel);
    const exactPaymentSourceOptions =
      getNewThreadPaymentSourceOptions(codexPaymentSource);
    const selectedPaymentSource =
      (newThreadSetup.codexConfig.paymentSource ?? "auto") === "subscription" &&
      codexCredentialId
        ? `subscription:${codexCredentialId}`
        : (newThreadSetup.codexConfig.paymentSource ?? "auto");
    const siteFundedPolicy =
      codexPaymentSource?.source === "site-api-key" &&
      codexPaymentSource.siteFundedCodex?.enabled
        ? codexPaymentSource.siteFundedCodex.policy
        : undefined;
    const stagedCodexMatchesDefault = codexNewChatDefaultsEqual(
      stagedCodexDefaults,
      defaultNewChatCodexDefaults,
    );
    const shouldHideChatType = hideChatTypeSelector;
    const selectAgentMode = (mode: NewThreadAgentMode) => {
      if (mode === "codex") {
        const model =
          codexModelOptions.some(
            ({ value }) => value === newThreadSetup.model,
          ) || isCodexModelName(newThreadSetup.model)
            ? newThreadSetup.model
            : DEFAULT_CODEX_MODEL;
        update({
          agentMode: mode,
          model,
          codexConfig: {
            ...newThreadSetup.codexConfig,
            model,
            sessionMode:
              normalizeSessionMode(newThreadSetup.codexConfig) ??
              defaultSessionMode,
            reasoning: getReasoningForModel({
              models: codexModelOptions,
              modelValue: model,
              desired: newThreadSetup.codexConfig.reasoning,
            }),
            serviceTier: resolveNewThreadCodexServiceTier({
              models: codexModelOptions,
              model,
              serviceTier: newThreadSetup.codexConfig.serviceTier,
            }),
          },
        });
        return;
      }
      update({ agentMode: mode });
    };
    const renderAgentModeChoice = ({
      mode,
      icon,
      title,
      description,
    }: {
      mode: NewThreadAgentMode;
      icon: "robot" | "users";
      title: string;
      description: string;
    }) => {
      const selected = newThreadSetup.agentMode === mode;
      return (
        <Radio.Button
          value={mode}
          style={{
            height: "auto",
            flex: "1 1 220px",
            minWidth: 210,
            padding: "12px 16px",
            textAlign: "left",
            borderColor: selected ? UI_COLORS.primary : UI_COLORS.border,
            background: selected ? UI_COLORS.selected : UI_COLORS.surface,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <Icon
              name={icon}
              style={{
                color: selected ? UI_COLORS.link : UI_COLORS.secondary,
                fontSize: 18,
              }}
            />
            <div>
              <div
                style={{
                  fontWeight: 600,
                  color: selected ? UI_COLORS.link : UI_COLORS.text,
                }}
              >
                {title}
              </div>
              <div
                style={{
                  color: UI_COLORS.secondary,
                  fontSize: 12,
                  lineHeight: 1.3,
                  whiteSpace: "normal",
                }}
              >
                {description}
              </div>
            </div>
          </div>
        </Radio.Button>
      );
    };
    return (
      <div
        ref={panelRef}
        className="smc-vfill"
        style={{
          ...CHAT_LOG_STYLE,
          overflowY: "auto",
          padding: "14px 10px",
        }}
      >
        <div
          style={{
            ...SETUP_CARD_STYLE,
            ...(mobile
              ? { width: "100%", boxSizing: "border-box", padding: 12 }
              : {}),
          }}
        >
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 12,
              marginBottom: 6,
            }}
          >
            <div style={{ fontWeight: 600 }}>New chat setup</div>
          </div>
          <div
            style={{
              color: UI_COLORS.secondary,
              marginBottom: 14,
              fontSize: 13,
            }}
          >
            All fields are optional and can be edited later from settings. Codex
            is selected by default.
          </div>
          {!shouldHideChatType ? (
            <div style={{ margin: "0 auto 16px", maxWidth: 620 }}>
              <div
                style={{
                  textAlign: "center",
                  fontWeight: 600,
                  color: UI_COLORS.text,
                  marginBottom: 8,
                }}
              >
                Who should participate in this chat?
              </div>
              <Radio.Group
                value={newThreadSetup.agentMode}
                onChange={(e) =>
                  selectAgentMode(e.target.value as NewThreadAgentMode)
                }
                optionType="button"
                buttonStyle="solid"
                style={{
                  display: "flex",
                  justifyContent: "center",
                  gap: 12,
                  width: "100%",
                  flexWrap: "wrap",
                }}
              >
                {renderAgentModeChoice({
                  mode: "codex",
                  icon: "robot",
                  title: "AI agent",
                  description: "Start with Codex available in the thread.",
                })}
                {renderAgentModeChoice({
                  mode: "human",
                  icon: "users",
                  title: "Human chat",
                  description: "Only project collaborators participate.",
                })}
              </Radio.Group>
            </div>
          ) : null}
          <div
            style={{
              display: "grid",
              gridTemplateColumns:
                "repeat(auto-fit, minmax(min(220px, 100%), 1fr))",
              gap: 12,
              marginBottom: 12,
            }}
          >
            <div>
              <div style={{ marginBottom: 4, color: UI_COLORS.text }}>
                Title
              </div>
              <Input
                aria-label="Chat title"
                style={{ fontSize: mobile ? 16 : undefined }}
                placeholder="Optional title"
                value={newThreadSetup.title}
                onChange={(e) => update({ title: e.target.value })}
              />
            </div>
            <div>
              <div style={{ marginBottom: 4, color: UI_COLORS.text }}>Icon</div>
              <ChatIconPicker
                value={newThreadSetup.icon}
                onChange={(value) =>
                  update({ icon: value ? String(value) : undefined })
                }
                modalTitle="Select Chat Icon"
                placeholder="Optional icon"
              />
            </div>
            <div>
              <div style={{ marginBottom: 4, color: UI_COLORS.text }}>
                Color
              </div>
              <Space>
                <div
                  style={{
                    width: 22,
                    height: 22,
                    borderRadius: "50%",
                    background: newThreadSetup.color ?? COLORS.GRAY_L,
                    border: `1px solid ${COLORS.GRAY_L}`,
                  }}
                />
                <ColorButton
                  onChange={(value) => update({ color: value })}
                  title="Select chat color"
                />
                <Button
                  size="small"
                  onClick={() => update({ color: undefined })}
                >
                  Clear
                </Button>
              </Space>
            </div>
          </div>
          {newThreadSetup.agentMode === "codex" && (
            <>
              {!lite ? (
                <div style={{ marginBottom: 12 }}>
                  <div style={{ marginBottom: 4, color: UI_COLORS.text }}>
                    Payment source
                  </div>
                  <Select
                    value={selectedPaymentSource}
                    style={{ width: "100%" }}
                    options={exactPaymentSourceOptions}
                    optionRender={(option) =>
                      renderOptionWithDescription({
                        title: `${option.data.label}`,
                        description: option.data.description,
                      })
                    }
                    onChange={(value: string) => {
                      if (value.startsWith("subscription:")) {
                        const credentialId = value.slice(
                          "subscription:".length,
                        );
                        onCodexCredentialIdChange?.(credentialId);
                        update({
                          codexConfig: {
                            ...newThreadSetup.codexConfig,
                            paymentSource: "subscription",
                          },
                        });
                        return;
                      }
                      update({
                        codexConfig: {
                          ...newThreadSetup.codexConfig,
                          paymentSource: value as CodexPaymentSourcePreference,
                        },
                      });
                    }}
                  />
                  {siteFundedPolicy ? (
                    <Alert
                      type="info"
                      showIcon
                      style={{ marginTop: 8 }}
                      title={`Your CoCalc Membership uses ${siteFundedPolicy.model} with ${siteFundedPolicy.reasoning} reasoning.`}
                    />
                  ) : null}
                </div>
              ) : null}
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns:
                    "repeat(auto-fit, minmax(min(220px, 100%), 1fr))",
                  gap: 12,
                  marginBottom: 12,
                }}
              >
                <div>
                  <div
                    style={{
                      alignItems: "center",
                      color: UI_COLORS.text,
                      display: "flex",
                      justifyContent: "space-between",
                      marginBottom: 4,
                    }}
                  >
                    <span>Codex model</span>
                    {codexPaymentSource?.source === "subscription" ? (
                      <Button
                        type="link"
                        size="small"
                        icon={
                          <Icon
                            name="refresh"
                            spin={newThreadCodexModelsLoading}
                          />
                        }
                        disabled={newThreadCodexModelsLoading}
                        onClick={() =>
                          clearCachedCodexModelCatalog({ accountId })
                        }
                      >
                        Refresh models
                      </Button>
                    ) : null}
                  </div>
                  <Select
                    value={codexModel}
                    disabled={siteFundedPolicy != null}
                    loading={newThreadCodexModelsLoading}
                    style={{ width: "100%" }}
                    options={codexModelOptions}
                    optionRender={(option) =>
                      renderOptionWithDescription({
                        title: `${option.data.label}`,
                        description: option.data.description,
                      })
                    }
                    showSearch
                    optionFilterProp="label"
                    onChange={(value) => {
                      const model = String(value);
                      update({
                        model,
                        codexConfig: {
                          ...newThreadSetup.codexConfig,
                          model,
                          reasoning: getReasoningForModel({
                            models: codexModelOptions,
                            modelValue: model,
                            desired: newThreadSetup.codexConfig.reasoning,
                          }),
                          serviceTier: resolveNewThreadCodexServiceTier({
                            models: codexModelOptions,
                            model,
                            serviceTier: newThreadSetup.codexConfig.serviceTier,
                          }),
                        },
                      });
                    }}
                  />
                </div>
                <div>
                  <div style={{ marginBottom: 4, color: UI_COLORS.text }}>
                    Reasoning
                  </div>
                  <Select
                    allowClear
                    disabled={siteFundedPolicy != null}
                    value={newThreadSetup.codexConfig.reasoning}
                    style={{ width: "100%" }}
                    options={codexReasoningOptions}
                    optionRender={(option) =>
                      renderOptionWithDescription({
                        title: `${option.data.label}${
                          option.data.default ? " (default)" : ""
                        }`,
                        description: option.data.description,
                      })
                    }
                    onChange={(value) =>
                      update({
                        codexConfig: {
                          ...newThreadSetup.codexConfig,
                          reasoning: value as CodexReasoningId,
                        },
                      })
                    }
                  />
                </div>
                <div>
                  <div style={{ marginBottom: 4, color: UI_COLORS.text }}>
                    Speed
                  </div>
                  <Select
                    value={stagedCodexDefaults.serviceTier}
                    disabled={siteFundedPolicy != null}
                    style={{ width: "100%" }}
                    options={[
                      { value: "standard", label: "Standard" },
                      {
                        value: "fast",
                        label: "Fast (higher credit usage)",
                        disabled: !codexFastModeSupported,
                      },
                    ]}
                    onChange={(value) =>
                      update({
                        codexConfig: {
                          ...newThreadSetup.codexConfig,
                          serviceTier: value as CodexServiceTier,
                        },
                      })
                    }
                  />
                </div>
                {lite ? (
                  <div>
                    <div style={{ marginBottom: 4, color: UI_COLORS.text }}>
                      Execution mode
                    </div>
                    <Select
                      value={
                        normalizeSessionMode(newThreadSetup.codexConfig) ??
                        defaultSessionMode
                      }
                      style={{ width: "100%" }}
                      options={getCodexNewChatModeOptions()}
                      onChange={(value) =>
                        update({
                          codexConfig: {
                            ...newThreadSetup.codexConfig,
                            sessionMode: value as CodexSessionMode,
                          },
                        })
                      }
                    />
                  </div>
                ) : null}
              </div>
              {!lite ? <CodexFullAccessNotice /> : null}
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 12,
                  marginBottom: 12,
                }}
              >
                <span style={{ color: UI_COLORS.text, fontSize: 13 }}>
                  Save this Codex setup as the default for future new chats.
                </span>
                {stagedCodexMatchesDefault ? (
                  <Button size="small" type="text" disabled>
                    Default for new chats
                  </Button>
                ) : (
                  <Button
                    size="small"
                    onClick={() =>
                      saveCodexNewChatDefaults(stagedCodexDefaults)
                    }
                  >
                    Make default
                  </Button>
                )}
              </div>
            </>
          )}
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 12,
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              {(newThreadSetup.icon || newThreadSetup.color) && (
                <ThreadBadge
                  icon={newThreadSetup.icon}
                  color={newThreadSetup.color}
                  image={newThreadSetup.image}
                  size={20}
                />
              )}
              <span style={{ color: "#666", fontSize: 13 }}>
                {threadsCount === 0
                  ? "No chats yet. Create the chat now, or send a first message below if you want."
                  : "Use these defaults for the next new chat you create or send."}
              </span>
            </div>
            <Space>
              <Button size="small" onClick={onNewChat}>
                Reset
              </Button>
              <Button type="primary" onClick={() => void onCreateThread()}>
                Create chat
              </Button>
            </Space>
          </div>
        </div>
      </div>
    );
  }

  const shouldShowCodexConfig = Boolean(
    !readOnly &&
    selectedThreadId &&
    (selectedThreadMeta?.agent_kind === "acp" ||
      selectedThreadMeta?.acp_config != null ||
      isCodexModelName(`${selectedThreadMeta?.agent_model ?? ""}`) ||
      actions?.getCodexConfig?.(selectedThreadId) != null),
  );
  const showCodexConfig = shouldShowCodexConfig && !codexConfigInComposer;
  const showTopControls =
    !hideTopControls &&
    (showCodexConfig || allowSidebarToggle || topRightControlsPrefix != null);
  const selectedThreadForLog = selectedThreadKey ?? undefined;
  const threadMeta =
    selectedThread && "displayLabel" in selectedThread
      ? selectedThread
      : undefined;
  const compactThreadLabel = threadMeta?.displayLabel ?? selectedThread?.label;
  const compactThreadIcon = threadMeta?.threadIcon;
  const compactThreadImage = threadMeta?.threadImage;
  const compactThreadHasAppearance = threadMeta?.hasCustomAppearance ?? false;
  const compactThreadThemeLineColor =
    threadMeta?.threadColor ?? threadMeta?.threadAccentColor;
  const {
    badgeColor: compactThreadBadgeColor,
    badgeSize: compactThreadBadgeSize,
  } = resolveCompactThreadBadgeAppearance({
    thread: threadMeta,
    acpState,
    activityNow: Date.now(),
  });
  const threadImagePreview = showThreadImagePreview
    ? compactThreadImage?.trim()
    : undefined;
  // Controls rendered elsewhere (portal) need no space above the log.
  const reserveToolbarSpace =
    !embeddingOptions.agentWorkspace &&
    !mobile &&
    showTopControls &&
    topRightControlsPortal === undefined;
  const runningStatusTop = reserveToolbarSpace ? 52 : 8;
  // The running turn's status and Interrupt: above the log, or in the
  // reader's toolbar, where its place is kept so nothing moves.
  const runningStatus =
    selectedRunningCodexMessage != null && selectedRunningCodexDate != null
      ? (inline: boolean) => (
          <AgentMessageStatus
            show={true}
            inline={inline}
            generating={true}
            durationLabel=""
            startedAtMs={selectedRunningAcpStartedAtMs}
            fontSize={fontSize}
            project_id={project_id}
            path={path}
            activityBasePath={threadWorkingDirectory}
            date={selectedRunningCodexDate}
            logRefs={{
              store: selectedRunningLogStore,
              key: selectedRunningLogKey,
              subject: selectedRunningLogSubject,
              liveStream: selectedRunningLiveLogStream,
            }}
            activityContext={{
              actions,
              message: selectedRunningCodexMessage,
              messages,
              threadRootMs: selectedRunningThreadRootMs,
              threadId: selectedRunningThreadId,
              project_id,
              path,
            }}
            activityLiveStatus={selectedRunningCodexActivity.liveStatus}
            usageWarning={selectedRunningCodexActivity.usageWarning}
            lastActivityAtMs={selectedRunningCodexActivity.lastActivityAtMs}
            phase={selectedRunningCodexActivity.phase}
            activeDescendantThreadIds={
              selectedRunningCodexActivity.activeDescendantThreadIds
            }
            openDrawerToken={
              activityJumpDate === `${selectedRunningCodexDate}`
                ? activityJumpToken
                : undefined
            }
            focusAttentionId={
              activityJumpDate === `${selectedRunningCodexDate}`
                ? activityJumpAttentionId
                : undefined
            }
            interruptRequested={interruptRequested}
            onInterrupt={handleInterruptSelectedRunningTurn}
          />
        )
      : undefined;
  const contentTopInset =
    (reserveToolbarSpace ? 44 : 0) +
    (selectedRunningCodexMessage && !readerStatusSlot ? 56 : 0);
  const compactTopRightButtonStyle = compactTopRightControls
    ? { minWidth: 24, height: 22, padding: "0 4px" }
    : undefined;
  const showGitTopRightButton = Boolean(
    !readOnly &&
    onOpenGitBrowser != null &&
    showGitBrowserButton &&
    selectedThreadKey,
  );
  const renderTopRightControls = () => (
    <div
      style={{
        ...(topRightControlsPortal === undefined
          ? {
              position: "absolute" as const,
              top: 8,
              right: threadImagePreview ? 116 : 12,
              zIndex: 20,
            }
          : undefined),
        display: "inline-flex",
        ...(mobile
          ? {
              position: "static",
              width: "100%",
              flexDirection: "column",
              alignItems: "flex-start",
              flexWrap: "wrap",
              height: "auto",
              marginTop: 12,
              padding: 8,
            }
          : {}),
        alignItems: "center",
        gap: compactTopRightControls ? 4 : 6,
        ...(compactTopRightControls && !mobile
          ? {
              height: 28,
              padding: "0 7px",
              border: `1px solid ${UI_COLORS.border}`,
              borderRadius: 7,
              background: UI_COLORS.surface,
              boxShadow: `0 1px 4px ${UI_COLORS.shadow}`,
              whiteSpace: "nowrap" as const,
            }
          : undefined),
      }}
    >
      {topRightControlsPrefix}
      {mobile && (
        <>
          <ThreadAnchorButton
            actions={actions}
            threadKey={selectedThreadId}
            label={compactThreadLabel ?? "Chat"}
          />
          <ThreadResolveButton actions={actions} threadKey={selectedThreadId} />
        </>
      )}
      {showGitTopRightButton ? (
        <Tooltip title="Open git browser">
          <Button
            size="small"
            type={compactTopRightControls ? "text" : "default"}
            aria-label="Open git browser"
            onClick={() => {
              if (!selectedThreadKey) {
                return;
              }
              onOpenGitBrowser?.({ threadKey: selectedThreadKey });
              onMobileToolsAction?.();
            }}
            icon={<Icon name="git" />}
            style={compactTopRightButtonStyle}
          >
            {compactTopRightControls ? null : "Git"}
          </Button>
        </Tooltip>
      ) : null}
      <ArtifactBrowserButton
        actions={actions}
        threadId={selectedThreadId}
        compact={compactTopRightControls && !mobile}
      />
      {onReaderModeChange && selectedThreadId ? (
        <Tooltip
          title={
            readerMode
              ? "Back to the chat log"
              : "Read this thread as an inbox: unread items in bold, j/k to move, y to archive"
          }
        >
          <Button
            size="small"
            type={
              readerMode
                ? "primary"
                : compactTopRightControls
                  ? "text"
                  : "default"
            }
            aria-label="Reader"
            aria-pressed={readerMode}
            onClick={() => {
              onMobileToolsAction?.();
              onReaderModeChange(!readerMode);
            }}
            icon={<Icon name="mail" />}
            style={compactTopRightButtonStyle}
          >
            {compactTopRightControls ? null : "Reader"}
          </Button>
        </Tooltip>
      ) : null}
      <Tooltip title="Search thread (Ctrl/Cmd+F)">
        <Button
          size="small"
          type={compactTopRightControls ? "text" : "default"}
          aria-label="Search thread"
          onClick={() => {
            onMobileToolsAction?.();
            setThreadSearchOpen((open) => {
              const next = !open;
              if (next) {
                setTimeout(() => searchInputRef.current?.focus?.(), 0);
              }
              return next;
            });
          }}
          icon={<Icon name="search" />}
          style={compactTopRightButtonStyle}
        >
          {compactTopRightControls ? null : "Search"}
        </Button>
      </Tooltip>
    </div>
  );
  const topRightControls = (
    <ThreadPanelToolbar
      showInline={showTopControls}
      portal={topRightControlsPortal}
      render={renderTopRightControls}
    />
  );

  return (
    <div
      ref={panelRef}
      className="smc-vfill"
      style={{
        ...CHAT_LOG_STYLE,
        position: "relative",
        display: "flex",
        flexDirection: "column",
      }}
    >
      {showTopControls && !mobile && (
        <div style={{ position: "absolute", top: 8, left: 8, zIndex: 10 }}>
          <Space size={6}>
            {allowSidebarToggle ? (
              <Tooltip
                title={
                  sidebarHidden ? "Show chats sidebar" : "Hide chats sidebar"
                }
              >
                <Button
                  size="small"
                  type="text"
                  aria-label={
                    sidebarHidden ? "Show chats sidebar" : "Hide chats sidebar"
                  }
                  icon={
                    <Icon
                      name={sidebarHidden ? "chevron-right" : "chevron-left"}
                    />
                  }
                  onClick={onToggleSidebar}
                />
              </Tooltip>
            ) : null}
            {showCodexConfig ? (
              <CodexConfigButton
                threadKey={selectedThreadKey}
                chatPath={path ?? ""}
                projectId={project_id}
                actions={actions}
                threadConfig={selectedThreadMeta?.acp_config ?? null}
                paymentSource={codexPaymentSource}
                paymentSourceLoading={codexPaymentSourceLoading}
                refreshPaymentSource={refreshCodexPaymentSource}
                turnRunning={selectedRunningCodexMessage != null}
              />
            ) : null}
          </Space>
        </div>
      )}
      {!readOnly && runningStatus && !readerStatusSlot ? (
        <div
          style={{
            position: "absolute",
            top: runningStatusTop,
            left: 8,
            right: threadImagePreview ? 112 : 8,
            zIndex: 10,
            pointerEvents: "none",
          }}
        >
          <div style={{ pointerEvents: "auto" }}>{runningStatus(false)}</div>
        </div>
      ) : null}
      {threadImagePreview ? (
        <div
          style={{
            position: "absolute",
            top: 8,
            right: 16,
            zIndex: 10,
            borderRadius: 10,
            overflow: "hidden",
            border: `1px solid ${UI_COLORS.border}`,
            background: UI_COLORS.surface,
            boxShadow: `0 1px 8px ${UI_COLORS.shadow}`,
          }}
        >
          <img
            src={threadImagePreview}
            alt="Chat attachment"
            style={{
              width: 84,
              height: 84,
              objectFit: "cover",
              display: "block",
            }}
          />
        </div>
      ) : null}
      {variant === "compact" &&
        !hideCompactThreadHeader &&
        compactThreadLabel && (
          <div
            style={{
              padding: "8px 12px",
              borderBottom: `1px solid ${UI_COLORS.border}`,
              background: UI_COLORS.surface,
              color: UI_COLORS.text,
              fontWeight: 600,
              fontSize: "12px",
              letterSpacing: "0.02em",
              textTransform: "uppercase",
              display: "flex",
              alignItems: "center",
              gap: "8px",
              borderLeft: compactThreadThemeLineColor
                ? `3px solid ${compactThreadThemeLineColor}`
                : undefined,
              paddingLeft: compactThreadThemeLineColor ? 10 : 12,
            }}
          >
            {compactThreadHasAppearance && (
              <ThreadBadge
                icon={compactThreadIcon}
                color={compactThreadBadgeColor}
                accentColor={threadMeta?.threadAccentColor}
                image={compactThreadImage}
                size={compactThreadBadgeSize}
              />
            )}
            <ThreadAnchorButton
              actions={actions}
              threadKey={selectedThreadId}
              label={compactThreadLabel}
            />
            <ThreadResolveButton
              actions={actions}
              threadKey={selectedThreadId}
            />
          </div>
        )}
      {topRightControls}
      {threadSearchOpen ? (
        <div
          style={{
            position: "absolute",
            top: mobile ? 0 : 44,
            maxWidth: "calc(100% - 24px)",
            right: threadImagePreview ? 116 : 12,
            zIndex: 21,
            padding: "10px",
            display: "flex",
            flexDirection: "column",
            alignItems: "stretch",
            gap: 8,
            background: UI_COLORS.surface,
            border: `1px solid ${UI_COLORS.border}`,
            borderRadius: 8,
            boxShadow: "0 2px 10px rgba(0,0,0,0.12)",
            width: "min(90vw, 350px)",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <Input
              ref={searchInputRef}
              size="small"
              allowClear
              aria-label="Find in this thread"
              placeholder={
                selectedThreadId
                  ? "Find in this thread"
                  : "Select a thread to search"
              }
              value={threadSearchInput}
              onChange={(e) => onSearchInputChange(e.target.value)}
              onPressEnter={() => {
                if (!matchCount) return;
                setThreadSearchCursor((n) => n + 1);
              }}
              style={{
                flex: 1,
                minWidth: 0,
                fontSize: mobile ? 16 : undefined,
              }}
              disabled={!selectedThreadId}
            />
            <Button
              size="small"
              type="text"
              aria-label="Close thread search"
              onClick={() => setThreadSearchOpen(false)}
            >
              ×
            </Button>
          </div>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              flexWrap: "wrap",
            }}
          >
            <div
              style={{ display: "inline-flex", gap: 8, whiteSpace: "nowrap" }}
            >
              <Button
                size="small"
                disabled={!selectedThreadId || !matchCount}
                onClick={() => setThreadSearchCursor((n) => n - 1)}
              >
                Prev
              </Button>
              <Button
                size="small"
                disabled={!selectedThreadId || !matchCount}
                onClick={() => setThreadSearchCursor((n) => n + 1)}
              >
                Next
              </Button>
            </div>
            <Button
              size="small"
              disabled={!selectedThreadId || !project_id || !path}
              onClick={() => {
                setThreadSearchOpen(false);
                if (embeddingOptions.agentWorkspace)
                  embeddingOptions.onSearchAll?.();
                else actions.frameTreeActions?.show_search();
              }}
            >
              {embeddingOptions.agentWorkspace
                ? "Search all agents"
                : "Search all threads"}
            </Button>
          </div>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 10,
              flexWrap: "wrap",
              color: UI_COLORS.secondary,
              fontSize: 12,
              borderTop: `1px solid ${UI_COLORS.border}`,
              paddingTop: 6,
            }}
          >
            <span>
              {!selectedThreadId
                ? "Select a thread to search"
                : matchCount
                  ? `Loaded: ${matchCount} hits (${normalizedCursor + 1}/${matchCount})`
                  : "Loaded: 0 hits"}
            </span>
            {selectedThreadId && threadSearchQuery.trim().length > 0 ? (
              <span>
                {archivedSearchLoading
                  ? "Stored on backend: searching..."
                  : archivedSearchError
                    ? "Stored on backend: error"
                    : `Stored on backend: ${archivedSearchTotal} hits (${Math.min(
                        ARCHIVED_INLINE_PREVIEW_LIMIT,
                        archivedMatchCount,
                      )} shown)`}
              </span>
            ) : null}
          </div>
          {selectedThreadId && threadSearchResults.length > 0 ? (
            <section
              aria-label="Matching messages"
              style={{
                maxHeight: 190,
                overflowY: "auto",
                borderTop: `1px solid ${UI_COLORS.border}`,
                paddingTop: 4,
              }}
            >
              {threadSearchResults.map((result, index) => (
                <Button
                  key={result.date}
                  type="text"
                  aria-label={`Open matching message ${index + 1}`}
                  onClick={() => {
                    setThreadSearchCursor(index);
                    setThreadSearchJumpToken((n) => n + 1);
                    actions.setFragment(result.date);
                  }}
                  style={{
                    display: "block",
                    height: "auto",
                    minHeight: 30,
                    padding: "5px 7px",
                    textAlign: "left",
                    whiteSpace: "normal",
                    width: "100%",
                    background:
                      index === normalizedCursor
                        ? UI_COLORS.selected
                        : undefined,
                    color: UI_COLORS.text,
                  }}
                >
                  {result.excerpt || "(empty message)"}
                  <SearchHitTime date={Number(result.date)} />
                </Button>
              ))}
            </section>
          ) : null}
          {selectedThreadId && threadSearchQuery.trim().length > 0 ? (
            <div
              style={{
                width: "100%",
                maxHeight: 160,
                overflowY: "auto",
                borderTop: "1px solid #e6e6e6",
                paddingTop: 6,
                color: "#555",
                fontSize: 12,
              }}
            >
              {archivedSearchLoading ? (
                <div>Searching backend-stored history…</div>
              ) : archivedSearchError ? (
                <div style={{ color: "#b71c1c" }}>{archivedSearchError}</div>
              ) : archivedSearchHits.length === 0 ? (
                <div>No matches in backend-stored history.</div>
              ) : (
                archivedSearchHits
                  .slice(0, ARCHIVED_INLINE_PREVIEW_LIMIT)
                  .map((hit) => {
                    const text = (hit.snippet ?? hit.excerpt ?? "")
                      .replace(/<[^>]*>/g, " ")
                      .replace(/\s+/g, " ")
                      .trim();
                    return (
                      <div
                        key={`${hit.segment_id}:${hit.row_id}`}
                        style={{
                          marginBottom: 6,
                          lineHeight: "16px",
                          cursor:
                            typeof hit.date_ms === "number"
                              ? "pointer"
                              : "default",
                        }}
                        onClick={() => {
                          void openArchivedSearchHit(hit);
                        }}
                      >
                        <div style={{ fontSize: 11, color: "#888" }}>
                          <SearchHitTime date={Number(hit.date_ms)} />
                        </div>
                        <div>{text || "(no preview)"}</div>
                      </div>
                    );
                  })
              )}
            </div>
          ) : null}
        </div>
      ) : null}
      <Modal
        title="Older thread history (stored on backend)"
        open={archivedHistoryOpen}
        width={680}
        onCancel={() => setArchivedHistoryOpen(false)}
        footer={[
          <Button key="close" onClick={() => setArchivedHistoryOpen(false)}>
            Close
          </Button>,
          <Button
            key="more"
            onClick={() => {
              if (archivedHistoryNextOffset == null) return;
              void loadArchivedHistory(archivedHistoryNextOffset, true);
            }}
            disabled={
              archivedHistoryLoading || archivedHistoryNextOffset == null
            }
          >
            Load more
          </Button>,
        ]}
      >
        <div style={{ maxHeight: "60vh", overflowY: "auto" }}>
          {archivedHistoryLoading && archivedHistoryRows.length === 0 ? (
            <div style={{ color: "#666" }}>Loading backend history…</div>
          ) : archivedHistoryError ? (
            <div style={{ color: "#b71c1c" }}>{archivedHistoryError}</div>
          ) : archivedHistoryRows.length === 0 ? (
            <div style={{ color: "#666" }}>
              No backend-stored rows for this thread.
            </div>
          ) : (
            archivedHistoryRows.map((row) => {
              const when =
                typeof row.date_ms === "number"
                  ? new Date(row.date_ms).toLocaleString()
                  : "(unknown time)";
              const text = (row.excerpt ?? "")
                .replace(/<[^>]*>/g, " ")
                .replace(/\s+/g, " ")
                .trim();
              return (
                <div
                  key={`${row.segment_id}:${row.row_id}`}
                  style={{
                    borderBottom: "1px solid #f0f0f0",
                    padding: "8px 0",
                    fontSize: 12,
                  }}
                >
                  <div style={{ color: "#888", marginBottom: 2 }}>{when}</div>
                  <div style={{ color: "#333" }}>{text || "(no preview)"}</div>
                </div>
              );
            })
          )}
        </div>
      </Modal>
      <Modal
        title={
          <Space size={8}>
            <span>Chat Store Maintenance</span>
            <Popover
              trigger={["hover", "click"]}
              placement="bottomLeft"
              content={
                <div style={{ maxWidth: 520, fontSize: 12, lineHeight: 1.5 }}>
                  <div style={{ marginBottom: 8 }}>
                    <b>Storage model</b>: recent messages stay in this chat file
                    (the realtime head), while older messages are stored in the
                    backend SQLite chat store for scalability.
                  </div>
                  <div style={{ marginBottom: 8 }}>
                    <b>Head</b> stats are what remains in the chat file right
                    now.
                    <b> Stored</b> stats are historical rows kept in backend
                    storage.
                  </div>
                  <div style={{ marginBottom: 4 }}>
                    <b>Actions</b>:
                  </div>
                  <div>Refresh Stats: reload current counts/bytes.</div>
                  <div>
                    Rotate Now: move older head rows into backend storage.
                  </div>
                  <div>
                    Vacuum: compact the SQLite file and reclaim disk space.
                  </div>
                  <div>
                    Delete This Chat (Stored): delete backend-stored rows for
                    the selected chat thread only.
                  </div>
                  <div>
                    Delete Older Than N Days: delete backend-stored rows older
                    than a cutoff date.
                  </div>
                  <div>
                    Delete All Stored Rows: delete all backend-stored rows for
                    this chat file.
                  </div>
                  <div style={{ marginTop: 8 }}>
                    These actions only affect backend-stored rows; they do not
                    edit currently loaded head messages in the chat file.
                  </div>
                </div>
              }
            >
              <Button
                size="small"
                shape="circle"
                style={{ width: 20, minWidth: 20 }}
              >
                ?
              </Button>
            </Popover>
          </Space>
        }
        open={maintenanceOpen}
        width={700}
        onCancel={() => setMaintenanceOpen(false)}
        footer={[
          <Button key="close" onClick={() => setMaintenanceOpen(false)}>
            Close
          </Button>,
        ]}
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <div
            style={{
              display: "flex",
              flexWrap: "wrap",
              gap: 16,
              color: "#444",
              fontSize: 13,
            }}
          >
            <span>Head rows: {maintenanceStats?.head_rows ?? "?"}</span>
            <span>
              Head chat rows: {maintenanceStats?.head_chat_rows ?? "?"}
            </span>
            <span>Head bytes: {formatBytes(maintenanceStats?.head_bytes)}</span>
            <span>Stored rows: {maintenanceStats?.archived_rows ?? "?"}</span>
            <span>
              Stored bytes: {formatBytes(maintenanceStats?.archived_bytes)}
            </span>
            <span>Segments: {maintenanceStats?.segments ?? "?"}</span>
            {maintenanceStats?.pending_rotate_status ? (
              <span>
                Pending rotate: {maintenanceStats.pending_rotate_status}
              </span>
            ) : null}
          </div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
            <Button
              size="small"
              loading={maintenanceLoading}
              disabled={maintenanceBusy != null}
              onClick={() => {
                void loadMaintenanceStats();
              }}
            >
              Refresh Stats
            </Button>
            <Button
              size="small"
              loading={maintenanceBusy === "Rotate now"}
              disabled={!project_id || !path || maintenanceBusy != null}
              onClick={() => {
                const hubProjects = webapp_client.conat_client?.hub?.projects;
                if (!hubProjects) return;
                void runMaintenanceAction("Rotate now", () =>
                  hubProjects.chatStoreRotate({
                    project_id: project_id!,
                    chat_path: path!,
                    force: true,
                    require_idle: false,
                  }),
                );
              }}
            >
              Rotate Now
            </Button>
            <Button
              size="small"
              loading={maintenanceBusy === "Vacuum"}
              disabled={!project_id || !path || maintenanceBusy != null}
              onClick={() => {
                const hubProjects = webapp_client.conat_client?.hub?.projects;
                if (!hubProjects) return;
                void runMaintenanceAction("Vacuum", () =>
                  hubProjects.chatStoreVacuum({
                    project_id: project_id!,
                    chat_path: path!,
                  }),
                );
              }}
            >
              Vacuum
            </Button>
            <Popconfirm
              title="Delete stored rows for the current chat?"
              description="This deletes backend-stored rows for the selected chat only."
              okText="Delete"
              okButtonProps={{ danger: true }}
              disabled={
                !project_id ||
                !path ||
                !selectedThreadId ||
                maintenanceBusy != null
              }
              onConfirm={() => {
                const hubProjects = webapp_client.conat_client?.hub?.projects;
                if (!hubProjects || !selectedThreadId) return;
                void runMaintenanceAction("Delete Thread Scope", () =>
                  hubProjects.chatStoreDelete({
                    project_id: project_id!,
                    chat_path: path!,
                    scope: "thread",
                    thread_id: selectedThreadId,
                  }),
                );
              }}
            >
              <Button
                size="small"
                danger
                loading={maintenanceBusy === "Delete Thread Scope"}
                disabled={
                  !project_id ||
                  !path ||
                  !selectedThreadId ||
                  maintenanceBusy != null
                }
              >
                Delete This Chat (Stored)
              </Button>
            </Popconfirm>
          </div>
          <div
            style={{
              display: "flex",
              flexWrap: "wrap",
              gap: 8,
              alignItems: "center",
            }}
          >
            <Input
              size="small"
              value={maintenanceDeleteDays}
              onChange={(e) => setMaintenanceDeleteDays(e.target.value)}
              style={{ width: 120 }}
              placeholder="Days"
            />
            <Popconfirm
              title="Delete older stored rows?"
              description={`Delete backend-stored rows older than ${maintenanceDeleteDaysInteger} days.`}
              okText="Delete"
              okButtonProps={{ danger: true }}
              open={deleteOlderConfirmOpen}
              disabled={!project_id || !path || maintenanceBusy != null}
              onOpenChange={(open) => {
                if (!open) {
                  setDeleteOlderConfirmOpen(false);
                  return;
                }
                if (
                  !Number.isFinite(maintenanceDeleteDaysNumber) ||
                  maintenanceDeleteDaysNumber <= 0
                ) {
                  setMaintenanceError(
                    "Delete older: days must be a positive number.",
                  );
                  return;
                }
                setMaintenanceError("");
                setDeleteOlderConfirmOpen(true);
              }}
              onConfirm={() => {
                setDeleteOlderConfirmOpen(false);
                const hubProjects = webapp_client.conat_client?.hub?.projects;
                if (!hubProjects) return;
                const before_date_ms =
                  Date.now() -
                  maintenanceDeleteDaysInteger * 24 * 60 * 60 * 1000;
                void runMaintenanceAction("Delete Older Scope", () =>
                  hubProjects.chatStoreDelete({
                    project_id: project_id!,
                    chat_path: path!,
                    scope: "before_date",
                    before_date_ms,
                  }),
                );
              }}
            >
              <Button
                size="small"
                danger
                loading={maintenanceBusy === "Delete Older Scope"}
                disabled={!project_id || !path || maintenanceBusy != null}
              >
                Delete Older Than N Days
              </Button>
            </Popconfirm>
            <Popconfirm
              title="Delete all stored rows for this chat file?"
              description="This deletes every backend-stored row for the current chat file."
              okText="Delete All"
              okButtonProps={{ danger: true }}
              disabled={!project_id || !path || maintenanceBusy != null}
              onConfirm={() => {
                const hubProjects = webapp_client.conat_client?.hub?.projects;
                if (!hubProjects) return;
                void runMaintenanceAction("Delete All Stored", () =>
                  hubProjects.chatStoreDelete({
                    project_id: project_id!,
                    chat_path: path!,
                    scope: "chat",
                  }),
                );
              }}
            >
              <Button
                size="small"
                danger
                loading={maintenanceBusy === "Delete All Stored"}
                disabled={!project_id || !path || maintenanceBusy != null}
              >
                Delete All Stored Rows
              </Button>
            </Popconfirm>
          </div>
          {maintenanceStatus ? (
            <div style={{ color: "#1b5e20", fontSize: 12 }}>
              {maintenanceStatus}
            </div>
          ) : null}
          {maintenanceError ? (
            <div style={{ color: "#b71c1c", fontSize: 12 }}>
              {maintenanceError}
            </div>
          ) : null}
        </div>
      </Modal>
      <div
        style={{
          display: "flex",
          flexDirection: "column",
          flex: "1 1 0",
          minHeight: 0,
          paddingTop: contentTopInset,
          position: "relative",
        }}
      >
        {showArchivedBanner ? (
          <div
            style={{
              margin: "8px 12px 0 12px",
              padding: "8px 10px",
              border: `1px solid ${UI_COLORS.warning}`,
              background: UI_COLORS.warningBg,
              borderRadius: 8,
              color: UI_COLORS.warning,
              fontSize: 12,
              display: "flex",
              alignItems: "center",
              gap: 6,
              zIndex: 1,
            }}
          >
            <span
              style={{ display: "inline-flex", alignItems: "center", gap: 6 }}
            >
              {archivedRowsCount.toLocaleString()} older message
              {archivedRowsCount === 1 ? "" : "s"} stored on backend
              {archivedLoadedOffset > 0 ? (
                <> ({archivedLoadedOffset.toLocaleString()} loaded)</>
              ) : (
                "."
              )}
              <Button
                size="small"
                type="link"
                style={{ padding: 0, height: "auto" }}
                onClick={() => {
                  void loadArchivedIntoThread();
                }}
                disabled={archivedLoadInProgress || archivedLoadDone}
              >
                {archivedLoadInProgress
                  ? "Loading..."
                  : archivedLoadDone
                    ? "All loaded"
                    : "Load more"}
              </Button>
              <Button
                size="small"
                type="link"
                style={{ padding: 0, height: "auto" }}
                onClick={() => {
                  void loadArchivedIntoThread("all");
                }}
                disabled={archivedLoadInProgress || archivedLoadDone}
              >
                {archivedLoadInProgress && archivedLoadMode === "all"
                  ? "Loading all..."
                  : "Load all"}
              </Button>
              <Button
                size="small"
                type="link"
                style={{ padding: 0, height: "auto" }}
                onClick={() => {
                  setArchivedHistoryOpen(true);
                  void loadArchivedHistory(0, false);
                }}
              >
                Preview
              </Button>
            </span>
          </div>
        ) : null}
        {selectedThreadId && archivedLoadError ? (
          <div
            style={{
              margin: "6px 12px 0 12px",
              color: "#b71c1c",
              fontSize: 12,
            }}
          >
            {archivedLoadError}
          </div>
        ) : null}
        {showReader ? (
          <ChatReaderView
            readerScope={readerScope}
            actions={actions}
            threadId={selectedThreadId}
            messages={readerMessages}
            accountId={accountId}
            readStateVersion={readStateVersion}
            fontSize={fontSize}
            narrow={mobile || variant === "compact"}
            autoFocus={readerAutoFocus}
            projectId={project_id}
            path={path}
            readOnly={readOnly}
            isVisible={isVisible}
            acpState={acpState}
            runningStatus={
              !readOnly && readerStatusSlot && runningStatus
                ? runningStatus(true)
                : undefined
            }
            searchJump={readerJump}
            searchDates={readerSearchDates}
            isItemWorking={(item: ReaderItem) =>
              readerItemWorking(item, readerRunningMessage)
            }
            itemInfo={(item: ReaderItem) => {
              const meta = itemTurnMeta(item);
              return {
                subject: itemSubject(item, meta),
                priority: itemPriority(
                  item,
                  meta,
                  (readerAttention.get(item.id) ?? []).some(isOpenAttention),
                ),
              };
            }}
            itemBadges={(item: ReaderItem) => (
              <ReaderItemBadges
                working={readerItemWorking(item, readerRunningMessage)}
                waitsFor={readerItemWaitsFor(
                  readerAttention.get(item.id) ?? [],
                )}
              />
            )}
            renderItem={(item: ReaderItem) => (
              <ChatLog
                actions={actions}
                project_id={project_id ?? ""}
                path={path ?? ""}
                messages={messages}
                threadIndex={readerItemThreadIndex(
                  selectedThreadForLog ?? selectedThreadId,
                  item,
                )}
                docVersion={docVersion}
                acpState={acpState}
                scrollCacheId={`${scrollCacheId ?? `${project_id}${path}`}:reader:${item.id}`}
                isVisible={isVisible}
                mode={variant === "compact" ? "sidechat" : "standalone"}
                fontSize={fontSize}
                selectedThread={selectedThreadForLog ?? selectedThreadId}
                onOpenGitBrowser={readOnly ? undefined : onOpenGitBrowser}
                // Answered in the panel beside the chat.
                attentionRecords={NO_ATTENTION}
                readOnly={readOnly}
                // The search's current hit (also one opened from the
                // backend's results), scrolled to and highlighted.
                selectedDate={readerJump?.date}
                searchJumpDate={readerJump?.date}
                searchJumpToken={readerJump?.token}
                searchQuery={threadSearchHighlightQuery}
                // The panel shows the running turn's status already, as for
                // the log.
                suppressInlineCodexStatusDate={
                  selectedRunningCodexDate != null
                    ? `${selectedRunningCodexDate}`
                    : undefined
                }
              />
            )}
          />
        ) : (
          <ChatLog
            actions={actions}
            project_id={project_id ?? ""}
            path={path ?? ""}
            messages={messages}
            threadIndex={threadIndex}
            docVersion={docVersion}
            acpState={acpState}
            scrollToBottomRef={scrollToBottomRef}
            scrollCacheId={scrollCacheId}
            isVisible={isVisible}
            mode={variant === "compact" ? "sidechat" : "standalone"}
            fontSize={fontSize}
            selectedThread={selectedThreadForLog}
            scrollToIndex={scrollToIndex}
            scrollToDate={scrollToDate}
            selectedDate={activeSearchMatchDate ?? fragmentId ?? undefined}
            searchJumpDate={activeSearchMatchDate}
            searchJumpToken={threadSearchJumpToken}
            searchQuery={threadSearchHighlightQuery}
            onAtTopStateChange={setThreadNearTop}
            activityJumpDate={activityJumpDate}
            activityJumpToken={activityJumpToken}
            activityJumpAttentionId={activityJumpAttentionId}
            onOpenGitBrowser={readOnly ? undefined : onOpenGitBrowser}
            showTurnOutputRef={showTurnOutputRef}
            suppressInlineCodexStatusDate={
              selectedRunningCodexDate != null
                ? `${selectedRunningCodexDate}`
                : undefined
            }
            // Answered in the panel beside the chat.
            attentionRecords={NO_ATTENTION}
            readOnly={readOnly}
          />
        )}
        {!readOnly && selectedThreadId ? (
          <>
            <span ref={attentionButtonRef}>
              {attentionPanelOpen ? null : (
                <AttentionPanelButton
                  open={openAttention}
                  failed={failedAttention}
                  onOpen={() => {
                    setAttentionPanelOpen(true);
                    setAttentionFocus((current) => ({
                      token: current.token + 1,
                    }));
                  }}
                />
              )}
            </span>
            {(() => {
              const panel = (
                <AttentionPanel
                  key={selectedThreadKey ?? ""}
                  records={attentionRecords}
                  projected={projectedAttention}
                  open={attentionPanelOpen}
                  onClose={closeAttentionPanel}
                  // Below the chat's toolbar, which sits over the content's top.
                  top={contentTopInset}
                  focusAttentionId={attentionFocus.id}
                  focusToken={attentionFocus.token}
                />
              );
              // Over the composer too, when the chat gives it a place.
              return attentionPanelHost
                ? createPortal(panel, attentionPanelHost)
                : panel;
            })()}
          </>
        ) : null}
      </div>
      {/* The reader's toolbar shows the running turn's status itself. */}
      {!readOnly &&
      !showReader &&
      selectedRunningCodexMessage != null &&
      selectedRunningCodexDate != null ? (
        <RunningTurnLine
          key={selectedRunningCodexDate}
          date={selectedRunningCodexDate}
          startedAtMs={selectedRunningAcpStartedAtMs}
          lastActivityAtMs={selectedRunningCodexActivity.lastActivityAtMs}
          phase={selectedRunningCodexActivity.phase}
          waitsFor={runningTurnWaitsFor(
            attentionRecords,
            selectedRunningCodexDate,
          )}
          liveStatus={selectedRunningCodexActivity.liveStatus}
          onShowAnswer={
            selectedRunningMessageId
              ? () => showTurnOutputRef.current?.(selectedRunningMessageId)
              : undefined
          }
        />
      ) : null}
    </div>
  );
}

function parseArchivedTotalCount(
  response: { total_hits?: unknown; total?: unknown } | undefined,
  fallback: number,
): number {
  const totalHits = Number(response?.total_hits);
  if (Number.isFinite(totalHits) && totalHits >= 0)
    return Math.floor(totalHits);
  const legacyTotal = Number(response?.total);
  if (Number.isFinite(legacyTotal) && legacyTotal >= 0) {
    return Math.floor(legacyTotal);
  }
  return fallback;
}

function formatBytes(value: unknown): string {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return "?";
  return humanSize(n, { binary: true });
}

export function getReasoningForModel({
  models,
  modelValue,
  desired,
}: {
  models?: readonly {
    value: string;
    reasoning?: CodexReasoningLevel[];
  }[];
  modelValue?: string;
  desired?: CodexReasoningId;
}): CodexReasoningId | undefined {
  const availableModels =
    models ??
    DEFAULT_CODEX_MODELS.map(({ name: value, reasoning }) => ({
      value,
      reasoning,
    }));
  const model =
    availableModels.find(({ value }) => value === modelValue) ??
    availableModels[0];
  const options = model?.reasoning ?? [];
  if (!options.length) return undefined;
  const match = options.find((r) => r.id === desired);
  return match?.id ?? options.find((r) => r.default)?.id ?? options[0]?.id;
}

export function resolveNewThreadCodexServiceTier({
  models,
  model,
  serviceTier,
}: {
  models: readonly { value: string; serviceTiers?: string[] }[];
  model?: string;
  serviceTier?: CodexServiceTier;
}): CodexServiceTier {
  if (serviceTier !== "fast") return "standard";
  const advertised = models.find(({ value }) => value === model);
  const supportsFast =
    advertised?.serviceTiers?.includes("fast") ??
    codexModelSupportsFastMode(model);
  return supportsFast ? "fast" : "standard";
}

function normalizeSessionMode(
  config?: Partial<CodexThreadConfig>,
): CodexSessionMode | undefined {
  return getCodexNewChatModeOptions().some(
    ({ value }) =>
      value === resolveCodexSessionMode(config as CodexThreadConfig),
  )
    ? (resolveCodexSessionMode(config as CodexThreadConfig) as CodexSessionMode)
    : getDefaultCodexSessionMode();
}

function renderOptionWithDescription({
  title,
  description,
}: {
  title: string;
  description?: string;
}) {
  return (
    <div style={{ lineHeight: "18px" }}>
      <div>{title}</div>
      {description ? (
        <div style={{ fontSize: 11, color: "#888", lineHeight: "14px" }}>
          {description}
        </div>
      ) : null}
    </div>
  );
}

/** The list row's marks for an item: its turn is running, or asks you. */
function ReaderItemBadges({
  working,
  waitsFor,
}: {
  working: boolean;
  waitsFor?: "answer" | "action";
}) {
  return (
    <>
      {waitsFor ? (
        <span
          aria-label={
            waitsFor === "answer"
              ? "Waiting for your answer"
              : "Waiting for your action"
          }
          style={{
            color: UI_COLORS.warning,
            background: UI_COLORS.warningBg,
            border: `1px solid ${UI_COLORS.warning}`,
            borderRadius: 4,
            padding: "0 6px",
            fontSize: 11,
            fontWeight: 600,
            flex: "none",
          }}
        >
          {waitsFor === "answer" ? "Question" : "Needs you"}
        </span>
      ) : null}
      {working ? (
        <span
          aria-label="Working"
          style={{ color: UI_COLORS.info, fontSize: 11, flex: "none" }}
        >
          working…
        </span>
      ) : null}
    </>
  );
}
