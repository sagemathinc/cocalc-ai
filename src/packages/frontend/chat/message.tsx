/*
 *  This file is part of CoCalc: Copyright © 2020 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// cSpell:ignore blankcolumn

import { selectThreadByUser } from "./select-thread-by-user";
import {
  Badge,
  Button,
  Col,
  Divider,
  Drawer,
  Modal,
  Row,
  Tag,
  message as antdMessage,
} from "antd";
import {
  CSSProperties,
  ReactNode,
  useContext,
  useEffect,
  useLayoutEffect,
} from "react";
import { useIntl } from "react-intl";
import { Avatar } from "@cocalc/frontend/account/avatar/avatar";
import { showParticipantAvatar } from "./message-avatar";
import { codexAgentName } from "@cocalc/frontend/account/chatbot";
import { CSS, useMemo, useRef, useState } from "@cocalc/frontend/app-framework";
import { useNarrowChatViewport } from "./use-chat-viewport";
import { ArtifactCards } from "./artifacts";
import { ArtifactFeedbackNotice } from "./artifact-feedback-notice";
import { AgentLaunchStatus } from "./agent-launch-status";
import { ActivityMessageBody } from "./activity-message-body";
import {
  DropdownMenu,
  Gap,
  Icon,
  TimeAgo,
  Tip,
  Tooltip,
} from "@cocalc/frontend/components";
import CopyButton, {
  copyTextToClipboard,
} from "@cocalc/frontend/components/copy-button";
import type { MenuItems } from "@cocalc/frontend/components/dropdown-menu";
import { EditableMarkdown } from "@cocalc/frontend/editors/slate/editable-markdown";
import StaticMarkdown, { formatMarkdownPage } from "./bounded-static-markdown";
import { PagedText } from "./paged-text";
import { IS_TOUCH } from "@cocalc/frontend/feature";
import { useEffectiveEditorThemeForPath } from "@cocalc/frontend/project/workspaces/use-effective-editor-theme";
import { resolveGitTurnDirectory } from "./git-turn-context";
import { webapp_client } from "@cocalc/frontend/webapp-client";
import { labels } from "@cocalc/frontend/i18n";
import { CancelText } from "@cocalc/frontend/i18n/components";
import { lite } from "@cocalc/frontend/lite";
import Fragment from "@cocalc/frontend/misc/fragment-id";
import { User } from "@cocalc/frontend/users";
import { isLanguageModelService } from "@cocalc/util/db-schema/ai-models";
import { unreachable } from "@cocalc/util/misc";
import { UI_COLORS } from "@cocalc/util/appearance-palette";
import {
  getBestResponseText,
  getInterruptedResponseMarkdown,
  getLiveResponseMarkdown,
  readTurnMeta,
  type InlineCodeLink,
  type CodexThreadConfig,
} from "@cocalc/chat";
import { ChatActions } from "./actions";
import {
  canMovePostedMessageToAgent,
  movePostedMessageToAgent,
} from "./post-to-agent";
import ContextualReply from "./contextual-reply";
import {
  presentedMessageMarkdown,
  rpcSourceAttribution,
  sensorWakeLabel,
} from "./message-presentation";
import { messageToMarkdown } from "./message-to-markdown";
import { isCodexAgentMessageAuthor } from "./message-author";
import { TurnSubjectHeader } from "./turn-subject-header";
import { agentMessageDirectory } from "./activity-path-context";
import { AgentMessageFileContext } from "./message-file-context";
import { codexEventsToMarkdown } from "./codex-activity";
import {
  cancelQueuedAcpTurn,
  resendCanceledAcpTurn,
  resubmitAcpTurnAsNew,
  sendQueuedAcpTurnImmediately,
} from "./acp-api";
import { History, HistoryFooter, HistoryTitle } from "./history";
import ChatInput from "./input";
import { AIFeedback } from "./ai-msg-feedback";
import { Name } from "./name";
import { Time } from "./time";
import { ChatMessageTyped, Mode, SubmitMentionsFn } from "./types";
import {
  getThreadRootDate,
  is_editing,
  message_colors,
  newest_content,
  sender_is_viewer,
  stableDraftKeyFromThreadKey,
  toMsString,
} from "./utils";
import {
  dateValue,
  field,
  historyArray,
  isAcpAssistantMessage,
  parentMessageId,
  editingArray,
} from "./access";
import { SyncOutlined } from "@ant-design/icons";
import {
  AgentMessageStatus,
  AttachedSteerStatusList,
  type AttachedSteerMessage,
} from "./agent-message-status";
import { latestUsageWarning } from "./usage-warning";
import { recordCodexFirstResponseVisible } from "./codex-ux-latency";
import { recordOnboardingOutput } from "@cocalc/frontend/monitoring/onboarding";
import { GitCommitDrawer } from "./git-commit-drawer";
import { findInChatAndOpenFirstResult } from "./find-in-chat";
import { sendGitCommitAgentTurn } from "./git-commit-agent-turn";
import { getDefaultNewThreadSetup } from "./chatroom-thread-panel";
import { setChatOverlayOpen } from "./drawer-overlay-state";
import { formatTurnDuration } from "./turn-duration";
import { useChatEmbeddingOptions } from "./embedding-options";
import { openProjectFileResult } from "./open-result";
import { projectFileTargetFromHref } from "./project-file-target";
import { CodexQuotaHelp } from "./codex-quota-help";
import { chooseCodexSubscription } from "./codex-subscription-heal";
import { formatCodexErrorMarkdown } from "./codex-error-presentation";
import {
  unavailableChatGptCodexModel,
  codexModelRecoveryConfig,
} from "@cocalc/util/ai/codex-model-recovery";
import { CodexModelRecovery } from "./codex-model-recovery";
import { useNamedClaudeSubscriptions } from "./claude-subscription-ref";
import {
  ClaudeSignInRecovery,
  claudeTurnResumesItself,
  isClaudeSignInExpired,
  useClaudeSubscriptionCredentialId,
} from "./claude-sign-in-recovery";
import { AcpPromptModal } from "./acp-prompt-modal";
import {
  linkifyCommitHashes,
  parseGitCommitLink,
  resolveMessageGitBrowserRequest,
} from "./git-commit-links";
import {
  computeAcpStateToRender,
  acpMessageStatePresentation,
  getAcpMessageDeliveryLabel,
  getQueuedMessageEditHelpText,
  resolveCodexOverflowMenuLocation,
  resolveCodexShowActivityButtonState,
  resolveEditedMessageForSave,
  resolveEffectiveGenerating,
  resolveInlineCodexActivityMode,
  resolveMessageBodyMode,
  resolveRenderedMessageValue,
  shouldShowAcpResubmitToAgentButton,
  shouldShowQueuedMessageEditedVersionSent,
  shouldSuppressAcpPlaceholderBody,
  shouldUseSelectableMessageBody,
  shouldUseCodexSelectToolbar,
  type InlineCodexActivityBlock,
} from "./message-state";
import {
  ChatReadAloudButton,
  CodexFinalResponseCopy,
  requestChatReadAloud,
} from "./codex-final-response-copy";
import { SpeechPaneContext } from "./audio/speech-pane-context";
import {
  TurnActivityTimeline,
  type TurnTimelineContext,
} from "./turn-activity-timeline";
import { useReaderFullScreen } from "./reader-full-screen";
import type { TurnTimelineRow } from "./turn-timeline";
import { WaitingResume } from "./waiting-resume";
import {
  EMPTY_TURN_ACTIVITY,
  showArtifactCardsBelowMessage,
  useFedTurnActivity,
  useTurnActivity,
} from "./turn-activity";

const EDIT_MARKDOWN_MIN_HEIGHT = 120;

const BLANK_COLUMN = (xs) => <Col key={"blankcolumn"} xs={xs}></Col>;

const MARKDOWN_STYLE = undefined;
export const SELECTABLE_MARKDOWN_STYLE: CSSProperties = {
  ["--cocalc-slate-link" as string]: UI_COLORS.link,
  ["--cocalc-slate-inline-code-bg" as string]: UI_COLORS.codeBg,
  ["--cocalc-slate-inline-code-fg" as string]: UI_COLORS.codeText,
  ["--cocalc-slate-inline-code-border" as string]: UI_COLORS.border,
  ["--cocalc-slate-link-chip-bg" as string]: "transparent",
};

const BORDER = `2px solid ${UI_COLORS.border}`;

function stringArray(value: unknown): string[] | undefined {
  if (value == null) return;
  const array = Array.isArray(value)
    ? value
    : typeof (value as any)?.toJS === "function"
      ? (value as any).toJS()
      : undefined;
  if (!Array.isArray(array)) return;
  return array.filter(
    (entry): entry is string => typeof entry === "string" && entry.length > 0,
  );
}

export function resolveThreadMetadataLookup({
  messageThreadId,
  threadRootMs,
}: {
  messageThreadId?: string;
  threadRootMs?: number;
}): {
  threadLookupKey?: string;
  threadId?: string;
} {
  const normalizedThreadId =
    typeof messageThreadId === "string" && messageThreadId.trim().length > 0
      ? messageThreadId.trim()
      : undefined;
  if (normalizedThreadId) {
    return {
      threadLookupKey: normalizedThreadId,
      threadId: normalizedThreadId,
    };
  }
  return {
    threadLookupKey: threadRootMs != null ? `${threadRootMs}` : undefined,
    threadId: undefined,
  };
}

export function safeRenderSyncdbGetOne(
  syncdb: any,
  where: Record<string, unknown>,
): any | undefined {
  if (syncdb == null || typeof syncdb.get_one !== "function") return undefined;
  const state =
    typeof syncdb.get_state === "function" ? syncdb.get_state() : undefined;
  if (state != null && state !== "ready") return undefined;
  try {
    return syncdb.get_one(where);
  } catch {
    return undefined;
  }
}

export function resolveForkThreadNavigation({
  actions,
  message,
}: {
  actions?: Pick<ChatActions, "getMessageByDate">;
  message: ChatMessageTyped;
}): {
  threadKey?: string;
  fragment?: string;
  title?: string;
} {
  if (parentMessageId(message) != null) {
    return {};
  }
  const forkedFromRoot = field<string>(message, "forked_from_root_date");
  if (!forkedFromRoot) {
    return {};
  }
  const forkedTitle = field<string>(message, "forked_from_title")?.trim();
  const forkedLatest = field<string>(
    message,
    "forked_from_latest_message_date",
  );
  const rootDate = new Date(forkedFromRoot);
  if (Number.isNaN(rootDate.valueOf())) {
    return {};
  }
  const latestDate = forkedLatest ? new Date(forkedLatest) : undefined;
  const fragmentDate =
    latestDate && !Number.isNaN(latestDate.valueOf()) ? latestDate : rootDate;
  const fragment = toMsString(fragmentDate);
  const resolveThreadId = (date?: Date): string | undefined => {
    if (!date || Number.isNaN(date.valueOf())) return undefined;
    const target = actions?.getMessageByDate?.(date);
    const threadId = field<string>(target, "thread_id");
    return typeof threadId === "string" && threadId.trim().length > 0
      ? threadId.trim()
      : undefined;
  };
  return {
    threadKey: resolveThreadId(latestDate) ?? resolveThreadId(rootDate),
    fragment,
    title: forkedTitle,
  };
}

const THREAD_STYLE_SINGLE: CSS = {
  marginLeft: "15px",
  marginRight: "15px",
  paddingLeft: "15px",
} as const;

const THREAD_STYLE: CSS = {
  ...THREAD_STYLE_SINGLE,
  borderLeft: BORDER,
  borderRight: BORDER,
} as const;

const THREAD_STYLE_BOTTOM: CSS = {
  ...THREAD_STYLE,
  borderBottomLeftRadius: "10px",
  borderBottomRightRadius: "10px",
  borderBottom: BORDER,
  marginBottom: "10px",
} as const;

const THREAD_STYLE_TOP: CSS = {
  ...THREAD_STYLE,
  borderTop: BORDER,
  borderTopLeftRadius: "10px",
  borderTopRightRadius: "10px",
  marginTop: "10px",
} as const;

const MARGIN_TOP_VIEWER = "17px";

const AVATAR_MARGIN_LEFTRIGHT = "8px";

export const MESSAGE_ACTIONS_STYLE: CSS = {
  display: "flex",
  alignItems: "center",
  gap: "6px",
  flexWrap: "wrap",
  justifyContent: "flex-start",
  marginTop: 4,
};

// Agent reply footer: a row of always-visible icon buttons, like the
// copy/read-aloud/more rows under replies in other chat apps.
const CODEX_FOOTER_ACTIONS_STYLE: CSS = {
  ...MESSAGE_ACTIONS_STYLE,
  gap: 2,
  marginLeft: -8,
};

const CODEX_FOOTER_BUTTON_STYLE: CSS = {
  color: UI_COLORS.secondary,
  fontSize: 17,
};

const VIEWER_MESSAGE_LEFT_MARGIN = "clamp(12px, 15%, 150px)";

interface Props {
  index: number;
  actions?: ChatActions;
  get_user_name: (account_id?: string) => string;
  messages;
  message: ChatMessageTyped;
  account_id: string;
  user_map?: Map<string, any>;
  project_id?: string; // improves relative links if given
  path?: string;
  font_size?: number;
  is_prev_sender?: boolean;
  show_avatar?: boolean;
  mode: Mode;

  scroll_into_view?: () => void; // call to scroll this message into view

  // if true, include a reply button - this should only be for messages
  // that don't have an existing reply to them already.
  allowReply?: boolean;

  is_thread?: boolean; // if true, this message belongs to a threaded conversation
  is_thread_body: boolean;

  selected?: boolean;
  threadViewMode?: boolean;

  acpState?: string;
  dim?: boolean;
  searchHighlight?: string;
  openActivityToken?: number;
  focusAttentionId?: string;
  onOverlayOpenChange?: (open: boolean) => void;
  onOpenGitBrowser?: (request: {
    threadKey: string;
    cwdOverride?: string;
    commitHash: string;
  }) => void;
  attachedSteers?: AttachedSteerMessage[];
  activitySteers?: AttachedSteerMessage[];
  compactActivityMessage?: boolean;
  suppressInlineCodexStatus?: boolean;
  /** A turn left generating although a newer turn of its thread started. */
  turnSuperseded?: boolean;
  read_only?: boolean;
  expandedCodexActivity?: boolean;
  onExpandedCodexActivityChange?: (visible: boolean) => void;
  allowAsyncCompletedCodexActivityLoad?: boolean;
  cachedCodexActivityBlocks?: InlineCodexActivityBlock[];
  onCachedCodexActivityBlocksChange?: (
    blocks: InlineCodexActivityBlock[] | undefined,
  ) => void;
  // The chat log feeds this turn's activity and renders its rows as list
  // rows, so the message does not load the log or render the rows itself.
  activityFeed?: boolean;
}

function getLatestCodexActivityAtMs(
  events: any[] | null | undefined,
): number | undefined {
  if (!Array.isArray(events)) return undefined;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const time = (events[i] as any)?.time;
    if (typeof time === "number" && Number.isFinite(time)) {
      return time;
    }
  }
  return undefined;
}

export function getFocusMessageButtonStyle(): CSSProperties {
  return {
    color: UI_COLORS.muted,
    fontSize: "12px",
  };
}

export default function Message({
  index,
  actions,
  get_user_name,
  messages,
  message,
  account_id,
  user_map,
  project_id,
  path,
  font_size,
  is_prev_sender,
  show_avatar,
  mode,
  scroll_into_view,
  allowReply,
  is_thread,
  is_thread_body,
  selected,
  threadViewMode = false,
  acpState,
  dim,
  searchHighlight,
  openActivityToken,
  focusAttentionId,
  onOverlayOpenChange,
  onOpenGitBrowser,
  attachedSteers,
  activitySteers,
  compactActivityMessage = false,
  suppressInlineCodexStatus = false,
  turnSuperseded = false,
  read_only = false,
  expandedCodexActivity = false,
  onExpandedCodexActivityChange,
  allowAsyncCompletedCodexActivityLoad = false,
  cachedCodexActivityBlocks,
  onCachedCodexActivityBlocksChange,
  activityFeed = false,
}: Props) {
  const intl = useIntl();
  const narrow = useNarrowChatViewport();
  const embeddingOptions = useChatEmbeddingOptions();
  const editorTheme = useEffectiveEditorThemeForPath(project_id, path);

  const [edited_message, set_edited_message] = useState<string>(
    newest_content(message),
  );
  // We have to use a ref because of trickiness involving
  // stale closures when submitting the message.
  const edited_message_ref = useRef(edited_message);

  const [show_history, set_show_history] = useState(false);

  const historyEntries = useMemo(() => historyArray(message), [message]);
  const firstHistoryEntry = useMemo(
    () => (historyEntries.length > 0 ? historyEntries[0] : undefined),
    [historyEntries],
  );
  const editingState = useMemo(() => editingArray(message), [message]);

  const new_changes = useMemo(
    () => edited_message !== newest_content(message),
    [edited_message, message],
  );

  // date as ms since epoch or 0
  const date: number = useMemo(() => {
    return dateValue(message)?.valueOf() ?? 0;
  }, [message]);

  const generating = field<boolean>(message, "generating");

  const history_size = historyEntries.length;

  const isEditing = useMemo(
    () => is_editing(message, account_id),
    [message, account_id],
  );
  const rpcAttribution = rpcSourceAttribution(message, acpState === "queue");
  // A turn a sensor started is stored under the approving person too. That
  // person still owns the turn (its state, Cancel); only how it looks says
  // it came from the sensor (see notFromSender).
  const sensorLabel = sensorWakeLabel(message);
  // The stored sender remains the target execution principal for compatibility,
  // but an authenticated RPC source must not visually impersonate that human.
  const is_viewers_message =
    !rpcAttribution && sender_is_viewer(account_id, message);
  // Presentation only (colors, avatar): never a state or action gate.
  const notFromSender = !!rpcAttribution || !!sensorLabel;
  const isLLMThread = useMemo(
    () => actions?.isLanguageModelThread(dateValue(message)),
    [message, actions],
  );
  // Thread identity/model now comes from thread_config metadata.
  const isCodexThread = typeof isLLMThread === "string";
  // A message from another agent is a prompt to this thread's agent, so it
  // sits where prompts sit. Its "From @agent" card keeps the source visible.
  const usePromptLayout =
    is_viewers_message || (!!rpcAttribution && isCodexThread);
  const senderId = field<string>(message, "sender_id");
  const hasLanguageModelServiceAuthor = useMemo(() => {
    const author_id = firstHistoryEntry?.author_id;
    return typeof author_id === "string" && isLanguageModelService(author_id);
  }, [firstHistoryEntry]);
  const hasAcpAssistantMetadata = useMemo(
    () => isAcpAssistantMessage(message),
    [message],
  );
  const isCodexAgentMessage = isCodexAgentMessageAuthor({
    threadModel: isLLMThread,
    senderId,
    historyAuthorId: firstHistoryEntry?.author_id,
    hasAcpAssistantMetadata,
  });
  const msgWrittenByLLM = hasLanguageModelServiceAuthor || isCodexAgentMessage;
  const isGenericAgentMessage =
    isCodexAgentMessage && field(message, "acp_runtime_kind") === "acp";
  const showHumanAvatar = showParticipantAvatar({
    showAvatar: show_avatar,
    senderId,
    viewerAccountId: account_id,
    isAgent:
      notFromSender ||
      msgWrittenByLLM ||
      (typeof senderId === "string" && isLanguageModelService(senderId)),
  });
  const fullWidthContent = narrow && (mode === "sidechat" || !showHumanAvatar);
  const useCodexSelectToolbar = useMemo(
    () =>
      shouldUseCodexSelectToolbar({
        isCodexThread,
      }),
    [isCodexThread],
  );
  // A turn a sensor started runs exactly the prompt CoCalc wrote (its permit
  // binds it), so editing or resubmitting it would only mislead.
  const isSensorWake = sensorLabel != null;
  const showEditButton =
    !read_only &&
    project_id != null &&
    path != null &&
    actions != null &&
    !isEditing &&
    !isSensorWake;

  const editor_name = useMemo(() => {
    return get_user_name(firstHistoryEntry?.author_id);
  }, [firstHistoryEntry, get_user_name]);

  const submitMentionsRef = useRef<SubmitMentionsFn>(null as any);

  const [replying, setReplying] = useState<boolean>(() => {
    if (!allowReply) {
      return false;
    }
    const replyThreadKey =
      `${field<string>(message, "thread_id") ?? ""}`.trim() || `${date}`;
    const replyDate = stableDraftKeyFromThreadKey(replyThreadKey);
    const draft = safeRenderSyncdbGetOne(actions?.syncdb, {
      event: "draft",
      sender_id: account_id,
      date: replyDate,
    });
    if (draft == null) {
      return false;
    }
    const active =
      (draft as any)?.get?.("active") ?? (draft as any)?.active ?? undefined;
    if (typeof active === "number" && active <= 1720071100408) {
      // before this point in time, drafts never ever got deleted when sending replies!  So there's a massive
      // clutter of reply drafts sitting in chats, and we don't want to resurrect them.
      return false;
    }
    return true;
  });
  useEffect(() => {
    if (!allowReply) {
      setReplying(false);
    }
  }, [allowReply]);

  const [autoFocusReply, setAutoFocusReply] = useState<boolean>(false);
  const [autoFocusEdit, setAutoFocusEdit] = useState<boolean>(false);
  const [elapsedMs, setElapsedMs] = useState<number>(0);
  const [showZenMessage, setShowZenMessage] = useState<boolean>(false);
  const readerFullScreen = useReaderFullScreen();
  const messageRowRef = useRef<HTMLDivElement>(null);
  const zenTriggerRef = useRef<HTMLElement | null>(null);
  const openZenMessage = (event?: React.MouseEvent<HTMLElement>) => {
    // In the reader: its own full screen for the item, with its subject,
    // buttons and keys, rather than this message alone.
    if (readerFullScreen) {
      readerFullScreen.open();
      return;
    }
    zenTriggerRef.current = event?.currentTarget ?? null;
    setShowZenMessage(true);
  };
  const closeZenMessage = () => {
    setShowZenMessage(false);
    requestAnimationFrame(() => {
      if (document.activeElement !== document.body) return;
      // Hover-only actions can unmount while the drawer is open.
      const target = zenTriggerRef.current?.isConnected
        ? zenTriggerRef.current
        : messageRowRef.current;
      target?.focus({ preventScroll: true });
    });
  };
  const [showAcpPromptModal, setShowAcpPromptModal] = useState<boolean>(false);
  const [openActivityDrawerToken, setOpenActivityDrawerToken] = useState<
    number | undefined
  >(undefined);
  const [isActivityDrawerOpen, setIsActivityDrawerOpen] = useState(false);
  const [openCommitHash, setOpenCommitHash] = useState<string | undefined>(
    undefined,
  );
  const [openCommitCwd, setOpenCommitCwd] = useState<string | undefined>();
  const gitOpenRequest = useRef(0);
  useEffect(
    () => () => {
      gitOpenRequest.current++;
    },
    [project_id, date],
  );
  const [openCommitSelectionRequestToken, setOpenCommitSelectionRequestToken] =
    useState(0);
  const [resubmittingAgentParentId, setResubmittingAgentParentId] = useState<
    string | undefined
  >(undefined);
  const [retainedWorkStopRequested, setRetainedWorkStopRequested] =
    useState(false);

  const replyMessageRef = useRef<string>("");
  const replyMentionsRef = useRef<SubmitMentionsFn | undefined>(undefined);
  const acpPrompt = field<string>(message, "acp_prompt") ?? "";
  const acpInterrupted = useMemo(
    () => field<boolean>(message, "acp_interrupted") === true,
    [message],
  );
  const acpInterruptedText = useMemo(
    () => field<string>(message, "acp_interrupted_text"),
    [message],
  );
  const acpRecoveryCount = useMemo(() => {
    const value = field<number | string>(message, "acp_recovery_count");
    if (typeof value === "number" && Number.isFinite(value) && value > 0) {
      return Math.floor(value);
    }
    if (typeof value === "string") {
      const parsed = Number(value);
      if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed);
    }
    return undefined;
  }, [message]);
  const activeDescendantThreadIds = useMemo(
    () =>
      stringArray(field<unknown>(message, "acp_active_descendant_thread_ids")),
    [message],
  );
  const rawBackgroundTerminalProcesses = Number(
    field<number>(message, "acp_background_terminal_processes") ?? 0,
  );
  const backgroundTerminalProcesses = Number.isFinite(
    rawBackgroundTerminalProcesses,
  )
    ? Math.max(0, Math.floor(rawBackgroundTerminalProcesses))
    : 0;
  const hasRetainedWork =
    (activeDescendantThreadIds?.length ?? 0) + backgroundTerminalProcesses > 0;
  useEffect(() => {
    if (!hasRetainedWork) setRetainedWorkStopRequested(false);
  }, [hasRetainedWork]);
  const acpRecoveryReason = useMemo(
    () => field<string>(message, "acp_recovery_reason"),
    [message],
  );
  const acpStartedAtMs = useMemo(() => {
    const value = field<number | string>(message, "acp_started_at_ms");
    if (typeof value === "number" && Number.isFinite(value) && value > 0) {
      return value;
    }
    if (typeof value === "string") {
      const parsed = Number(value);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
    return undefined;
  }, [message]);
  const effectiveGenerating = useMemo(() => {
    return resolveEffectiveGenerating({
      isCodexThread,
      generating,
      acpInterrupted,
      superseded: turnSuperseded,
    });
  }, [acpInterrupted, generating, isCodexThread, turnSuperseded]);
  const showDeleteButton = showEditButton && !effectiveGenerating;
  const codexOverflowMenuLocation = resolveCodexOverflowMenuLocation({
    generating: effectiveGenerating,
    isAgentMessage: isCodexAgentMessage,
  });
  const speechPaneId = useContext(SpeechPaneContext);

  useEffect(() => {
    if (isEditing) return;
    const latest = newest_content(message);
    set_edited_message(latest);
    edited_message_ref.current = latest;
  }, [isEditing, message]);

  useEffect(() => {
    const start = acpStartedAtMs ?? date;
    if (effectiveGenerating && start > 0) {
      const update = () => {
        setElapsedMs(Date.now() - start);
      };
      update();
      const handle = window.setInterval(update, 1000);
      return () => window.clearInterval(handle);
    } else {
      setElapsedMs(0);
    }
  }, [effectiveGenerating, acpStartedAtMs, date]);

  const elapsedLabel = useMemo(() => {
    if (!elapsedMs || elapsedMs < 0) return "";
    const totalSeconds = Math.floor(elapsedMs / 1000);
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    const pad = (n: number) => n.toString().padStart(2, "0");
    if (hours > 0) {
      return `${hours}:${pad(minutes)}:${pad(seconds)}`;
    }
    return `${minutes}:${pad(seconds)}`;
  }, [elapsedMs]);

  const localGitBrowserOpen =
    onOpenGitBrowser == null && openCommitHash != null;
  // The focus view counts too: while it is open the log must not follow new
  // output, which scrolls this row away, unmounts it, and closes the view.
  const anyOverlayOpen =
    isActivityDrawerOpen || localGitBrowserOpen || showZenMessage;
  const overlayKey = `${project_id ?? "no-project"}:${path ?? "no-path"}:${date}`;

  useEffect(() => {
    setChatOverlayOpen(overlayKey, anyOverlayOpen);
    onOverlayOpenChange?.(anyOverlayOpen);
    return () => {
      setChatOverlayOpen(overlayKey, false);
      onOverlayOpenChange?.(false);
    };
  }, [anyOverlayOpen, onOverlayOpenChange, overlayKey]);

  const threadRootMs = useMemo(() => {
    const root = getThreadRootDate({ date, messages });
    const rootMs =
      root?.valueOf?.() ?? (typeof root === "number" ? root : undefined);
    if (Number.isFinite(rootMs)) return rootMs as number;
    return Number.isFinite(date) ? date : undefined;
  }, [date, messages]);

  const messageThreadId = useMemo(() => {
    const id = field<string>(message, "thread_id");
    return typeof id === "string" && id.trim().length > 0
      ? id.trim()
      : undefined;
  }, [message]);

  const threadMessages = useMemo(() => {
    if (!actions || !messageThreadId) return undefined;
    return actions.getMessagesInThread(messageThreadId);
  }, [actions, messageThreadId, messages]);

  const isLastMessageInThread = useMemo(() => {
    if (!threadMessages?.length) return false;
    const latest = threadMessages[threadMessages.length - 1];
    const latestMs = dateValue(latest)?.valueOf();
    return latestMs != null && latestMs === date;
  }, [threadMessages, date]);

  const latestThreadMessage = useMemo(
    () =>
      threadMessages && threadMessages.length > 0
        ? threadMessages[threadMessages.length - 1]
        : undefined,
    [threadMessages],
  );

  const latestThreadInterrupted = useMemo(() => {
    if (!latestThreadMessage) return false;
    return field<boolean>(latestThreadMessage, "acp_interrupted") === true;
  }, [latestThreadMessage]);

  useEffect(() => {
    if (!actions?.store) return;
    if (!acpInterrupted || effectiveGenerating) return;
    if (acpState !== "running") return;
    const messageId = field<string>(message, "message_id");
    if (!messageId) return;
    const keys = new Set<string>([`message:${messageId}`]);
    const threadId = field<string>(message, "thread_id");
    if (threadId) {
      keys.add(`thread:${threadId}`);
    }
    const acpMap = actions.store.get("acpState");
    const hasRunning = Array.from(keys).some(
      (key) => acpMap?.get?.(key) === "running",
    );
    if (!hasRunning) return;
    let next = acpMap;
    for (const key of keys) {
      next = next.delete(key);
    }
    actions.store.setState({
      acpState: next,
    });
  }, [actions, acpInterrupted, effectiveGenerating, acpState, message]);

  const showCodexActivity = hasAcpAssistantMetadata;
  const inlineCodexActivityMode = useMemo(
    () =>
      resolveInlineCodexActivityMode({
        showCodexActivity,
        generating: effectiveGenerating,
        expandedCompletedActivity: expandedCodexActivity,
      }),
    [showCodexActivity, effectiveGenerating, expandedCodexActivity],
  );
  const suppressInlineCodexActivity =
    showCodexActivity && effectiveGenerating && suppressInlineCodexStatus;

  useEffect(() => {
    if (!showCodexActivity) return;
    if (typeof openActivityToken !== "number" || openActivityToken <= 0) return;
    setOpenActivityDrawerToken((n) => (n ?? 0) + 1);
  }, [showCodexActivity, openActivityToken]);

  const rowMessageValue = useMemo(() => newest_content(message), [message]);
  // In the chat log a feed outside the virtualized list owns this turn's log
  // and activity rows, since this row may be unmounted while they stream.
  const fedTurnActivity = useFedTurnActivity(
    activityFeed ? field<string>(message, "message_id") : undefined,
  );
  const ownTurnActivity = useTurnActivity({
    message,
    actions,
    project_id,
    path,
    isCodexThread,
    activitySteers,
    expandedCodexActivity,
    allowAsyncCompletedCodexActivityLoad,
    cachedCodexActivityBlocks,
    onCachedCodexActivityBlocksChange,
    enabled: !activityFeed,
  });
  const turnActivity = activityFeed
    ? (fedTurnActivity ?? EMPTY_TURN_ACTIVITY)
    : ownTurnActivity;
  const codexPreviewLog = turnActivity.log;
  const {
    store: logStore,
    key: logKey,
    subject: logSubject,
    liveStream: liveLogStream,
  } = ownTurnActivity.logRefs;
  const usageWarning = useMemo(
    () => latestUsageWarning(codexPreviewLog.events),
    [codexPreviewLog.events],
  );
  const lastCodexLoadErrorRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (codexPreviewLog.loadState !== "error") {
      lastCodexLoadErrorRef.current = undefined;
    }
    if (
      effectiveGenerating ||
      !allowAsyncCompletedCodexActivityLoad ||
      codexPreviewLog.loadState !== "error" ||
      !codexPreviewLog.loadError
    ) {
      return;
    }
    if (lastCodexLoadErrorRef.current === codexPreviewLog.loadError) {
      return;
    }
    lastCodexLoadErrorRef.current = codexPreviewLog.loadError;
    antdMessage.error(`Unable to load activity: ${codexPreviewLog.loadError}`);
    // A failed preview fetch is not a user request to hide activity. Keep the
    // visibility choice so reconnecting can recover the expanded preview.
  }, [
    effectiveGenerating,
    allowAsyncCompletedCodexActivityLoad,
    codexPreviewLog.loadError,
    codexPreviewLog.loadState,
  ]);
  const renderedMessageValue = useMemo(
    () =>
      resolveRenderedMessageValue({
        rowValue: rowMessageValue,
        logValue: () => {
          if (
            !Array.isArray(codexPreviewLog.events) ||
            codexPreviewLog.events.length === 0
          ) {
            return undefined;
          }
          if (effectiveGenerating) {
            return getLiveResponseMarkdown(codexPreviewLog.events as any);
          }
          if (acpInterrupted) {
            return getInterruptedResponseMarkdown(
              codexPreviewLog.events as any,
              acpInterruptedText,
            );
          }
          return getBestResponseText(codexPreviewLog.events as any);
        },
        generating: effectiveGenerating,
        interrupted: acpInterrupted,
      }),
    [
      acpInterrupted,
      acpInterruptedText,
      codexPreviewLog.events,
      effectiveGenerating,
      rowMessageValue,
    ],
  );
  const completedCodexActivityBlocks = turnActivity.completedBlocks;
  const timelineRows = turnActivity.rows;
  const showsActivityTimeline = timelineRows.length > 0;
  const lastCodexActivityAtMs = useMemo(
    () => getLatestCodexActivityAtMs(codexPreviewLog.events),
    [codexPreviewLog.events],
  );
  const responseParentMessageId = parentMessageId(message);
  useEffect(() => {
    if (
      !isCodexThread ||
      !responseParentMessageId ||
      (!renderedMessageValue.trim() && acpState !== "error")
    ) {
      return;
    }
    const cancelOnboarding = recordOnboardingOutput(
      responseParentMessageId,
      acpState === "error",
    );
    const cancelCodex = recordCodexFirstResponseVisible(
      responseParentMessageId,
    );
    return () => {
      cancelOnboarding();
      cancelCodex();
    };
  }, [isCodexThread, renderedMessageValue, responseParentMessageId, acpState]);
  // A Claude subscription is named to its owner only.
  const namedMessageValue = useNamedClaudeSubscriptions(renderedMessageValue);
  const renderedMessageMarkdown = useMemo(() => {
    const formattedValue = is_viewers_message
      ? renderedMessageValue
      : formatCodexErrorMarkdown(namedMessageValue, lite, acpState === "error");
    return presentedMessageMarkdown(message, formattedValue, rpcAttribution);
  }, [
    is_viewers_message,
    renderedMessageValue,
    namedMessageValue,
    acpState,
    rpcAttribution,
    message,
  ]);
  const showCodexErrorHelp =
    isCodexThread && !is_viewers_message && acpState === "error";
  const acpResubmitParentMessage = (() => {
    if (!actions) return undefined;
    const parentId = parentMessageId(message);
    if (!parentId) return undefined;
    const parentMessage = actions.getMessageById(parentId);
    if (parentMessage == null) return undefined;
    // A wake's permit was for that one turn; resending its text would run
    // it as the person's own message.
    if (sensorWakeLabel(parentMessage)) return undefined;
    const messageId = field<string>(message, "message_id");
    const parentMessageIdValue =
      field<string>(parentMessage, "message_id") ?? parentId;
    const acpStore = actions.store?.get("acpState") as any;
    const parentAcpState = `${
      acpStore?.get?.(`message:${parentMessageIdValue}`) ??
      field<string>(parentMessage, "acp_state") ??
      ""
    }`;
    const threadState = messageThreadId
      ? safeRenderSyncdbGetOne(actions.syncdb, {
          event: "chat-thread-state",
          thread_id: messageThreadId,
        })
      : undefined;
    const terminalThreadErrorActive =
      `${field<string>(threadState, "state") ?? ""}`.trim() === "error" &&
      `${field<string>(threadState, "active_message_id") ?? ""}`.trim() ===
        messageId;
    if (
      !shouldShowAcpResubmitToAgentButton({
        hasActions: true,
        hasParentMessage: true,
        isTurnRunning: acpState === "running",
        isViewersMessage: is_viewers_message,
        parentAcpState,
        readOnly: read_only,
        renderedValue: renderedMessageValue,
        terminalThreadErrorActive,
      })
    ) {
      return undefined;
    }
    return parentMessage;
  })();
  const acpResubmitParentMessageId = acpResubmitParentMessage
    ? field<string>(acpResubmitParentMessage, "message_id")
    : undefined;
  const unavailableModel = showCodexErrorHelp
    ? unavailableChatGptCodexModel(renderedMessageValue)
    : undefined;

  async function recoverModel(model: string) {
    if (
      !actions ||
      !acpResubmitParentMessage ||
      !messageThreadId ||
      !unavailableModel ||
      read_only
    )
      throw Error("Request is no longer retryable");
    const config = actions.getCodexConfig(messageThreadId);
    if (
      config?.model !== unavailableModel ||
      ![undefined, "auto", "subscription"].includes(config?.paymentSource)
    ) {
      throw Error(
        "Conversation settings changed; retry from its settings instead",
      );
    }
    const ok = await resendCanceledAcpTurn({
      actions,
      message: acpResubmitParentMessage,
      modelRecovery: { model, expected_model: unavailableModel },
    });
    if (!ok) throw Error("Request is no longer retryable");
    // The host retries its stored request atomically; update future turns only
    // after acceptance, without overwriting concurrent conversation edits.
    const latest = actions.getCodexConfig(messageThreadId);
    if (latest?.model === unavailableModel) {
      const next = codexModelRecoveryConfig(latest, model);
      actions.setCodexConfig(messageThreadId, {
        model,
        reasoning: next.reasoning,
        serviceTier: next.serviceTier,
      });
    }
  }

  async function resubmitToAgent() {
    if (!actions || !acpResubmitParentMessage) {
      throw Error("Request is no longer retryable");
    }
    setResubmittingAgentParentId(acpResubmitParentMessageId);
    try {
      const ok = resubmitAcpTurnAsNew({
        actions,
        message: acpResubmitParentMessage,
      });
      if (!ok) {
        throw Error("Unable to resubmit this request to Agent.");
      }
    } finally {
      setResubmittingAgentParentId((current) =>
        current === acpResubmitParentMessageId ? undefined : current,
      );
    }
  }

  async function handleResubmitToAgent() {
    try {
      await resubmitToAgent();
    } catch (err) {
      antdMessage.error(`Unable to resubmit this request to Agent: ${err}`);
    }
  }

  function renderResubmitToAgentButton() {
    if (unavailableModel || claudeSignInExpired) return null;
    if (!acpResubmitParentMessage) return null;
    return (
      <div style={{ marginTop: "8px" }}>
        <Tooltip title="Resubmit the original request, including hidden agent context.">
          <Button
            size="small"
            type="primary"
            loading={
              acpResubmitParentMessageId != null &&
              resubmittingAgentParentId === acpResubmitParentMessageId
            }
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              void handleResubmitToAgent();
            }}
          >
            <Icon name="paper-plane" /> Resubmit to Agent
          </Button>
        </Tooltip>
      </div>
    );
  }

  const threadLookup = useMemo(
    () =>
      resolveThreadMetadataLookup({
        messageThreadId,
        threadRootMs,
      }),
    [messageThreadId, threadRootMs],
  );

  const threadMetadata = useMemo(() => {
    if (threadLookup.threadLookupKey == null) return undefined;
    return actions?.getThreadMetadata(threadLookup.threadLookupKey, {
      threadId: threadLookup.threadId,
    });
  }, [actions, threadLookup]);
  const threadCodexConfig = threadMetadata?.acp_config;
  // Its help is about ChatGPT plans and OpenAI keys: never under a Claude (or
  // other ACP harness) error.
  const showCodexQuotaHelp =
    showCodexErrorHelp && threadMetadata?.agent_runtime?.kind !== "acp";
  // Signed in to ChatGPT from this message: this chat uses that subscription.
  const onSubscriptionConnected =
    actions && !read_only && threadLookup.threadLookupKey
      ? (credentialId: string) =>
          chooseCodexSubscription({
            actions,
            accountId: account_id,
            projectId: project_id,
            threadKey: threadLookup.threadLookupKey,
            credentialId,
          })
      : undefined;
  // A Claude subscription turn that failed on expired sign-in offers
  // "Reconnect Claude" instead of the raw error.
  const claudeSubscriptionCredentialId = useClaudeSubscriptionCredentialId(
    threadMetadata?.agent_runtime?.profile?.id === "claude-code"
      ? project_id
      : undefined,
    threadLookup.threadLookupKey,
  );
  const claudeSignInExpired =
    showCodexErrorHelp &&
    !!claudeSubscriptionCredentialId &&
    isClaudeSignInExpired(renderedMessageValue);
  const acpDisplayName =
    threadMetadata?.agent_runtime?.profile?.id === "claude-code"
      ? "Claude Code"
      : "ACP agent";
  const sensorTitle = sensorLabel?.title;
  const senderName = rpcAttribution
    ? rpcAttribution.label
    : isGenericAgentMessage
      ? acpDisplayName
      : isCodexAgentMessage
        ? codexAgentName(senderId)
        : sensorTitle
          ? `${get_user_name(senderId)} (sensor wake: ${sensorTitle})`
          : get_user_name(senderId);
  const messageRuntimeKind =
    (field(message, "acp_runtime_kind") ??
      threadMetadata?.agent_runtime?.kind) === "acp"
      ? "acp"
      : "codex";

  const activityBasePath = agentMessageDirectory({
    workingDirectory: field<string>(message, "acp_working_directory"),
    events: codexPreviewLog.events,
    fallback:
      (threadCodexConfig as any)?.get?.("workingDirectory") ??
      threadCodexConfig?.workingDirectory,
  });

  function withMessageFileContext(children: ReactNode) {
    return (
      <AgentMessageFileContext
        projectId={project_id}
        path={path}
        directory={isCodexAgentMessage ? activityBasePath : undefined}
      >
        {children}
      </AgentMessageFileContext>
    );
  }

  const timelineMessageId = field<string>(message, "message_id") ?? `${date}`;
  const timelineInlineCodeLinks = field<InlineCodeLink[]>(
    message,
    "inline_code_links",
  );
  const timelineMessageClass = message_colors(
    notFromSender ? "" : account_id,
    message,
  ).message_class;
  const timelineContext = useMemo<TurnTimelineContext>(
    () => ({
      actions,
      projectId: project_id,
      path,
      threadId: messageThreadId,
      messageId: timelineMessageId,
      readOnly: read_only,
      markdownStyle: MARKDOWN_STYLE,
      className: timelineMessageClass,
      editorTheme,
      highlightQuery: searchHighlight,
      inlineCodeLinks: Array.isArray(timelineInlineCodeLinks)
        ? timelineInlineCodeLinks
        : undefined,
      inlineCodeProjectRoot: activityBasePath,
      formatAgentMarkdown: is_viewers_message ? undefined : linkifyCommitHashes,
    }),
    [
      actions,
      project_id,
      path,
      messageThreadId,
      timelineMessageId,
      read_only,
      timelineMessageClass,
      editorTheme,
      searchHighlight,
      timelineInlineCodeLinks,
      activityBasePath,
      is_viewers_message,
    ],
  );

  const feedbackMap = useMemo(() => field<any>(message, "feedback"), [message]);

  const useSelectableMessageBody = shouldUseSelectableMessageBody({
    useCodexSelectToolbar,
    isEditing,
    showHistory: show_history,
    isViewersMessage: is_viewers_message,
  });
  const messageBodyMode = useMemo(
    () =>
      resolveMessageBodyMode({
        isEditing,
        useSelectableMessageBody,
      }),
    [isEditing, useSelectableMessageBody],
  );

  useLayoutEffect(() => {
    if (replying) {
      scroll_into_view?.();
    }
  }, [replying]);

  const durationLabel = effectiveGenerating
    ? elapsedLabel
    : formatTurnDuration({
        startMs: acpStartedAtMs ?? date,
        history: historyEntries,
      });

  async function copyMessageMarkdown() {
    const ok = await copyTextToClipboard({
      text: message_to_markdown(message, { includeHeader: false }),
      markdown: true,
    });
    if (ok) {
      antdMessage.success("Copied message as markdown.");
    } else {
      antdMessage.error("Unable to copy message.");
    }
  }

  async function copyMessageLink() {
    const d = dateValue(message);
    if (d == null) return;
    actions?.setFragment(d);
    if (typeof window === "undefined") return;
    const url = new URL(window.location.href);
    const fragment = {
      chat: toMsString(d),
      ...(embeddingOptions.agentWorkspace && messageThreadId
        ? { thread: messageThreadId }
        : {}),
    };
    url.hash = Fragment.encode(fragment);
    Fragment.set(fragment);
    window.history.replaceState({}, "", url.href);
    const ok = await copyTextToClipboard({ text: url.href });
    if (ok) {
      antdMessage.success("Copied link to message.");
    } else {
      antdMessage.error("Unable to copy message link.");
    }
  }

  function render_editing_status(is_editing: boolean) {
    let text;

    const other_editors = Array.isArray(editingState)
      ? editingState.filter((id) => id !== account_id)
      : [];
    const otherCount = other_editors.length;

    if (is_editing) {
      if (otherCount === 1) {
        // This user and someone else is also editing
        text = (
          <>
            {`WARNING: ${get_user_name(other_editors[0])} is also editing this! `}
            <b>Simultaneous editing of messages is not supported.</b>
          </>
        );
      } else if (otherCount > 1) {
        // Multiple other editors
        text = `${otherCount} other users are also editing this!`;
      } else if (history_size !== historyEntries.length && new_changes) {
        text = `${editor_name} has updated this message. Esc to discard your changes and see theirs`;
      } else {
        if (IS_TOUCH) {
          text = "You are now editing ...";
        } else {
          text = "You are now editing ... Shift+Enter to submit changes.";
        }
      }
    } else {
      if (otherCount === 1) {
        // One person is editing
        text = `${get_user_name(other_editors[0])} is editing this message`;
      } else if (otherCount > 1) {
        // Multiple editors
        text = `${otherCount} people are editing this message`;
      } else if (newest_content(message).trim() === "") {
        text = `Deleted by ${editor_name}`;
      }
    }

    if (text == null) {
      text = `Last edit by ${editor_name}`;
    }

    if (
      !is_editing &&
      otherCount === 0 &&
      newest_content(message).trim() !== ""
    ) {
      const edit = "Last edit ";
      const name = ` by ${editor_name}`;
      const msg_date = firstHistoryEntry?.date;
      return (
        <div
          style={{
            color: UI_COLORS.muted,
            fontSize: "14px" /* matches Reply button */,
          }}
        >
          {edit}{" "}
          {msg_date != null ? (
            <TimeAgo date={new Date(msg_date)} />
          ) : (
            "unknown time"
          )}{" "}
          {name}
        </div>
      );
    }
    return (
      <div style={{ color: UI_COLORS.muted }}>
        {text}
        {queuedMessageEditHelpText ? (
          <div style={{ marginTop: "5px" }}>{queuedMessageEditHelpText}</div>
        ) : null}
        {is_editing ? (
          <span style={{ margin: "10px 10px 0 10px", display: "inline-block" }}>
            <Button onClick={on_cancel}>Cancel</Button>
            <Gap />
            <Button onClick={() => saveEditedMessage()} type="primary">
              Save (shift+enter)
            </Button>
          </span>
        ) : undefined}
      </div>
    );
  }

  function edit_message() {
    if (project_id == null || path == null || actions == null) {
      // no editing functionality or not in a project with a path.
      return;
    }
    actions.setEditing(message, true);
    const latest = newest_content(message);
    set_edited_message(latest);
    edited_message_ref.current = latest;
    setAutoFocusEdit(true);
    scroll_into_view?.();
  }

  function confirm_delete_message() {
    if (!actions) {
      return;
    }
    const preview = newest_content(message).trim().replace(/\s+/g, " ");
    const snippet =
      preview.length > 0
        ? preview.length > 120
          ? `${preview.slice(0, 117)}...`
          : preview
        : null;
    Modal.confirm({
      title: snippet ? `Delete message "${snippet}"?` : "Delete message?",
      content:
        "This removes the message from the current chat for everyone. It remains available in TimeTravel.",
      okText: "Delete",
      okType: "danger",
      cancelText: "Cancel",
      onOk: () => {
        const deleted = actions.deleteMessage(message);
        if (!deleted) {
          antdMessage.error("Deleting this message failed.");
          return;
        }
        antdMessage.success("Message deleted.");
      },
    });
  }

  function avatar_column() {
    let style: CSSProperties = {};
    if (!is_prev_sender) {
      style.marginTop = "22px";
    } else {
      style.marginTop = "5px";
    }

    if (!is_thread_body) {
      if (is_viewers_message) {
        style.marginLeft = AVATAR_MARGIN_LEFTRIGHT;
      } else {
        style.marginRight = AVATAR_MARGIN_LEFTRIGHT;
      }
    }

    return (
      <Col key={0} flex="40px">
        <div style={style}>
          {showHumanAvatar ? (
            <Avatar size={24} account_id={senderId} />
          ) : undefined}
        </div>
      </Col>
    );
  }

  function renderCopyMessageButton() {
    return (
      <Tip
        placement={"top"}
        title={intl.formatMessage({
          id: "chat.message.copy_markdown.tooltip",
          defaultMessage: "Copy message as markdown",
          description:
            "Tooltip for button to copy chat message as markdown text",
        })}
      >
        <CopyButton
          markdown
          value={message_to_markdown(message, { includeHeader: false })}
          size="small"
          noText={true}
          style={{
            //color: is_viewers_message ? "white" : "#888",
            fontSize: "12px",
            marginTop: "-4px",
          }}
        />
      </Tip>
    );
  }

  function renderLinkMessageButton() {
    return (
      <Tip
        placement={"top"}
        title={intl.formatMessage({
          id: "chat.message.copy_link.tooltip",
          defaultMessage: "Copy a direct link to this message.",
          description:
            "Tooltip for button to copy URL link to specific chat message",
        })}
      >
        <Button
          onClick={() => {
            void copyMessageLink();
          }}
          size="small"
          type={"text"}
          style={{
            //color: is_viewers_message ? "white" : "#888",
            fontSize: "12px",
            marginTop: "-4px",
          }}
        >
          <Icon name="link" />
        </Button>
      </Tip>
    );
  }

  function renderLLMFeedbackButtons() {
    if (isLLMThread) return;

    const feedback =
      typeof feedbackMap?.get === "function"
        ? feedbackMap.get(account_id)
        : feedbackMap?.[account_id];
    const otherFeedback =
      isLLMThread && msgWrittenByLLM
        ? 0
        : typeof feedbackMap?.size === "number"
          ? feedbackMap.size
          : Array.isArray(feedbackMap)
            ? feedbackMap.length
            : feedbackMap && typeof feedbackMap === "object"
              ? Object.keys(feedbackMap).length
              : 0;
    const showOtherFeedback = otherFeedback > 0;

    const iconColor = showOtherFeedback ? UI_COLORS.link : UI_COLORS.secondary;
    return (
      <Tip
        placement={"top"}
        title={
          !showOtherFeedback
            ? "Like this"
            : () => {
                return (
                  <div>
                    {Object.keys(
                      typeof feedbackMap?.toJS === "function"
                        ? feedbackMap.toJS()
                        : (feedbackMap ?? {}),
                    ).map((account_id) => (
                      <div key={account_id} style={{ marginBottom: "2px" }}>
                        <Avatar size={24} account_id={account_id} />{" "}
                        <User account_id={account_id} />
                      </div>
                    ))}
                  </div>
                );
              }
        }
      >
        <Button
          size="small"
          type={feedback ? "dashed" : "text"}
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: "4px",
            color: iconColor,
          }}
          onClick={() => {
            actions?.feedback(message, feedback ? null : "positive");
          }}
        >
          {showOtherFeedback ? (
            <Badge count={otherFeedback} color={UI_COLORS.link} size="small">
              <Icon
                name="thumbs-up"
                style={{ color: UI_COLORS.link, fontSize: 14 }}
              />
            </Badge>
          ) : (
            <Icon name="thumbs-up" style={{ fontSize: 14, color: iconColor }} />
          )}
        </Button>
      </Tip>
    );
  }

  function renderMessageHeader(lighten) {
    if (isCodexAgentMessage) return null;
    return (
      <div
        style={{
          ...lighten,
          display: "flex",
          alignItems: "center",
          marginBottom: "4px",
        }}
      >
        <Time
          message={message}
          edit={showEditButton ? edit_message : undefined}
        />
        {useCodexSelectToolbar && codexOverflowMenuLocation === "header" ? (
          <span style={{ marginLeft: "auto" }}>
            {renderCodexOverflowMenu()}
          </span>
        ) : null}
      </div>
    );
  }

  function canReadAloud() {
    return (
      msgWrittenByLLM &&
      !effectiveGenerating &&
      !!renderedMessageMarkdown.trim()
    );
  }

  function readMessageAloud() {
    requestChatReadAloud({
      paneId: speechPaneId,
      value: renderedMessageMarkdown,
      projectId: project_id,
      path,
      threadId: messageThreadId,
      messageId: field<string>(message, "message_id") ?? `${date}`,
    });
  }

  function renderReadAloudButton() {
    if (!canReadAloud()) {
      return null;
    }
    return (
      <ChatReadAloudButton
        key="read-aloud"
        value={renderedMessageMarkdown}
        projectId={project_id}
        path={path}
        threadId={messageThreadId}
        messageId={field<string>(message, "message_id") ?? `${date}`}
      />
    );
  }

  async function openGitBrowserFromMessage(commitHash?: string) {
    const requestId = ++gitOpenRequest.current;
    try {
      const cwdOverride = await resolveGitTurnDirectory({
        events: codexPreviewLog.events,
        fallback: activityBasePath,
        loadEvents:
          project_id && logStore && logKey
            ? async () => {
                const cn = await webapp_client.conat_client.projectConat({
                  project_id,
                  caller: "message.openGitBrowserFromMessage",
                });
                const kv = cn.sync.akv<any[]>({ project_id, name: logStore });
                return await kv.get(logKey);
              }
            : undefined,
      });
      if (gitOpenRequest.current !== requestId) return;
      const request = resolveMessageGitBrowserRequest({
        messageThreadId,
        date,
        activityBasePath: cwdOverride,
        renderedMessageValue,
        commitHash,
      });
      if (onOpenGitBrowser) onOpenGitBrowser(request);
      else {
        setOpenCommitCwd(cwdOverride);
        setOpenCommitHash(request.commitHash);
        setOpenCommitSelectionRequestToken((current) => current + 1);
      }
    } catch (error) {
      if (gitOpenRequest.current === requestId)
        antdMessage.error(`Unable to load the turn's Git context: ${error}`);
    }
  }

  function renderMessageActions() {
    if (useCodexSelectToolbar) {
      return renderCodexMessageActions();
    }
    const buttons: ReactNode[] = [];

    const readAloud = renderReadAloudButton();
    if (readAloud) buttons.push(readAloud);

    const llmFeedbackButton = renderLLMFeedbackButtons();
    if (llmFeedbackButton) {
      buttons.push(<span key="like">{llmFeedbackButton}</span>);
    }
    buttons.push(<span key="copy">{renderCopyMessageButton()}</span>);
    buttons.push(<span key="link">{renderLinkMessageButton()}</span>);

    if (allowReply && !replying && actions) {
      buttons.push(
        <Tooltip
          key="reply"
          placement="bottom"
          title={
            isLLMThread
              ? "Reply to this AI thread, sending the thread as context."
              : "Reply to this thread."
          }
        >
          <Button
            type="text"
            size="small"
            style={{ color: UI_COLORS.muted }}
            onClick={() => {
              setReplying(true);
              setAutoFocusReply(true);
            }}
          >
            <Icon name="reply" /> Reply
            {isLLMThread ? " to AI" : ""}
          </Button>
        </Tooltip>,
      );
    }

    const historySize = history_size;
    if (historySize > 1) {
      buttons.push(
        <Tip
          key="history"
          title="Message History"
          tip={`${show_history ? "Hide" : "Show"} history of edits.`}
        >
          <Button
            size="small"
            type={show_history ? "primary" : "text"}
            icon={<Icon name="history" />}
            onClick={() => {
              set_show_history(!show_history);
              scroll_into_view?.();
            }}
          >
            {show_history ? "Hide" : "History"}
          </Button>
        </Tip>,
      );
    }

    if (showEditButton) {
      buttons.push(
        <Tip
          key="edit"
          title={
            <>
              Edit this message. You can edit <b>any</b> past message using this
              button. Fix other people's typos. All versions are stored.
            </>
          }
          placement="bottom"
        >
          <Button
            size="small"
            type="text"
            style={{ color: UI_COLORS.muted }}
            onClick={edit_message}
            icon={<Icon name="pencil" />}
          ></Button>
        </Tip>,
      );
    }

    if (showDeleteButton) {
      buttons.push(
        <Tip
          key="delete"
          title="Delete this message from the current chat. It remains available in TimeTravel."
          placement="bottom"
        >
          <Button
            size="small"
            type="text"
            danger
            onClick={confirm_delete_message}
            icon={<Icon name="trash" />}
          />
        </Tip>,
      );
    }

    if (isCodexAgentMessage) {
      buttons.push(
        <Tooltip key="git-browser" placement="bottom" title="Open git browser">
          <Button
            size="small"
            type="text"
            style={{ color: UI_COLORS.muted }}
            onClick={() => void openGitBrowserFromMessage()}
            icon={<Icon name="git" />}
          />
        </Tooltip>,
      );
    }

    if (isLLMThread && msgWrittenByLLM) {
      buttons.push(
        <span key="feedback-llm">
          <AIFeedback actions={actions} message={message} />
        </span>,
      );
    }
    buttons.push(
      <Tooltip key="focus" placement="top" title="Focus this message">
        <Button
          size="small"
          type="text"
          style={getFocusMessageButtonStyle()}
          aria-label="Focus this message"
          aria-haspopup="dialog"
          onClick={openZenMessage}
        >
          <Icon name="expand-arrows" />
        </Button>
      </Tooltip>,
    );

    if (!buttons.length) {
      return null;
    }

    return (
      <div data-testid="chat-message-actions" style={MESSAGE_ACTIONS_STYLE}>
        {buttons}
      </div>
    );
  }

  function getCodexActivityToggle() {
    if (
      !showCodexActivity ||
      effectiveGenerating ||
      !onExpandedCodexActivityChange
    )
      return;
    const hasVisibleCompletedActivity =
      inlineCodexActivityMode === "completed" &&
      Array.isArray(completedCodexActivityBlocks) &&
      completedCodexActivityBlocks.length > 0;
    const showActivityButtonState = resolveCodexShowActivityButtonState({
      allowAsyncCompletedCodexActivityLoad,
      // Human/peer activity remains available even when the agent log was
      // pruned or cannot be loaded.
      hasVisibleCompletedActivity:
        hasVisibleCompletedActivity || !!activitySteers?.length,
      hasLoadedActivityEvents:
        Array.isArray(codexPreviewLog.events) &&
        codexPreviewLog.events.length > 0,
      hasLogRef: codexPreviewLog.hasLogRef,
      loadState: codexPreviewLog.loadState,
    });
    return {
      expanded: expandedCodexActivity,
      label: expandedCodexActivity
        ? "Hide activity"
        : showActivityButtonState.label,
      loading: !expandedCodexActivity && showActivityButtonState.loading,
      disabled: !expandedCodexActivity && showActivityButtonState.disabled,
      onToggle: () => onExpandedCodexActivityChange(!expandedCodexActivity),
    };
  }

  // Actions shown as footer icons are left out of the overflow menu.
  function getCodexOverflowItems({
    footer = false,
  }: { footer?: boolean } = {}): MenuItems {
    const overflowItems: MenuItems = [
      {
        key: "info",
        label: "Info",
        onClick: () => {
          const configValue = (key: keyof CodexThreadConfig) =>
            (threadCodexConfig as any)?.get?.(key) ?? threadCodexConfig?.[key];
          const details = [
            ["Model", configValue("model") ?? isLLMThread],
            ["Thinking", configValue("reasoning")],
            [
              "Speed",
              configValue("serviceTier") === "fast" ? "Fast" : "Standard",
            ],
            ["Payment", configValue("paymentSource") ?? "Automatic"],
            [
              "Billed to",
              (() => {
                const id = `${field(message, "acp_account_id") ?? ""}`.trim();
                if (!id) return undefined;
                return id === account_id ? "You" : get_user_name(id);
              })(),
            ],
            ["Working directory", configValue("workingDirectory")],
          ].filter((entry) => entry[1]);
          Modal.info({
            title: "Agent response info",
            content: (
              <dl
                style={{
                  display: "grid",
                  gridTemplateColumns: "auto 1fr",
                  gap: "6px 14px",
                }}
              >
                <dt>Started</dt>
                <dd style={{ margin: 0 }}>
                  <TimeAgo date={new Date(acpStartedAtMs ?? date)} />
                </dd>
                {details.flatMap(([label, value]) => [
                  <dt key={`${label}-label`}>{label}</dt>,
                  <dd key={`${label}-value`} style={{ margin: 0 }}>
                    {`${value}`}
                  </dd>,
                ])}
              </dl>
            ),
          });
        },
      },
      ...(footer
        ? []
        : [
            {
              key: "copy-whole",
              label: "Copy whole message",
              onClick: () => {
                void copyMessageMarkdown();
              },
            },
          ]),
      {
        key: "copy-link",
        label: "Link to message",
        onClick: () => {
          void copyMessageLink();
        },
      },
    ];

    if (canSendPostedMessage) {
      overflowItems.unshift({
        key: "send-posted-to-agent",
        label: "Send to agent",
        onClick: sendPostedMessage,
      });
    }

    if (!read_only) {
      overflowItems.push({
        key: "git-browser",
        label: "Open git browser",
        onClick: () => void openGitBrowserFromMessage(),
      });
    }

    if (!footer) {
      overflowItems.push({
        key: "focus",
        label: "Focus message",
        onClick: () => openZenMessage(),
      });
    }

    if (acpPrompt.trim()) {
      overflowItems.push({
        key: "agent-prompt",
        label: "Full agent prompt",
        onClick: () => setShowAcpPromptModal(true),
      });
    }

    if (allowReply && !replying && actions) {
      overflowItems.push({
        key: "reply",
        label: isLLMThread ? "Reply to AI thread" : "Reply to thread",
        onClick: () => {
          setReplying(true);
          setAutoFocusReply(true);
        },
      });
    }

    if (history_size > 1) {
      overflowItems.push({
        key: "history",
        label: show_history ? "Hide history" : "Show history",
        onClick: () => {
          set_show_history(!show_history);
          scroll_into_view?.();
        },
      });
    }

    if (showDeleteButton) {
      overflowItems.push({
        key: "delete",
        label: <span style={{ color: UI_COLORS.danger }}>Delete message</span>,
        onClick: confirm_delete_message,
      });
    }

    if (showEditButton) {
      overflowItems.splice(Math.min(overflowItems.length, 2), 0, {
        key: "edit",
        label: "Edit message",
        onClick: edit_message,
      });
    }

    return overflowItems;
  }

  function renderCodexOverflowMenu({ footer = false } = {}) {
    const overflowItems = getCodexOverflowItems({ footer });
    if (overflowItems.length === 0) return null;
    return (
      <DropdownMenu
        items={overflowItems}
        title={<Icon name="ellipsis-vertical" />}
        size={footer ? undefined : "small"}
        style={
          footer
            ? { ...CODEX_FOOTER_BUTTON_STYLE, width: 32, paddingInline: 0 }
            : { color: UI_COLORS.muted }
        }
        ariaLabel="More message actions"
      />
    );
  }

  function renderCodexMessageActions() {
    if (codexOverflowMenuLocation !== "footer") return null;
    const buttons: ReactNode[] = [
      <Tooltip key="copy" placement="bottom" title="Copy message">
        <Button
          aria-label="Copy message"
          icon={<Icon name="copy" />}
          onClick={() => void copyMessageMarkdown()}
          style={CODEX_FOOTER_BUTTON_STYLE}
          type="text"
        />
      </Tooltip>,
    ];
    if (!lite && canReadAloud()) {
      buttons.push(
        <Tooltip key="read-aloud" placement="bottom" title="Read aloud">
          <Button
            aria-label="Read aloud"
            icon={<Icon name="sound-outlined" />}
            onClick={readMessageAloud}
            style={CODEX_FOOTER_BUTTON_STYLE}
            type="text"
          />
        </Tooltip>,
      );
    }
    buttons.push(
      <Tooltip key="focus" placement="bottom" title="Focus message">
        <Button
          aria-label="Focus message"
          aria-haspopup="dialog"
          icon={<Icon name="expand-arrows" />}
          onClick={openZenMessage}
          style={CODEX_FOOTER_BUTTON_STYLE}
          type="text"
        />
      </Tooltip>,
    );
    buttons.push(
      <span key="more">{renderCodexOverflowMenu({ footer: true })}</span>,
    );
    // In a shared agent, say when someone else's credentials paid for this
    // turn; your own turns (the usual case) show nothing.
    const billedTo = `${field(message, "acp_account_id") ?? ""}`.trim();
    if (billedTo && billedTo !== account_id) {
      buttons.push(
        <span
          key="billed-to"
          style={{ color: UI_COLORS.muted, fontSize: 12, marginLeft: 6 }}
        >
          billed to {get_user_name(billedTo) || "a collaborator"}
        </span>,
      );
    }

    return (
      <div
        data-testid="chat-message-actions"
        style={CODEX_FOOTER_ACTIONS_STYLE}
      >
        {buttons}
      </div>
    );
  }

  function renderSelectableMarkdownBody({
    value,
    message_class,
    style,
  }: {
    value: string;
    message_class?: string;
    style?: CSSProperties;
  }) {
    return (
      <div className={message_class} data-chat-selectable-message="true">
        <PagedText value={value}>
          {(part) => (
            <EditableMarkdown
              value={formatMarkdownPage(
                part,
                is_viewers_message ? undefined : linkifyCommitHashes,
              )}
              read_only
              enableUpload={false}
              font_size={font_size}
              minimal
              hidePath
              disableWindowing
              noVfill
              showEditBar={false}
              height="auto"
              autoMinHeight={0}
              style={{
                ...SELECTABLE_MARKDOWN_STYLE,
                backgroundColor: "transparent",
                minHeight: 0,
                ...style,
              }}
              pageStyle={{
                padding: 0,
                background: "transparent",
                minWidth: "100%",
                overflowX: "visible",
              }}
            />
          )}
        </PagedText>
      </div>
    );
  }

  function renderCodexSectionChrome({
    label,
    accentColor,
    borderColor,
    action,
    children,
  }: {
    label: string;
    accentColor: string;
    borderColor: string;
    action?: ReactNode;
    children: ReactNode;
  }) {
    return (
      <div
        style={{
          marginTop: 10,
          padding: "10px 12px 12px 12px",
          borderRadius: 12,
          border: `1px solid ${borderColor}`,
        }}
      >
        <div
          style={{
            marginBottom: 10,
            minHeight: 24,
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
          }}
        >
          <span
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 8,
              fontSize: `${Math.max((font_size ?? 14) - 2, 11)}px`,
              fontWeight: 600,
              letterSpacing: "0.03em",
              textTransform: "uppercase",
              color: accentColor,
            }}
          >
            {label}
          </span>
          {action}
        </div>
        {children}
      </div>
    );
  }

  function renderInterleavedCodexBody({
    openCommitFromMessage,
    showQuotaHelp = true,
  }: {
    openCommitFromMessage: (e: any) => void;
    showQuotaHelp?: boolean;
  }) {
    const lastAgentText = lastTimelineAgentText(timelineRows);
    const body = (
      <div onClickCapture={openCommitFromMessage}>
        <TurnActivityTimeline rows={timelineRows} context={timelineContext} />
        {showQuotaHelp ? (
          <CodexQuotaHelp
            message={lastAgentText}
            projectId={project_id}
            isError={showCodexQuotaHelp}
            onSubscriptionConnected={onSubscriptionConnected}
          />
        ) : null}
      </div>
    );
    // Keep the same wrapper during and after streaming so completion does not
    // remount the rows, clear a selection, or insert a heading above the reader.
    return renderCodexSectionChrome({
      label: "Agent activity",
      accentColor: UI_COLORS.secondary,
      borderColor: UI_COLORS.border,
      children: body,
    });
  }

  function renderMessageBody({ message_class }) {
    if (
      claudeSignInExpired &&
      project_id &&
      threadLookup.threadLookupKey &&
      claudeSubscriptionCredentialId
    ) {
      const canRetry =
        !!acpResubmitParentMessage &&
        sender_is_viewer(account_id, acpResubmitParentMessage);
      return (
        <ClaudeSignInRecovery
          key={`${account_id}:${project_id}:${acpResubmitParentMessageId}`}
          projectId={project_id}
          threadKey={threadLookup.threadLookupKey}
          credentialId={claudeSubscriptionCredentialId}
          details={renderedMessageValue}
          onRetry={canRetry ? resubmitToAgent : undefined}
          resumesItself={() =>
            claudeTurnResumesItself(
              threadLookup.threadId
                ? actions?.getMessagesInThread(threadLookup.threadId)
                : undefined,
              field<string>(message, "message_id"),
            )
          }
        />
      );
    }
    if (
      unavailableModel &&
      project_id &&
      acpResubmitParentMessage &&
      sender_is_viewer(account_id, acpResubmitParentMessage)
    ) {
      return (
        <CodexModelRecovery
          key={`${account_id}:${project_id}:${acpResubmitParentMessageId}:${unavailableModel}`}
          projectId={project_id}
          failedModel={unavailableModel}
          details={renderedMessageValue}
          subscriptionTarget={
            messageThreadId &&
            actions?.getCodexConfig(messageThreadId)?.paymentSource ===
              "subscription"
              ? { accountId: account_id, threadKey: messageThreadId }
              : undefined
          }
          onRetry={recoverModel}
        />
      );
    }
    const value = renderedMessageMarkdown;
    const suppressPlaceholderBody = shouldSuppressAcpPlaceholderBody({
      value,
      showCodexActivity,
    });
    const inlineCodeLinks = field<InlineCodeLink[]>(
      message,
      "inline_code_links",
    );
    const shouldRenderInterleavedCodexActivityBody = showsActivityTimeline;
    const shouldRenderCompletedFinalResponse =
      inlineCodexActivityMode === "completed" &&
      shouldRenderInterleavedCodexActivityBody &&
      !suppressPlaceholderBody &&
      value.trim().length > 0;
    const openResultFromMessage = (e: any) => {
      const target = e.target as HTMLElement | null;
      const anchor = target?.closest?.("a[href]") as HTMLAnchorElement | null;
      const href = anchor?.getAttribute("href");
      const hash = parseGitCommitLink(href);
      if (hash) {
        e.preventDefault();
        e.stopPropagation();
        void openGitBrowserFromMessage(hash);
        return;
      }
      if (!embeddingOptions.openFilesInWorkbench || !actions) return;
      // Human guidance keeps chat-relative navigation, including in activity.
      if (anchor?.closest(".cocalc-slate-guidance")) return;
      const file = projectFileTargetFromHref({
        href,
        projectId: project_id,
        basePath: activityBasePath,
      });
      if (!file) return;
      e.preventDefault();
      e.stopPropagation();
      openProjectFileResult(actions, {
        kind: "file",
        ...file,
        threadId: messageThreadId,
      });
    };
    const retainedSessionId = field<string>(message, "acp_thread_id");
    const stopRetainedWork = async () => {
      if (
        retainedWorkStopRequested ||
        !retainedSessionId ||
        !date ||
        !project_id ||
        !path
      ) {
        return;
      }
      setRetainedWorkStopRequested(true);
      let ok = false;
      try {
        const result = await webapp_client.conat_client.interruptAcp({
          project_id,
          threadId: retainedSessionId,
          chat: {
            project_id,
            path,
            sender_id: field<string>(message, "sender_id") ?? "",
            message_date: new Date(date).toISOString(),
            message_id: field<string>(message, "message_id"),
            thread_id: field<string>(message, "thread_id") ?? `${date}`,
            parent_message_id: field<string>(message, "parent_message_id"),
          },
        });
        ok = result?.ok === true;
      } catch {
        ok = false;
      }
      if (!ok) {
        setRetainedWorkStopRequested(false);
        antdMessage.error("Failed to stop outstanding Codex work.");
      }
    };

    return (
      <>
        {renderForkNotice()}
        <TurnSubjectHeader message={message} />
        {/* How this turn began: above its activity, not under it as it grows. */}
        {showCodexActivity && acpRecoveryCount ? (
          <div
            style={{
              color: UI_COLORS.muted,
              fontSize: `${Math.max((font_size ?? 14) - 2, 11)}px`,
              marginBottom: "8px",
              display: "flex",
              alignItems: "center",
              gap: "6px",
              flexWrap: "wrap",
            }}
          >
            <Icon name="history" />
            <span>
              Resumed automatically
              {acpRecoveryReason ? `: ${acpRecoveryReason}` : ""}. Attempt{" "}
              {acpRecoveryCount}.
            </span>
          </div>
        ) : null}
        <AgentMessageStatus
          show={showCodexActivity && !suppressInlineCodexActivity}
          activityToggle={getCodexActivityToggle()}
          generating={effectiveGenerating}
          durationLabel={durationLabel}
          lastActivityAtMs={lastCodexActivityAtMs}
          startedAtMs={acpStartedAtMs}
          fontSize={font_size}
          project_id={project_id}
          path={path}
          activityBasePath={activityBasePath}
          date={date}
          logRefs={{
            store: logStore,
            key: logKey,
            subject: logSubject,
            liveStream: liveLogStream,
          }}
          activityContext={{
            actions,
            message,
            messages,
            threadRootMs,
            threadId: messageThreadId,
            project_id,
            path,
          }}
          inlineCodeLinks={
            Array.isArray(inlineCodeLinks) ? inlineCodeLinks : undefined
          }
          deleteLog={codexPreviewLog.deleteLog}
          activityLiveStatus={codexPreviewLog.liveStatus}
          logEvents={effectiveGenerating ? undefined : codexPreviewLog.events}
          usageWarning={usageWarning}
          activeDescendantThreadIds={activeDescendantThreadIds}
          backgroundTerminalProcesses={backgroundTerminalProcesses}
          interruptRequested={retainedWorkStopRequested}
          onInterrupt={
            hasRetainedWork && !read_only && retainedSessionId
              ? stopRetainedWork
              : undefined
          }
          openDrawerToken={openActivityDrawerToken}
          focusAttentionId={focusAttentionId}
          jumpText={undefined}
          jumpToken={0}
          attachedSteers={attachedSteers}
          activitySteers={activitySteers}
          onOpenGitBrowser={
            isCodexAgentMessage ? openGitBrowserFromMessage : undefined
          }
          onDrawerOpenChange={setIsActivityDrawerOpen}
        />
        {suppressInlineCodexActivity ? (
          <AttachedSteerStatusList attachedSteers={attachedSteers} />
        ) : null}
        {shouldRenderInterleavedCodexActivityBody && !activityFeed
          ? renderInterleavedCodexBody({
              openCommitFromMessage: openResultFromMessage,
              showQuotaHelp: !shouldRenderCompletedFinalResponse,
            })
          : null}
        {shouldRenderInterleavedCodexActivityBody &&
        activityFeed &&
        !shouldRenderCompletedFinalResponse ? (
          <CodexQuotaHelp
            message={lastTimelineAgentText(timelineRows)}
            projectId={project_id}
            isError={showCodexQuotaHelp}
            onSubscriptionConnected={onSubscriptionConnected}
          />
        ) : null}
        {shouldRenderCompletedFinalResponse ? (
          renderCodexSectionChrome({
            label: "Final response",
            accentColor: UI_COLORS.link,
            borderColor: UI_COLORS.infoBg,
            action: (
              <CodexFinalResponseCopy
                value={value}
                projectId={project_id}
                path={path}
                threadId={messageThreadId}
                messageId={field<string>(message, "message_id") ?? `${date}`}
              />
            ),
            children: (
              <ContextualReply
                actions={actions}
                projectId={project_id ?? ""}
                path={path ?? ""}
                disabled={
                  read_only ||
                  !project_id ||
                  !path ||
                  !msgWrittenByLLM ||
                  !messageThreadId
                }
                source={{
                  kind: "message",
                  id: field<string>(message, "message_id") ?? `${date}`,
                  thread_id: messageThreadId ?? "",
                  title: "Assistant response",
                }}
              >
                <div onClickCapture={openResultFromMessage}>
                  {messageBodyMode === "select" ? (
                    renderSelectableMarkdownBody({
                      value,
                      message_class,
                      style: MARKDOWN_STYLE,
                    })
                  ) : (
                    <StaticMarkdown
                      format={
                        is_viewers_message ? undefined : linkifyCommitHashes
                      }
                      style={MARKDOWN_STYLE}
                      value={value}
                      className={message_class}
                      editorTheme={editorTheme}
                      highlightQuery={searchHighlight}
                      inlineCodeLinks={
                        Array.isArray(inlineCodeLinks)
                          ? inlineCodeLinks
                          : undefined
                      }
                      inlineCodeProjectRoot={activityBasePath}
                    />
                  )}
                  <CodexQuotaHelp
                    message={value}
                    projectId={project_id}
                    isError={showCodexQuotaHelp}
                    onSubscriptionConnected={onSubscriptionConnected}
                  />
                </div>
              </ContextualReply>
            ),
          })
        ) : !shouldRenderInterleavedCodexActivityBody &&
          !suppressPlaceholderBody &&
          value.trim().length > 0 ? (
          <ContextualReply
            actions={actions}
            projectId={project_id ?? ""}
            path={path ?? ""}
            disabled={
              read_only ||
              !project_id ||
              !path ||
              // Human messages in agent threads are quoted into guidance too.
              (!msgWrittenByLLM && !isCodexThread) ||
              !messageThreadId
            }
            source={{
              kind: "message",
              id: field<string>(message, "message_id") ?? `${date}`,
              thread_id: messageThreadId ?? "",
              title: msgWrittenByLLM
                ? "Assistant response"
                : `Message from ${senderName}`,
            }}
          >
            <div onClickCapture={openResultFromMessage}>
              {messageBodyMode === "select" ? (
                renderSelectableMarkdownBody({
                  value,
                  message_class,
                  style: MARKDOWN_STYLE,
                })
              ) : (
                <StaticMarkdown
                  format={is_viewers_message ? undefined : linkifyCommitHashes}
                  style={MARKDOWN_STYLE}
                  value={value}
                  className={message_class}
                  editorTheme={editorTheme}
                  highlightQuery={searchHighlight}
                  inlineCodeLinks={
                    Array.isArray(inlineCodeLinks) ? inlineCodeLinks : undefined
                  }
                  inlineCodeProjectRoot={activityBasePath}
                />
              )}
              <CodexQuotaHelp
                message={value}
                projectId={project_id}
                isError={showCodexQuotaHelp}
                onSubscriptionConnected={onSubscriptionConnected}
              />
            </div>
          </ContextualReply>
        ) : null}
        {!showCodexActivity ? (
          <AttachedSteerStatusList attachedSteers={attachedSteers} />
        ) : null}
        {renderResubmitToAgentButton()}
      </>
    );
  }

  function renderZenMessageDrawer() {
    if (!showZenMessage) return null;
    const value = renderedMessageMarkdown;
    // The subject the agent gave its turn, as the reader shows it.
    const zenSubject = isAcpAssistantMessage(message)
      ? readTurnMeta(message).subject
      : undefined;
    const inlineCodeLinks = field<InlineCodeLink[]>(
      message,
      "inline_code_links",
    );
    const openCommitFromMessage = (e: any) => {
      const target = e.target as HTMLElement | null;
      const anchor = target?.closest?.("a[href]") as HTMLAnchorElement | null;
      const hash = parseGitCommitLink(anchor?.getAttribute("href"));
      if (!hash) return;
      e.preventDefault();
      e.stopPropagation();
      void openGitBrowserFromMessage(hash);
    };
    return (
      <Drawer
        title={
          zenSubject ? (
            <span>
              {zenSubject}{" "}
              <span style={{ color: UI_COLORS.muted, fontWeight: 400 }}>
                · {senderName}
              </span>
            </span>
          ) : (
            senderName
          )
        }
        open={showZenMessage}
        onClose={closeZenMessage}
        placement="right"
        width="100vw"
        destroyOnHidden
      >
        <div
          style={{ maxWidth: 960, margin: "0 auto", padding: "0 8px 24px 8px" }}
        >
          <div onClickCapture={openCommitFromMessage}>
            {messageBodyMode === "select" ? (
              renderSelectableMarkdownBody({
                value,
                style: { fontSize: `${font_size ?? 14}px` },
              })
            ) : (
              <StaticMarkdown
                format={is_viewers_message ? undefined : linkifyCommitHashes}
                style={{ fontSize: `${font_size ?? 14}px` }}
                value={value}
                editorTheme={editorTheme}
                highlightQuery={searchHighlight}
                inlineCodeLinks={
                  Array.isArray(inlineCodeLinks) ? inlineCodeLinks : undefined
                }
                inlineCodeProjectRoot={activityBasePath}
              />
            )}
          </div>
        </div>
      </Drawer>
    );
  }

  function renderEditingMeta() {
    if (isEditing) {
      return null;
    }
    const showEditingStatus =
      history_size > 1 ||
      (Array.isArray(editingState) && editingState.length > 0);
    if (!showEditingStatus) {
      return null;
    }
    return (
      <div style={{ marginTop: "6px" }}>{render_editing_status(isEditing)}</div>
    );
  }

  function renderForkNotice() {
    const navigation = resolveForkThreadNavigation({ actions, message });
    if (!navigation.fragment) return null;
    return (
      <div style={{ marginBottom: 6 }}>
        <Button
          type="link"
          size="small"
          style={{ padding: 0 }}
          onClick={(event) => {
            event.stopPropagation();
            if (navigation.threadKey) {
              selectThreadByUser(actions, navigation.threadKey);
            }
            if (navigation.fragment) {
              // Defer so thread selection doesn't immediately clear the fragment.
              setTimeout(() => actions?.setFragment?.(navigation.fragment), 0);
            }
          }}
        >
          Forked from {navigation.title || "another chat"} →
        </Button>
      </div>
    );
  }

  function contentColumn() {
    const mainXS =
      fullWidthContent || (mode === "standalone" && !showHumanAvatar)
        ? 24
        : mode === "standalone"
          ? undefined
          : 22;

    const colors = message_colors(notFromSender ? "" : account_id, message);
    const { color, lighten, message_class } = colors;
    const background = usePromptLayout ? UI_COLORS.inset : colors.background;

    const marginTop =
      !is_prev_sender && usePromptLayout ? MARGIN_TOP_VIEWER : "5px";

    const padding = { paddingTop: 9, paddingLeft: 9, paddingRight: 9 };
    const messageStyle: CSSProperties = {
      color,
      background,
      wordWrap: "break-word",
      borderRadius: "5px",
      marginTop,
      fontSize: `${font_size}px`,
      paddingBottom: 9,
      ...padding,
      ...(usePromptLayout && mode === "standalone" && !narrow
        ? { marginLeft: VIEWER_MESSAGE_LEFT_MARGIN }
        : undefined),
      ...(mode === "sidechat"
        ? { marginLeft: "5px", marginRight: "5px" }
        : undefined),
      ...(selected
        ? { boxShadow: `inset 3px 0 0 ${UI_COLORS.success}` }
        : undefined),
    } as const;

    return (
      <Col
        key={1}
        xs={mainXS}
        flex={mode === "standalone" && showHumanAvatar ? "auto" : undefined}
      >
        {!rpcAttribution &&
        !isCodexAgentMessage &&
        !is_prev_sender &&
        !is_viewers_message &&
        senderId ? (
          <div
            style={{ display: "flex", margin: "10px 0 -10px 0" }}
            onClick={() => {
              const d = dateValue(message);
              if (d != null) actions?.setFragment(d);
            }}
          >
            <Name sender_name={senderName} />
          </div>
        ) : null}
        <div style={messageStyle} className="smc-chat-message">
          {renderMessageHeader(lighten)}
          {messageBodyMode === "edit"
            ? renderEditMessage()
            : withMessageFileContext(renderMessageBody({ message_class }))}
          {renderEditingMeta()}
          <ArtifactFeedbackNotice value={field(message, "artifact_feedback")} />
          {!showArtifactCardsBelowMessage(turnActivity) ? null : (
            <ArtifactCards
              actions={actions}
              threadId={field<string>(message, "thread_id")}
              messageId={field<string>(message, "message_id")}
            />
          )}
          {renderMessageActions()}
        </div>
        {renderHistory()}
        {renderComposeReply()}
      </Col>
    );
  }

  function renderHistory() {
    if (!show_history) return;
    return (
      <div>
        <HistoryTitle />
        <History history={historyEntries} user_map={user_map} />
        <HistoryFooter />
      </div>
    );
  }

  function saveEditedMessage(submittedValue?: string): void {
    if (actions == null) return;
    const mentionSubstituted = submitMentionsRef.current?.({
      chat: `${date}`,
      thread: field<string>(message, "thread_id"),
    });
    const mesg = resolveEditedMessageForSave(
      mentionSubstituted,
      submittedValue,
      edited_message_ref.current,
    );
    const value = newest_content(message);
    if (mesg !== value) {
      set_edited_message(mesg);
      actions.sendEdit(message, mesg);
    } else {
      actions.setEditing(message, false);
    }
  }

  function on_cancel(): void {
    set_edited_message(newest_content(message));
    if (actions == null) return;
    actions.setEditing(message, false);
    actions.deleteDraft(date);
  }

  function renderEditMessage() {
    if (project_id == null || path == null || actions?.syncdb == null) {
      // should never get into this position
      // when null.
      return;
    }
    return (
      <div>
        <ChatInput
          projectId={project_id}
          path={path}
          fontSize={font_size}
          autoFocus={autoFocusEdit}
          cacheId={`${path}${project_id}${date}`}
          input={edited_message}
          submitMentionsRef={submitMentionsRef}
          on_send={(value) => saveEditedMessage(value)}
          height={"auto"}
          autoGrowMinHeight={EDIT_MARKDOWN_MIN_HEIGHT}
          unboundedAutoGrow
          clampAutoGrowToHost={false}
          syncdb={actions.syncdb}
          date={date}
          onChange={(value) => {
            set_edited_message(value);
            edited_message_ref.current = value;
          }}
        />
        <div style={{ marginTop: "10px", display: "flex" }}>
          <Button
            style={{ marginRight: "5px" }}
            onClick={() => {
              actions?.setEditing(message, false);
              actions?.deleteDraft(date);
            }}
          >
            {intl.formatMessage(labels.cancel)}
          </Button>
          <Button type="primary" onClick={() => saveEditedMessage()}>
            <Icon name="save" /> Save Edited Message
          </Button>
        </div>
      </div>
    );
  }

  function sendReply(reply?: string) {
    if (actions == null) return;
    if (!reply && !replyMentionsRef.current?.(undefined, true)) {
      reply = replyMessageRef.current;
    }
    const sent = actions.sendReply({
      message:
        typeof (message as any)?.toJS === "function"
          ? (message as any).toJS()
          : message,
      reply,
      submitMentionsRef: replyMentionsRef,
    });
    if (!sent) {
      return;
    }
    setReplying(false);
    actions.scrollToIndex(index);
  }

  function sendGitBrowserAgentPrompt(
    prompt: string,
    options?: {
      title?: string;
      workingDirectory?: string;
      preserveThread?: boolean;
    },
  ) {
    if (actions == null) return;
    sendGitCommitAgentTurn({
      actions,
      prompt,
      targetThreadKey: messageThreadId,
      defaultNewThreadSetup: getDefaultNewThreadSetup(),
      title: options?.title,
      preserveThread: options?.preserveThread,
      workingDirectory: options?.workingDirectory ?? activityBasePath,
    });
  }

  function logGitBrowserDirectCommit({
    hash,
    subject,
  }: {
    hash: string;
    subject: string;
  }) {
    if (actions == null || !messageThreadId) return;
    const commit = `${hash ?? ""}`.trim();
    if (!commit) return;
    const lines = ["Committed manually.", `Commit: ${commit}`];
    if (`${subject ?? ""}`.trim()) {
      lines.push(`Subject: ${subject.trim()}`);
    }
    actions.sendChat({
      extraInput: lines.join("\n"),
      reply_thread_id: messageThreadId,
      preserveSelectedThread: true,
      skipModelDispatch: true,
    });
  }

  function findCommitInCurrentChat(query: string) {
    if (actions == null || !project_id || !path) return;
    void findInChatAndOpenFirstResult({ actions, project_id, path, query });
    setOpenCommitHash(undefined);
  }

  function openActivityFromGitBrowser() {
    setOpenCommitHash(undefined);
    setOpenActivityDrawerToken((n) => (n ?? 0) + 1);
  }

  function renderComposeReply() {
    if (!replying) return;

    if (project_id == null || path == null || actions?.syncdb == null) {
      // should never get into this position
      // when null.
      return;
    }

    const replyThreadKey = messageThreadId ?? `${date}`;
    const replyDate = stableDraftKeyFromThreadKey(replyThreadKey);
    let input;
    let moveCursorToEndOfLine = false;
    if (isLLMThread) {
      input = "";
    } else {
      const replying_to = firstHistoryEntry?.author_id;
      if (!replying_to || replying_to == account_id) {
        input = "";
      } else {
        input = `<span class="user-mention" account-id=${replying_to} >@${editor_name}</span> `;
        moveCursorToEndOfLine = autoFocusReply;
      }
    }
    return (
      <div style={{ marginLeft: mode === "standalone" ? "30px" : "0" }}>
        <ChatInput
          projectId={project_id}
          path={path}
          fontSize={font_size}
          autoFocus={autoFocusReply}
          moveCursorToEndOfLine={moveCursorToEndOfLine}
          style={{
            borderRadius: "8px",
            height: "auto" /* for some reason the default 100% breaks things */,
          }}
          cacheId={`${path}${project_id}${date}-reply`}
          input={input}
          submitMentionsRef={replyMentionsRef}
          on_send={sendReply}
          height={"auto"}
          syncdb={actions.syncdb}
          date={replyDate}
          onChange={(value) => {
            replyMessageRef.current = value;
          }}
          placeholder={"Reply to the above message..."}
        />
        <div style={{ margin: "5px 0", display: "flex" }}>
          <Button
            style={{ marginRight: "5px" }}
            onClick={() => {
              setReplying(false);
              actions?.deleteDraft(replyDate);
            }}
          >
            <CancelText />
          </Button>
          <Tooltip title="Send Reply (shift+enter)">
            <Button
              onClick={() => {
                sendReply();
              }}
              type="primary"
            >
              <Icon name="reply" /> Reply
            </Button>
          </Tooltip>
        </div>
      </div>
    );
  }

  function getStyleBase(): CSS {
    if (threadViewMode) {
      return THREAD_STYLE_SINGLE;
    }
    if (!is_thread_body) {
      if (is_thread) {
        return THREAD_STYLE_TOP;
      } else {
        return THREAD_STYLE_SINGLE;
      }
    } else if (allowReply) {
      return THREAD_STYLE_BOTTOM;
    } else {
      return THREAD_STYLE;
    }
  }

  function getStyle(): CSS {
    switch (mode) {
      case "standalone":
        return {
          ...getStyleBase(),
          ...(narrow ? { marginLeft: 4, marginRight: 4, paddingLeft: 0 } : {}),
          opacity: dim ? 0.45 : 1,
        };
      case "sidechat":
        return {
          ...getStyleBase(),
          marginLeft: "5px",
          marginRight: "5px",
          paddingLeft: "0",
          opacity: dim ? 0.45 : 1,
        };
      default:
        unreachable(mode);
        return getStyleBase();
    }
  }

  function renderCols(): React.JSX.Element[] | React.JSX.Element {
    if (fullWidthContent) return contentColumn();
    switch (mode) {
      case "standalone":
        return showHumanAvatar
          ? [avatar_column(), contentColumn()]
          : contentColumn();

      case "sidechat":
        return [BLANK_COLUMN(2), contentColumn()];

      default:
        unreachable(mode);
        return contentColumn();
    }
  }

  // Posted messages the viewer can still edit and send (not while editing).
  const isOwnPendingPost =
    canMovePostedMessageToAgent(message) &&
    sender_is_viewer(account_id, message) &&
    !read_only &&
    project_id != null &&
    path != null &&
    isCodexThread &&
    !!messageThreadId &&
    actions != null;
  const canSendPostedMessage = isOwnPendingPost && !isEditing;
  const sendPostedMessage = () => {
    if (!canSendPostedMessage || !actions || !messageThreadId) return;
    void movePostedMessageToAgent({
      actions,
      message,
      threadId: messageThreadId,
      content: newest_content(message),
    })
      .then((result) => {
        if (result === "failed") {
          antdMessage.error("Could not send this posted message.");
        } else if (result === "sent") {
          antdMessage.warning(
            "Sent to the agent, but the original post could not be removed.",
          );
        }
      })
      .catch(() =>
        antdMessage.error(
          "Could not finish moving this posted message. Check the thread before retrying.",
        ),
      );
  };
  const handleCancelQueued = () => {
    if (!actions) return;
    void cancelQueuedAcpTurn({ actions, message });
  };
  const handleSendQueuedImmediately = () => {
    if (!actions || messageRuntimeKind === "acp") return;
    sendQueuedAcpTurnImmediately({ actions, message }).catch((err) =>
      antdMessage.error(`${err?.message ?? err}`),
    );
  };
  const handleResendNotSent = () => {
    if (!actions) return;
    resendCanceledAcpTurn({ actions, message }).catch((err) =>
      antdMessage.error(`${err?.message ?? err}`),
    );
  };

  const acpStateToRender = useMemo(() => {
    return computeAcpStateToRender({
      acpState,
      latestThreadInterrupted,
      isViewersMessage: is_viewers_message,
      generating,
      showViewerRunning: latestThreadMessage == null || isLastMessageInThread,
    });
  }, [
    acpState,
    latestThreadInterrupted,
    is_viewers_message,
    generating,
    latestThreadMessage,
    isLastMessageInThread,
  ]);
  const showQueuedEditedVersionSent = useMemo(
    () =>
      shouldShowQueuedMessageEditedVersionSent({
        acpStateToRender,
        historySize: history_size,
      }),
    [acpStateToRender, history_size],
  );
  const queuedMessageEditHelpText = useMemo(
    () =>
      getQueuedMessageEditHelpText({
        acpStateToRender,
        isEditing,
      }),
    [acpStateToRender, isEditing],
  );

  const renderAcpState = () => {
    if (isOwnPendingPost) {
      // Like a queued message: say what it is and offer what can be done.
      return (
        <span style={{ display: "inline-flex", gap: 8, alignItems: "center" }}>
          <Tooltip title="Posted to the chat; not sent to the agent">
            <Tag>posted</Tag>
          </Tooltip>
          {canSendPostedMessage ? (
            <>
              <Button size="small" type="text" onClick={edit_message}>
                Edit
              </Button>
              <Tooltip title="Send this message to the agent">
                <Button size="small" type="text" onClick={sendPostedMessage}>
                  Send
                </Button>
              </Tooltip>
            </>
          ) : null}
        </span>
      );
    }
    const receiptLabel = getAcpMessageDeliveryLabel({
      postOnly: field<boolean>(message, "post_only"),
      attentionResponse: field(message, "acp_attention_response"),
      deliveredAtMs: field(message, "acp_guidance_delivered_at_ms"),
    });
    if (receiptLabel) return <Tag>{receiptLabel}</Tag>;
    if (!acpStateToRender) return null;
    const presentation = acpMessageStatePresentation({
      state: acpStateToRender,
      runtimeKind: messageRuntimeKind,
      isViewersMessage: is_viewers_message,
      agentName: acpDisplayName,
    });
    if (acpStateToRender === "queue") {
      return (
        <span style={{ display: "inline-flex", gap: 8, alignItems: "center" }}>
          <Tag color="gold">queued</Tag>
          {showQueuedEditedVersionSent ? (
            <Tag color="cyan">edited version sent</Tag>
          ) : null}
          {showEditButton ? (
            <Button size="small" type="text" onClick={edit_message}>
              Edit
            </Button>
          ) : null}
          {presentation.canSteer && !isSensorWake && (
            <Tooltip title="Steer running turn (Ctrl+Enter)">
              <Button
                size="small"
                type="text"
                onClick={handleSendQueuedImmediately}
              >
                Steer
              </Button>
            </Tooltip>
          )}
          <Button size="small" type="text" onClick={handleCancelQueued}>
            Cancel
          </Button>
        </span>
      );
    }
    if (acpStateToRender === "not-sent") {
      if (isSensorWake) return <Tag color="orange">not sent</Tag>;
      return (
        <span style={{ display: "inline-flex", gap: 8, alignItems: "center" }}>
          <Tag color="orange">not sent</Tag>
          <Button size="small" type="primary" onClick={handleResendNotSent}>
            Submit again
          </Button>
        </span>
      );
    }
    return (
      <Tag color="blue">
        {acpStateToRender === "sending" ||
        acpStateToRender === "sent" ||
        acpStateToRender === "running" ? (
          <SyncOutlined spin />
        ) : null}{" "}
        {presentation.label}
      </Tag>
    );
  };

  return (
    <Row ref={messageRowRef} tabIndex={-1} style={getStyle()}>
      <ActivityMessageBody compact={compactActivityMessage && !isEditing}>
        {renderCols()}
      </ActivityMessageBody>
      {withMessageFileContext(renderZenMessageDrawer())}
      {rpcAttribution && (
        <div style={{ width: "100%" }}>
          <AgentLaunchStatus
            receipt={field(message, "agent_rpc_launch")}
            acpState={acpState}
            projectId={project_id}
            onSubscriptionConnected={onSubscriptionConnected}
            onResubmit={
              actions && !read_only && sender_is_viewer(account_id, message)
                ? () =>
                    resendCanceledAcpTurn({
                      actions,
                      message,
                      useCurrentPayment: true,
                    })
                : undefined
            }
          />
        </div>
      )}
      <AcpPromptModal
        open={showAcpPromptModal}
        title="Full agent prompt for this message"
        value={acpPrompt}
        fontSize={font_size}
        onSave={(value) => {
          const ok = actions?.saveAcpPrompt?.(
            {
              date: dateValue(message) ?? new Date(date),
              sender_id: field<string>(message, "sender_id"),
              message_id: field<string>(message, "message_id"),
              thread_id: field<string>(message, "thread_id"),
              parent_message_id: field<string>(message, "parent_message_id"),
              history: historyArray(message) as any,
            },
            value,
          );
          if (ok === false) {
            antdMessage.error("Unable to save agent prompt");
          }
        }}
        onClose={() => setShowAcpPromptModal(false)}
      />
      {onOpenGitBrowser == null ? (
        <GitCommitDrawer
          projectId={project_id}
          sourcePath={path}
          cwdOverride={openCommitCwd}
          inferCommitWorktree
          commitHash={openCommitHash}
          commitSelectionRequestToken={openCommitSelectionRequestToken}
          open={openCommitHash != null}
          onClose={() => setOpenCommitHash(undefined)}
          fontSize={font_size}
          onRequestAgentTurn={sendGitBrowserAgentPrompt}
          onDirectCommitLogged={logGitBrowserDirectCommit}
          onFindInChat={findCommitInCurrentChat}
          onOpenActivityLog={openActivityFromGitBrowser}
        />
      ) : null}
      {!read_only && actions && field<number>(message, "acp_resume_at") ? (
        <div style={{ width: "100%" }}>
          <Divider>
            <WaitingResume
              onStop={async () => await actions.stopWaitingResume(message)}
            />
          </Divider>
        </div>
      ) : undefined}
      {acpStateToRender || field<boolean>(message, "post_only") ? (
        <div style={{ width: "100%" }}>
          <Divider>{renderAcpState()}</Divider>
        </div>
      ) : undefined}
    </Row>
  );
}

function lastTimelineAgentText(rows: TurnTimelineRow[]): string {
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i];
    if (row.kind === "agent") return row.text;
  }
  return "";
}

// Used for exporting chat to markdown file
export function message_to_markdown(
  message,
  options?: { includeLog?: boolean; includeHeader?: boolean },
): string {
  return messageToMarkdown(message, {
    includeHeader: options?.includeHeader,
    logMarkdown: options?.includeLog
      ? message_codex_log_to_markdown(message)
      : undefined,
  });
}

function message_codex_log_to_markdown(message): string {
  const events = message?.get?.("acp_events");
  if (!events) return "";
  const list = typeof events.toJS === "function" ? events.toJS() : events;
  if (!Array.isArray(list) || list.length === 0) return "";
  try {
    return codexEventsToMarkdown(list);
  } catch (err) {
    console.warn("failed to render codex log to markdown", err);
    return "";
  }
}
