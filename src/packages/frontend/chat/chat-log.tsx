/*
 *  This file is part of CoCalc: Copyright © 2020 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/*
Render all the messages in the chat.
*/

// cSpell:ignore: timespan

import {
  createContext,
  Fragment,
  KeyboardEvent,
  MutableRefObject,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ComponentProps,
  type ReactNode,
} from "react";
import { Button, Divider } from "antd";
import { isContextClearedMarker } from "@cocalc/chat";
import type { AcpAttentionRecord } from "@cocalc/conat/ai/acp/types";
import { VirtuosoHandle } from "react-virtuoso";
import {
  virtuosoItemContent,
  virtuosoItemKey,
} from "@cocalc/frontend/components/virtuoso-item";
import StatefulVirtuoso from "@cocalc/frontend/components/stateful-virtuoso";
import { useTypedRedux } from "@cocalc/frontend/app-framework";
import { DivTempHeight } from "@cocalc/frontend/jupyter/div-temp-height";
import { cmp } from "@cocalc/util/misc";
import type { ChatActions } from "./actions";
import { type AttachedSteerMessage } from "./agent-message-status";
import Composing from "./composing";
import Message from "./message";
import {
  hasAcpGuidanceReceipt,
  type InlineCodexActivityBlock,
} from "./message-state";
import type {
  ChatMessageTyped,
  ChatMessages,
  Mode,
  NumChildren,
} from "./types";
import { useAnyChatOverlayOpen } from "./drawer-overlay-state";
import { useChatEmbeddingOptions } from "./embedding-options";
import type { ThreadIndexEntry } from "./message-cache";
import { getMessageAtDate, newest_content } from "./utils";
import { journalScroll, journalScrollWrites } from "./scroll-journal";
import {
  CHAT_IMAGE_BOX_HEIGHT,
  estimateMessageRowHeight,
  rememberedRowHeight,
  rememberRowHeight,
} from "./row-height-estimates";
import { FileContext, useFileContext } from "@cocalc/frontend/lib/file-context";
import {
  dateValue,
  field,
  isAcpAssistantMessage,
  parentMessageId,
} from "./access";
import {
  captureChatViewportAnchor,
  loadChatViewportAnchor,
  resolveChatViewportAnchorIndex,
  restoreChatViewportAnchorOffset,
  saveChatViewportAnchor,
} from "./chat-scroll-anchor";
import { getUserName } from "./user-name";
import { getSortedDates } from "./sorted-dates";
import { useActivityVisibility } from "./activity-visibility";
import { agentRpcMessageMarkdown } from "./agent-message-presentation";
import { canMovePostedMessageToAgent } from "./post-to-agent";
import {
  ChatTurnActivityFeed,
  needsTurnActivityFeed,
  useTurnListRowContexts,
} from "./chat-log-turns";
import {
  createTurnActivityStore,
  TurnActivityStoreContext,
  type TurnActivityStore,
} from "./turn-activity";
import {
  TurnActivityListRow,
  type TurnListRowContext,
} from "./turn-activity-timeline";
import type { TurnTimelineRow } from "./turn-timeline";
import { useNarrowChatViewport } from "./use-chat-viewport";
import { useEffectiveEditorThemeForPath } from "@cocalc/frontend/project/workspaces/use-effective-editor-theme";
import {
  CodexAttentionCard,
  type CodexAttentionDraft,
  type CodexAttentionDraftUpdater,
} from "./codex-attention-card";
import { showAttentionInFooter } from "./attention-response-display";
import {
  assistantFinishedAt,
  isImmediateAcpSteerMessage,
  resolveSteerAssistantMessageId,
  supersededGeneratingDates,
  turnRunningUntil,
} from "./turn-span";

export { getSortedDates } from "./sorted-dates";

// you can use this to quickly disabled virtuoso, but rendering large chatrooms will
// become basically impossible.
const USE_VIRTUOSO = true;

type ChatListRow =
  | { kind: "message"; key: string; messageIndex: number }
  | {
      kind: "turn";
      key: string;
      row: TurnTimelineRow;
      first: boolean;
      last: boolean;
      context: TurnListRowContext;
    };

interface ChatRowLookup {
  forMessageIndex: (index: number) => number;
}

const IDENTITY_ROW_LOOKUP: ChatRowLookup = {
  forMessageIndex: (index) => index,
};

// Insets agent activity rows to line up with an agent message's content.
const TURN_ROW_INSET: CSSProperties = { marginLeft: 39, marginRight: 24 };
const NARROW_TURN_ROW_INSET: CSSProperties = {
  marginLeft: 13,
  marginRight: 13,
};

function sameInlineCodexActivityBlocks(
  left?: InlineCodexActivityBlock[],
  right?: InlineCodexActivityBlock[],
): boolean {
  if (left === right) return true;
  if (left == null || right == null) return left == null && right == null;
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i];
    const b = right[i];
    if (
      a.kind !== b.kind ||
      a.text !== b.text ||
      a.time !== b.time ||
      a.state !== b.state
    ) {
      return false;
    }
  }
  return true;
}

type CodexActivityBlocksStore = {
  getSnapshot: (messageId: string) => InlineCodexActivityBlock[] | undefined;
  set: (
    messageId: string,
    blocks: InlineCodexActivityBlock[] | undefined,
  ) => void;
  subscribe: (messageId: string, listener: () => void) => () => void;
};

function createCodexActivityBlocksStore(): CodexActivityBlocksStore {
  const values = new Map<string, InlineCodexActivityBlock[]>();
  const listeners = new Map<string, Set<() => void>>();
  return {
    getSnapshot: (messageId) => values.get(messageId),
    set: (messageId, blocks) => {
      const next =
        Array.isArray(blocks) && blocks.length > 0 ? blocks : undefined;
      if (sameInlineCodexActivityBlocks(values.get(messageId), next)) return;
      if (next == null) {
        values.delete(messageId);
      } else {
        values.set(messageId, next);
      }
      for (const listener of listeners.get(messageId) ?? []) {
        listener();
      }
    },
    subscribe: (messageId, listener) => {
      const current = listeners.get(messageId) ?? new Set();
      current.add(listener);
      listeners.set(messageId, current);
      return () => {
        current.delete(listener);
        if (current.size === 0) listeners.delete(messageId);
      };
    },
  };
}

function toAttachedSteerState(
  state: unknown,
): AttachedSteerMessage["state"] | undefined {
  switch (state) {
    case "sending":
      return "sending";
    case "sent":
    case "running":
      return "sent";
    case "queue":
      return "queued";
    case "not-sent":
      return "not-sent";
    default:
      return undefined;
  }
}

function resolveSteerAnchorMessageId({
  message,
  byMessageId,
}: {
  message: ChatMessageTyped;
  byMessageId: Map<string, ChatMessageTyped>;
}): string | undefined {
  let current: ChatMessageTyped | undefined = message;
  let guard = 0;
  while (current != null && guard < 1000) {
    const directParentId = `${parentMessageId(current) ?? ""}`.trim();
    if (!directParentId) return undefined;
    const directParent = byMessageId.get(directParentId);
    if (directParent == null) return directParentId;
    if (isImmediateAcpSteerMessage(directParent)) {
      current = directParent;
      guard += 1;
      continue;
    }
    if (isAcpAssistantMessage(directParent)) {
      const assistantParentId = `${parentMessageId(directParent) ?? ""}`.trim();
      return assistantParentId || directParentId;
    }
    return directParentId;
  }
  return undefined;
}

// When an agent turn last wrote its reply. ACP writes history under the
// assistant sender's raw model name, not necessarily an openai-* service.
// Later human edits must not extend the turn and swallow subsequent prompts.
function isActiveAcpAssistantTurn({
  message,
  acpState,
}: {
  message?: ChatMessageTyped;
  acpState?: { get?: (key: string) => unknown };
}): boolean {
  if (message == null) return false;
  if (field<boolean>(message, "generating") === true) return true;
  const threadId = `${field<string>(message, "thread_id") ?? ""}`.trim();
  const states = [
    resolvedMessageAcpState({ message, acpState }),
    threadId ? acpState?.get?.(`thread:${threadId}`) : undefined,
  ];
  return states.some(
    (state) => state === "running" || state === "queue" || state === "queued",
  );
}

type SteerCollections = {
  attachedByParentMessageId: Map<string, AttachedSteerMessage[]>;
  byAssistantMessageId: Map<string, AttachedSteerMessage[]>;
  representedMessageIds: Set<string>;
  compactMessageIds: Map<
    string,
    { assistantMessageId: string; active: boolean }
  >;
};

const CompactActivityMessagesContext = createContext<
  SteerCollections["compactMessageIds"] | undefined
>(undefined);

const ActivitySteersContext = createContext<
  Map<string, AttachedSteerMessage[]> | undefined
>(undefined);

function ReactiveActivitySteersMessage({
  steerMessageId,
  activitySteers,
  cachedCodexActivityBlocks,
  codexActivityBlocksStore,
  ...props
}: ComponentProps<typeof Message> & {
  steerMessageId: string;
  codexActivityBlocksStore?: CodexActivityBlocksStore;
}) {
  const currentActivitySteers = useContext(ActivitySteersContext);
  const compactMessages = useContext(CompactActivityMessagesContext);
  const subscribe = useCallback(
    (listener: () => void) =>
      codexActivityBlocksStore?.subscribe(steerMessageId, listener) ??
      (() => {}),
    [codexActivityBlocksStore, steerMessageId],
  );
  const getSnapshot = useCallback(
    () =>
      codexActivityBlocksStore == null
        ? cachedCodexActivityBlocks
        : codexActivityBlocksStore.getSnapshot(steerMessageId),
    [cachedCodexActivityBlocks, codexActivityBlocksStore, steerMessageId],
  );
  const currentCodexActivityBlocks = useSyncExternalStore(
    subscribe,
    getSnapshot,
    getSnapshot,
  );
  return (
    <Message
      {...props}
      compactActivityMessage={compactMessages?.has(steerMessageId) ?? false}
      activitySteers={
        currentActivitySteers == null
          ? activitySteers
          : currentActivitySteers.get(steerMessageId)
      }
      cachedCodexActivityBlocks={currentCodexActivityBlocks}
    />
  );
}

function isAwaitingExplicitSend(
  message: ChatMessageTyped,
  state: AttachedSteerMessage["state"],
): boolean {
  return (
    state === "queued" ||
    state === "not-sent" ||
    (state === "saved" && canMovePostedMessageToAgent(message))
  );
}

function collectSteers({
  messages,
  visibleKeys,
  acpState,
}: {
  messages: ChatMessages;
  visibleKeys?: Set<string>;
  acpState?: { get?: (key: string) => unknown };
}): SteerCollections {
  const attachedByParentMessageId = new Map<string, AttachedSteerMessage[]>();
  const byAssistantMessageId = new Map<string, AttachedSteerMessage[]>();
  const representedMessageIds = new Set<string>();
  const compactMessageIds: SteerCollections["compactMessageIds"] = new Map();
  const byMessageId = new Map<string, ChatMessageTyped>();
  const replyParents = new Set<string>();
  // Started agent turns per thread, to place mid-turn rows by time.
  const turnsByThread = new Map<string, ChatMessageTyped[]>();
  for (const [, message] of messages) {
    if (message == null) continue;
    const messageId = `${field<string>(message, "message_id") ?? ""}`.trim();
    if (messageId) {
      byMessageId.set(messageId, message);
    }
    if (
      isAcpAssistantMessage(message) &&
      resolvedMessageAcpState({ message, acpState }) !== "queue" &&
      (field(message, "generating") === true ||
        Number(field(message, "acp_started_at_ms")) > 0 ||
        (newest_content(message)?.trim() &&
          newest_content(message)?.trim() !== ":robot: Thinking..."))
    ) {
      const parent = parentMessageId(message);
      if (parent) replyParents.add(parent);
      const threadId = `${field<string>(message, "thread_id") ?? ""}`.trim();
      if (threadId && dateValue(message)) {
        const turns = turnsByThread.get(threadId) ?? [];
        turns.push(message);
        turnsByThread.set(threadId, turns);
      }
    }
  }
  for (const turns of turnsByThread.values()) {
    turns.sort((a, b) => dateValue(a)!.valueOf() - dateValue(b)!.valueOf());
  }
  for (const [, message] of messages) {
    if (message == null || isAcpAssistantMessage(message)) continue;
    const immediate = isImmediateAcpSteerMessage(message);
    const messageDate = dateValue(message);
    if (!messageDate) continue;
    const messageKey = `${messageDate.valueOf()}`;
    if (visibleKeys && !visibleKeys.has(messageKey)) continue;
    const messageId = `${field<string>(message, "message_id") ?? ""}`.trim();
    const rawText = newest_content(message)?.trim();
    if (!messageId || !rawText) continue;
    const rawRpc = field<any>(message, "agent_rpc");
    const rpc = typeof rawRpc?.toJS === "function" ? rawRpc.toJS() : rawRpc;
    const rawLaunch = field<any>(message, "agent_rpc_launch");
    const launch =
      typeof rawLaunch?.toJS === "function" ? rawLaunch.toJS() : rawLaunch;
    const messageState = resolvedMessageAcpState({ message, acpState });
    if (replyParents.has(messageId)) continue;
    const deliveredAtMs = Number(
      field(message, "acp_guidance_delivered_at_ms"),
    );
    const delivered = Number.isFinite(deliveredAtMs) && deliveredAtMs > 0;
    const needsControls =
      (launch && launch.state !== "accepted") ||
      messageState === "queue" ||
      messageState === "not-sent" ||
      (!immediate && messageState === "sending");
    const text = rpc ? agentRpcMessageMarkdown(rawText, rpc) : rawText;
    const anchoredParentId = resolveSteerAnchorMessageId({
      message,
      byMessageId,
    });
    const threadTurns =
      turnsByThread.get(
        `${field<string>(message, "thread_id") ?? ""}`.trim(),
      ) ?? [];
    // The turn this row arrived during: the one its parents lead to, else (e.g.
    // a parent chain into an earlier turn, after a recovery restart) the latest
    // turn in the thread that started before it and was then still going.
    const spanningTurn = (assistant?: ChatMessageTyped) => {
      const assistantDate = assistant && dateValue(assistant);
      if (!assistant || !assistantDate) return undefined;
      if (assistantDate.valueOf() >= messageDate.valueOf()) return undefined;
      // Thread-level "running" does not identify which assistant turn owns a row.
      // Running ends at the latest when the thread's next turn starts.
      const active =
        (field(assistant, "generating") === true ||
          resolvedMessageAcpState({ message: assistant, acpState }) ===
            "running") &&
        messageDate.valueOf() < turnRunningUntil(assistant, threadTurns);
      const completed =
        !active && messageDate.valueOf() <= assistantFinishedAt(assistant);
      return active || completed
        ? { assistant, assistantDate, active, completed }
        : undefined;
    };
    const chainAssistantId = resolveSteerAssistantMessageId({
      message,
      byMessageId,
      includeMidturnMessages: true,
    });
    let latestBefore: ChatMessageTyped | undefined;
    for (const turn of threadTurns) {
      if (dateValue(turn)!.valueOf() >= messageDate.valueOf()) break;
      latestBefore = turn;
    }
    const turn =
      spanningTurn(
        chainAssistantId ? byMessageId.get(chainAssistantId) : undefined,
      ) ?? spanningTurn(latestBefore);
    if (!turn) continue;
    const { assistant, assistantDate } = turn;
    const assistantMessageId =
      `${field<string>(assistant, "message_id") ?? ""}`.trim() || undefined;
    if (visibleKeys && !visibleKeys.has(`${assistantDate.valueOf()}`)) continue;
    const activeMidturn = turn.active;
    const completedMidturn = turn.completed;
    // Send mode describes intent, not proof that an older turn received it.
    // In particular a late immediate send must remain visible as a new prompt.
    if (!activeMidturn && !completedMidturn) continue;
    const state =
      immediate && !rpc
        ? toAttachedSteerState(messageState)
        : messageState === "queue"
          ? "queued"
          : messageState === "not-sent"
            ? "not-sent"
            : "saved";
    if (!state || (immediate && !anchoredParentId)) continue;
    // Posted and queued messages are not part of a turn until they are sent.
    // Leave them as ordinary rows below it, where they can still be edited.
    if (!immediate && isAwaitingExplicitSend(message, state)) continue;
    const steer: AttachedSteerMessage = {
      messageId,
      assistantMessageId,
      date: delivered ? deliveredAtMs : messageDate.valueOf(),
      text,
      state: delivered ? "sent" : rpc && state === "sent" ? "saved" : state,
    };
    const activeAssistantTurn = !immediate
      ? activeMidturn
      : isActiveAcpAssistantTurn({
          message: assistantMessageId
            ? byMessageId.get(assistantMessageId)
            : undefined,
          acpState,
        });
    // Hide the durable row only after an alternative visible representation exists.
    if (
      (activeAssistantTurn || completedMidturn || immediate) &&
      assistantMessageId
    ) {
      if (
        !activeAssistantTurn &&
        immediate &&
        (!anchoredParentId || !byMessageId.has(anchoredParentId))
      )
        continue;
      const next = byAssistantMessageId.get(assistantMessageId) ?? [];
      next.push(steer);
      byAssistantMessageId.set(assistantMessageId, next);
      // Keep recovery/queue controls outside the log, but not a second huge body.
      if (needsControls)
        compactMessageIds.set(messageId, {
          assistantMessageId,
          active: activeMidturn === true,
        });
      else representedMessageIds.add(messageId);
      continue;
    }
  }
  for (const list of attachedByParentMessageId.values()) {
    list.sort((a, b) => cmp(a.date, b.date) || cmp(a.messageId, b.messageId));
  }
  for (const list of byAssistantMessageId.values()) {
    list.sort((a, b) => cmp(a.date, b.date) || cmp(a.messageId, b.messageId));
  }
  return {
    attachedByParentMessageId,
    byAssistantMessageId,
    representedMessageIds,
    compactMessageIds,
  };
}

const CHAT_LOG_CONTAINER_STYLE: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  flex: "1 1 0",
  minHeight: 0,
} as const;

const MESSAGE_LIST_CONTAINER_STYLE: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  flex: "1 1 0",
  minHeight: 0,
  position: "relative",
} as const;

const CHAT_VIRTUOSO_STYLE: CSSProperties = {
  flex: "1 1 0",
  minHeight: 0,
} as const;

const CHAT_LOG_READING_WIDTH: CSSProperties = {
  boxSizing: "border-box",
  marginInline: "auto",
  maxWidth: 1040,
  width: "100%",
} as const;

const NEWEST_MESSAGES_BUTTON_DELAY_MS = 200;

// `value` once it has been true for `delayMs`; false immediately.
export function useSettledTrue(value: boolean, delayMs: number): boolean {
  const [settled, setSettled] = useState(false);
  useEffect(() => {
    if (!value) {
      setSettled(false);
      return;
    }
    const timer = setTimeout(() => setSettled(true), delayMs);
    return () => clearTimeout(timer);
  }, [value, delayMs]);
  return value && settled;
}

const NEWEST_MESSAGES_BUTTON_STYLE: CSSProperties = {
  position: "absolute",
  left: "50%",
  bottom: 14,
  transform: "translateX(-50%)",
  zIndex: 5,
} as const;

// Chat messages can contain rich static render trees. Keep a modest offscreen
// buffer for smooth scrolling without mounting a huge history window.
const CHAT_VIRTUOSO_INCREASE_VIEWPORT_BY = {
  top: 2400,
  bottom: 1600,
} as const;

const INSTANT_SCROLL_BEHAVIOR = "auto" as const;

export function measureChatVirtuosoItemHeight(element: HTMLElement): number {
  // Virtuoso compares measurements exactly. Subpixel values can alternate as
  // its spacer layout changes, so never feed fractional heights back through
  // DivTempHeight and the ResizeObserver measurement cycle.
  return Math.ceil(element.getBoundingClientRect().height);
}

function isEditableOrOverlayInteractionTarget(
  target: EventTarget | null,
): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.closest('[data-chat-selectable-message="true"]')) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName?.toLowerCase();
  if (tag === "input" || tag === "textarea" || tag === "select") return true;
  return Boolean(
    target.closest(
      [
        '[contenteditable="true"]',
        '[data-slate-editor="true"]',
        ".slate-editor",
        ".CodeMirror",
        ".CodeMirror-code",
        ".cm-editor",
        ".cm-content",
        '[role="textbox"]',
        ".ant-drawer",
        ".ant-drawer-mask",
        ".ant-select-dropdown",
        ".ant-dropdown",
        ".ant-modal",
        ".ant-popover",
        ".ant-tooltip",
      ].join(", "),
    ),
  );
}

interface Props {
  project_id: string; // used to render links more effectively
  path: string;
  messages?: ChatMessages;
  threadIndex?: Map<string, ThreadIndexEntry>;
  docVersion?: number;
  mode: Mode;
  scrollToBottomRef?: MutableRefObject<(force?: boolean) => void>;
  setLastVisible?: (x: Date | null) => void;
  fontSize?: number;
  actions: ChatActions;
  selectedThread?: string;
  scrollToIndex?: null | number | undefined;
  // scrollToDate = string ms from epoch
  scrollToDate?: null | undefined | string;
  selectedDate?: string;
  scrollCacheId?: string;
  isVisible?: boolean;
  acpState?;
  searchJumpDate?: string;
  searchJumpToken?: number;
  searchQuery?: string;
  onAtTopStateChange?: (atTop: boolean) => void;
  activityJumpDate?: string;
  activityJumpToken?: number;
  activityJumpAttentionId?: string;
  onOpenGitBrowser?: (request: {
    threadKey: string;
    cwdOverride?: string;
    commitHash: string;
  }) => void;
  suppressInlineCodexStatusDate?: string;
  /** Set to a function that scrolls to a turn's latest agent output. */
  showTurnOutputRef?: MutableRefObject<
    ((messageId: string) => void) | undefined
  >;
  attentionRecords?: readonly AcpAttentionRecord[];
  readOnly?: boolean;
}

export function ChatLog({
  project_id,
  path,
  messages: messagesProp,
  threadIndex,
  docVersion,
  scrollToBottomRef,
  mode,
  setLastVisible,
  fontSize,
  actions,
  selectedThread,
  scrollToIndex,
  scrollToDate,
  selectedDate,
  scrollCacheId,
  isVisible = true,
  acpState,
  searchJumpDate,
  searchJumpToken,
  searchQuery,
  onAtTopStateChange,
  activityJumpDate,
  activityJumpToken,
  activityJumpAttentionId,
  onOpenGitBrowser,
  suppressInlineCodexStatusDate,
  showTurnOutputRef,
  attentionRecords = [],
  readOnly = false,
}: Props) {
  const singleThreadView = selectedThread != null;
  // Threads have independent row indexes and reading positions even when
  // they share one chat editor and its caller-provided cache namespace.
  const threadScrollCacheId =
    selectedThread == null
      ? scrollCacheId
      : JSON.stringify([
          scrollCacheId ?? `${project_id}${path}`,
          selectedThread,
        ]);
  const messages = messagesProp ?? new Map();
  const visibleKeys = useMemo<Set<string> | undefined>(() => {
    if (!selectedThread || !threadIndex) return undefined;
    return threadIndex.get(selectedThread)?.messageKeys;
  }, [selectedThread, threadIndex]);
  const user_map = useTypedRedux("users", "user_map");
  const account_id = useTypedRedux("account", "account_id");
  const steerCollections = useMemo(
    () => collectSteers({ messages, visibleKeys, acpState }),
    [messages, visibleKeys, acpState, docVersion],
  );
  const localActivityVisibilityKey = useRef({});
  const activityVisibilityKey =
    actions?.store ?? actions ?? localActivityVisibilityKey.current;
  const { expanded: expandedActivity } = useActivityVisibility(
    activityVisibilityKey,
  );
  const representedMessageIds = useMemo(() => {
    const ids = new Set(steerCollections.representedMessageIds);
    for (const [
      id,
      { assistantMessageId, active },
    ] of steerCollections.compactMessageIds) {
      if (!active && expandedActivity[assistantMessageId] !== true) ids.add(id);
    }
    return ids;
  }, [steerCollections, expandedActivity]);
  const anyOverlayOpen = useAnyChatOverlayOpen();
  const { agentWorkspace } = useChatEmbeddingOptions();
  const activeTopTab = useTypedRedux("page", "active_top_tab");
  const activeProjectTab = useTypedRedux({ project_id }, "active_project_tab");
  const isForegroundChatTab =
    activeTopTab === project_id && activeProjectTab === `editor-${path}`;
  const canAutoScroll =
    isVisible &&
    !anyOverlayOpen &&
    (agentWorkspace || mode === "sidechat" || isForegroundChatTab);
  const canAutoScrollRef = useRef(canAutoScroll);
  canAutoScrollRef.current = canAutoScroll;
  const keepBottomAnchoredRef = useRef(false);
  const resumeBottomFollowingRef = useRef<(() => void) | undefined>(undefined);
  const { dates: sortedDates, numChildren } = useMemo<{
    dates: string[];
    numChildren: NumChildren;
  }>(() => {
    const { dates, numChildren } = getSortedDates(
      messages,
      account_id!,
      visibleKeys,
      representedMessageIds,
    );
    // TODO: This is an ugly hack because I'm tired and need to finish this.
    // The right solution would be to move this filtering to the store.
    // The timeout is because you can't update a component while rendering another one.
    setTimeout(() => {
      setLastVisible?.(
        dates.length == 0
          ? null
          : new Date(parseFloat(dates[dates.length - 1])),
      );
    }, 1);
    return { dates, numChildren };
  }, [
    messages,
    account_id,
    docVersion,
    singleThreadView,
    representedMessageIds,
    visibleKeys,
  ]);

  useEffect(() => {
    if (!canAutoScroll) {
      return;
    }
    if (scrollToIndex == null) {
      return;
    }
    if (scrollToIndex == -1) {
      keepBottomAnchoredRef.current = true;
      scrollToBottomRef?.current?.(true);
    } else {
      keepBottomAnchoredRef.current = false;
      journalScroll("jump", { reason: "scroll-to-index" });
      virtuosoRef.current?.scrollToIndex({
        index: rowLookupRef.current.forMessageIndex(scrollToIndex),
        behavior: INSTANT_SCROLL_BEHAVIOR,
      });
    }
    actions.clearScrollRequest();
  }, [scrollToIndex, canAutoScroll, actions]);

  useEffect(() => {
    if (!canAutoScroll) {
      return;
    }
    if (scrollToDate == null) {
      return;
    }
    // linear search, which should be fine given that this is not a tight inner loop
    const index = sortedDates.indexOf(scrollToDate);
    if (index == -1) {
      // didn't find it?
      const message = getMessageAtDate({
        messages,
        date: parseFloat(scrollToDate),
      });
      if (message == null) {
        // the message really doesn't exist.  Weird.  Give up.
        actions.clearScrollRequest();
        return;
      }
      actions.clearScrollRequest();
      return;
    }
    keepBottomAnchoredRef.current = false;
    journalScroll("jump", { reason: "scroll-to-date" });
    virtuosoRef.current?.scrollToIndex({
      index: rowLookupRef.current.forMessageIndex(index),
      behavior: INSTANT_SCROLL_BEHAVIOR,
    });
    actions.clearScrollRequest();
  }, [scrollToDate, canAutoScroll, sortedDates, messages, actions]);

  useEffect(() => {
    if (!canAutoScroll) return;
    if (searchJumpDate == null || searchJumpDate === "") return;
    const index = sortedDates.indexOf(searchJumpDate);
    if (index < 0) return;
    keepBottomAnchoredRef.current = false;
    if (USE_VIRTUOSO) {
      journalScroll("jump", { reason: "search-jump" });
      virtuosoRef.current?.scrollToIndex({
        index: rowLookupRef.current.forMessageIndex(index),
        align: "center",
        behavior: INSTANT_SCROLL_BEHAVIOR,
      });
    } else if (scrollToBottomRef?.current) {
      scrollToBottomRef.current(true);
    }
    // Intentionally do not depend on sortedDates: otherwise unrelated message
    // list updates can repeatedly re-center an old match long after the user
    // initiated the search jump.
  }, [searchJumpDate, searchJumpToken, canAutoScroll]);

  const virtuosoRef = useRef<VirtuosoHandle>(null);
  // Agent activity rows sit between message rows, so list row indexes differ
  // from message indexes. The message list keeps this lookup current.
  const rowLookupRef = useRef<ChatRowLookup>(IDENTITY_ROW_LOOKUP);
  const manualScrollRef = useRef<boolean>(false);
  const [manualScroll, setManualScroll] = useState(false);
  const bottomScrollTokenRef = useRef(0);
  const pendingBottomScrollRef = useRef(false);
  const bottomScrollTimersRef = useRef<ReturnType<typeof setTimeout>[]>([]);

  useEffect(() => {
    return () => {
      bottomScrollTokenRef.current += 1;
      for (const timer of bottomScrollTimersRef.current) {
        clearTimeout(timer);
      }
      bottomScrollTimersRef.current = [];
    };
  }, [threadScrollCacheId]);

  useEffect(() => {
    if (scrollToBottomRef == null) return;
    scrollToBottomRef.current = (force?: boolean) => {
      journalScroll("to-bottom", { force, manual: manualScrollRef.current });
      // Sending changes follow intent even while an overlay temporarily blocks
      // physical scrolling. Do not lose that intent with the overlay's closure.
      if (force) {
        resumeBottomFollowingRef.current?.();
        pendingBottomScrollRef.current = true;
      }
      if (!canAutoScrollRef.current) return;
      if (manualScrollRef.current && !force) return;
      pendingBottomScrollRef.current = false;
      manualScrollRef.current = false;
      setManualScroll(false);
      keepBottomAnchoredRef.current = true;
      const token = ++bottomScrollTokenRef.current;
      const doScroll = () =>
        virtuosoRef.current?.scrollToIndex({
          index: Number.MAX_SAFE_INTEGER,
          behavior: INSTANT_SCROLL_BEHAVIOR,
        });
      const doScrollIfStillAnchored = () => {
        if (bottomScrollTokenRef.current !== token) return;
        if (!canAutoScrollRef.current) return;
        if (manualScrollRef.current) return;
        if (!keepBottomAnchoredRef.current) return;
        journalScroll("to-bottom-retry");
        doScroll();
      };

      doScroll();
      // sometimes scrolling to bottom is requested before last entry added,
      // so we do it again in the next render loop.  This seems needed mainly
      // for side chat when there is little vertical space.
      bottomScrollTimersRef.current.push(
        setTimeout(doScrollIfStillAnchored, 1),
      );
      // Images and other late-layout content can still increase message height
      // after the immediate scrolls above, so do one delayed follow-up as well.
      bottomScrollTimersRef.current.push(
        setTimeout(doScrollIfStillAnchored, 500),
      );
    };
  }, [scrollToBottomRef, setManualScroll]);

  useEffect(() => {
    if (!canAutoScroll || !pendingBottomScrollRef.current) return;
    pendingBottomScrollRef.current = false;
    if (keepBottomAnchoredRef.current && !manualScrollRef.current) {
      scrollToBottomRef?.current?.();
    }
  }, [canAutoScroll, scrollToBottomRef]);

  return (
    <div style={CHAT_LOG_CONTAINER_STYLE}>
      <ActivitySteersContext.Provider
        value={steerCollections.byAssistantMessageId}
      >
        <CompactActivityMessagesContext.Provider
          value={steerCollections.compactMessageIds}
        >
          <MessageList
            {...{
              virtuosoRef,
              rowLookupRef,
              sortedDates,
              messages,
              account_id,
              user_map,
              project_id,
              path,
              fontSize,
              actions,
              activityVisibilityKey,
              manualScrollRef,
              manualScroll,
              setManualScroll,
              mode,
              selectedDate,
              numChildren,
              singleThreadView,
              scrollCacheId: threadScrollCacheId,
              isVisible,
              scrollToDate,
              scrollToBottomRef,
              scrollToIndex,
              keepBottomAnchoredRef,
              resumeBottomFollowingRef,
              acpState,
              attachedSteersByParentMessageId:
                steerCollections.attachedByParentMessageId,
              activitySteersByAssistantMessageId:
                steerCollections.byAssistantMessageId,
              searchQuery,
              searchJumpDate,
              searchJumpToken,
              onAtTopStateChange,
              activityJumpDate,
              activityJumpToken,
              activityJumpAttentionId,
              anyOverlayOpen,
              onOpenGitBrowser,
              suppressInlineCodexStatusDate,
              showTurnOutputRef,
              attentionRecords,
              readOnly,
            }}
          />
        </CompactActivityMessagesContext.Provider>
      </ActivitySteersContext.Provider>
      {!readOnly ? (
        <Composing
          actions={actions}
          projectId={project_id}
          path={path}
          accountId={account_id}
          userMap={user_map}
        />
      ) : null}
    </div>
  );
}

function isNextMessageSender(
  index: number,
  dates: string[],
  messages: ChatMessages,
): boolean {
  if (index + 1 === dates.length) {
    return false;
  }
  const currentMessage = getMessageAtDate({
    messages,
    date: parseFloat(dates[index]),
  });
  const nextMessage = getMessageAtDate({
    messages,
    date: parseFloat(dates[index + 1]),
  });
  return (
    currentMessage != null &&
    nextMessage != null &&
    field(currentMessage, "sender_id") === field(nextMessage, "sender_id")
  );
}

function isPrevMessageSender(
  index: number,
  dates: string[],
  messages: ChatMessages,
): boolean {
  if (index === 0) {
    return false;
  }
  const currentMessage = getMessageAtDate({
    messages,
    date: parseFloat(dates[index]),
  });
  const prevMessage = getMessageAtDate({
    messages,
    date: parseFloat(dates[index - 1]),
  });
  return (
    currentMessage != null &&
    prevMessage != null &&
    field(currentMessage, "sender_id") === field(prevMessage, "sender_id")
  );
}

function isThread(message: ChatMessageTyped, numChildren: NumChildren) {
  if (parentMessageId(message) != null) {
    return true;
  }
  const d = dateValue(message)?.valueOf();
  return d != null ? (numChildren[d] ?? 0) > 0 : false;
}

function normalizeMessageAcpState(state: unknown): string | undefined {
  if (state === "queued") return "queue";
  return typeof state === "string" && state.length > 0 ? state : undefined;
}

function resolvedMessageAcpState({
  message,
  acpState,
  hasAcpReply,
}: {
  message: ChatMessageTyped;
  acpState?: { get?: (key: string) => unknown };
  hasAcpReply?: boolean;
}): string | undefined {
  // Runtime receipt is stronger evidence than an optimistic browser send state.
  if (hasAcpGuidanceReceipt(field(message, "acp_guidance_delivered_at_ms"))) {
    return "sent";
  }
  const messageId = `${field<string>(message, "message_id") ?? ""}`.trim();
  if (messageId && acpState != null) {
    const storedState = normalizeMessageAcpState(
      acpState.get?.(`message:${messageId}`),
    );
    if (storedState != null) return storedState;
  }
  const rowState = normalizeMessageAcpState(
    field<string>(message, "acp_state"),
  );
  return hasAcpReply === true && rowState === "queue" ? undefined : rowState;
}

function acpReplyParentMessageIds(messages: ChatMessages): Set<string> {
  const parentMessageIds = new Set<string>();
  for (const [, other] of messages) {
    if (other == null) continue;
    if (!isAcpAssistantMessage(other)) continue;
    const parentId = `${parentMessageId(other) ?? ""}`.trim();
    if (parentId) {
      parentMessageIds.add(parentId);
    }
  }
  return parentMessageIds;
}

export function MessageList({
  messages,
  account_id,
  virtuosoRef,
  rowLookupRef,
  sortedDates,
  user_map,
  project_id,
  path,
  fontSize,
  actions,
  manualScrollRef,
  manualScroll = false,
  setManualScroll,
  mode,
  selectedDate,
  numChildren,
  singleThreadView,
  scrollCacheId,
  isVisible = true,
  scrollToDate,
  scrollToBottomRef,
  scrollToIndex,
  keepBottomAnchoredRef,
  resumeBottomFollowingRef,
  acpState,
  attachedSteersByParentMessageId,
  activitySteersByAssistantMessageId,
  activityVisibilityKey,
  searchQuery,
  searchJumpDate,
  searchJumpToken,
  onAtTopStateChange,
  activityJumpDate,
  activityJumpToken,
  activityJumpAttentionId,
  anyOverlayOpen = false,
  onOpenGitBrowser,
  suppressInlineCodexStatusDate,
  showTurnOutputRef,
  attentionRecords = [],
  readOnly = false,
  virtualized = true,
}: {
  messages: ChatMessages;
  account_id: string;
  user_map;
  mode;
  sortedDates;
  virtuosoRef?;
  rowLookupRef?: MutableRefObject<ChatRowLookup>;
  project_id?: string;
  path?: string;
  fontSize?: number;
  actions?;
  manualScrollRef?;
  manualScroll?: boolean;
  setManualScroll?: (value: boolean) => void;
  selectedDate?: string;
  numChildren?: NumChildren;
  singleThreadView?: boolean;
  scrollCacheId?: string;
  isVisible?: boolean;
  scrollToDate?: null | string;
  scrollToBottomRef?: MutableRefObject<(force?: boolean) => void>;
  scrollToIndex?: null | number;
  keepBottomAnchoredRef?: MutableRefObject<boolean>;
  resumeBottomFollowingRef?: MutableRefObject<(() => void) | undefined>;
  acpState?;
  attachedSteersByParentMessageId?: Map<string, AttachedSteerMessage[]>;
  activitySteersByAssistantMessageId?: Map<string, AttachedSteerMessage[]>;
  activityVisibilityKey?: object;
  searchQuery?: string;
  searchJumpDate?: string;
  searchJumpToken?: number;
  onAtTopStateChange?: (atTop: boolean) => void;
  activityJumpDate?: string;
  activityJumpToken?: number;
  activityJumpAttentionId?: string;
  anyOverlayOpen?: boolean;
  onOpenGitBrowser?: (request: {
    threadKey: string;
    cwdOverride?: string;
    commitHash: string;
  }) => void;
  suppressInlineCodexStatusDate?: string;
  /** Set to a function that scrolls to a turn's latest agent output. */
  showTurnOutputRef?: MutableRefObject<
    ((messageId: string) => void) | undefined
  >;
  attentionRecords?: readonly AcpAttentionRecord[];
  readOnly?: boolean;
  virtualized?: boolean;
}) {
  const useVirtuoso = virtualized && USE_VIRTUOSO;
  const supersededDates = useMemo(
    () => supersededGeneratingDates(messages),
    [messages],
  );
  const defaultVirtuosoRef = useRef<VirtuosoHandle>(null);
  const listVirtuosoRef = virtuosoRef ?? defaultVirtuosoRef;
  const virtuosoHeightsRef = useRef<{ [rowKey: string]: number }>({});
  const listContainerRef = useRef<HTMLDivElement | null>(null);
  const scrollerRef = useRef<HTMLElement | null>(null);
  const [atBottom, setAtBottom] = useState(true);
  const [attentionDrafts, setAttentionDrafts] = useState<
    Record<string, CodexAttentionDraft>
  >({});
  const cacheId = scrollCacheId ?? `${project_id}${path}`;
  const cacheIdRef = useRef(cacheId);
  cacheIdRef.current = cacheId;
  const visibleScrollTopRef = useRef<
    { cacheId: string; scrollTop: number } | undefined
  >(undefined);
  const initialAnchor = useMemo(
    () => loadChatViewportAnchor(cacheId),
    [cacheId],
  );
  const endRef = useRef<HTMLDivElement | null>(null);
  const blockScrollInput = anyOverlayOpen === true;
  // Show only once "not at the bottom" has lasted a moment (hide at once):
  // content settling near the bottom must not make the button flicker.
  const showNewestMessagesButton = useSettledTrue(
    sortedDates.length > 0 && (!atBottom || manualScroll),
    NEWEST_MESSAGES_BUTTON_DELAY_MS,
  );
  const attentionJumpExists =
    activityJumpAttentionId != null &&
    attentionRecords.some(
      ({ attention_id }) => attention_id === activityJumpAttentionId,
    );
  const updateAttentionDraft = useCallback(
    (attentionId: string, update: CodexAttentionDraftUpdater) => {
      setAttentionDrafts((current) => ({
        ...current,
        [attentionId]: update(
          current[attentionId] ?? { selected: {}, other: {} },
        ),
      }));
    },
    [],
  );
  const {
    expanded: expandedCodexActivityByMessageId,
    explicit: explicitCodexActivityByMessageId,
    setExpanded: setExpandedCodexActivityByMessageId,
    setExplicit: setExplicitCodexActivityByMessageId,
  } = useActivityVisibility(activityVisibilityKey ?? actions?.store ?? actions);
  const projectedAttentionIds = new Set<string>();
  for (const [, message] of messages) {
    const projection = field<any>(message, "acp_attention_response");
    const attentionId =
      projection?.get?.("attention_id") ?? projection?.attention_id;
    if (attentionId) projectedAttentionIds.add(attentionId);
  }
  const displayedAttentionRecords = attentionRecords.filter((record) => {
    const date = Date.parse(record.message_date ?? "");
    const owner = Number.isFinite(date)
      ? getMessageAtDate({ messages, date })
      : undefined;
    const messageId = owner ? field<string>(owner, "message_id") : undefined;
    return showAttentionInFooter({
      record,
      hasDraftResponse: attentionDrafts[record.attention_id]?.submitted != null,
      projected: projectedAttentionIds.has(record.attention_id),
      ownerActive: owner
        ? field(owner, "generating") === true ||
          resolvedMessageAcpState({ message: owner, acpState }) === "running"
        : undefined,
      ownerExpanded: messageId
        ? expandedCodexActivityByMessageId[messageId] === true
        : undefined,
    });
  });
  const codexActivityBlocksStoreRef = useRef<
    CodexActivityBlocksStore | undefined
  >(undefined);
  if (codexActivityBlocksStoreRef.current == null) {
    codexActivityBlocksStoreRef.current = createCodexActivityBlocksStore();
  }
  const codexActivityBlocksStore = codexActivityBlocksStoreRef.current;
  const turnActivityStoreRef = useRef<TurnActivityStore | undefined>(undefined);
  if (turnActivityStoreRef.current == null) {
    turnActivityStoreRef.current = createTurnActivityStore();
  }
  const turnActivityStore = turnActivityStoreRef.current;
  // Re-render when any turn's activity rows change.
  useSyncExternalStore(
    turnActivityStore.subscribeRows,
    turnActivityStore.rowsVersion,
    turnActivityStore.rowsVersion,
  );
  const narrow = useNarrowChatViewport();
  const editorTheme = useEffectiveEditorThemeForPath(project_id, path);
  const turnRowContext = useTurnListRowContexts({
    store: turnActivityStore,
    actions,
    project_id,
    path,
    account_id,
    fontSize,
    editorTheme,
    searchQuery,
    readOnly,
    onOpenGitBrowser,
  });

  // One list row per message, preceded by the rows of its agent activity, so
  // user input and agent output form a single linear, virtualized stream.
  const feedTurns: { messageId: string; message: ChatMessageTyped }[] = [];
  const listRows: ChatListRow[] = [];
  const messageRowIndexes: number[] = [];
  for (let index = 0; index < sortedDates.length; index += 1) {
    const date = sortedDates[index];
    const message = getMessageAtDate({ messages, date: parseFloat(date) });
    const messageId = message
      ? `${field<string>(message, "message_id") ?? ""}`.trim()
      : "";
    if (
      message != null &&
      messageId &&
      needsTurnActivityFeed(
        message,
        expandedCodexActivityByMessageId[messageId] === true,
      )
    ) {
      feedTurns.push({ messageId, message });
      const activity = turnActivityStore.get(messageId);
      const rows = activity?.rows ?? [];
      if (activity != null && rows.length > 0) {
        const context = turnRowContext(message, activity);
        rows.forEach((row, i) => {
          listRows.push({
            kind: "turn",
            key: `${date}#${row.id}`,
            row,
            first: i === 0,
            last: i === rows.length - 1,
            context,
          });
        });
      }
    }
    messageRowIndexes[index] = listRows.length;
    listRows.push({ kind: "message", key: date, messageIndex: index });
  }
  const feedMessageIds = new Set(feedTurns.map(({ messageId }) => messageId));
  const rowKeys = listRows.map(({ key }) => key);
  const lastMessageRow = messageRowIndexes[sortedDates.length - 1] ?? 0;
  if (rowLookupRef) {
    rowLookupRef.current = {
      forMessageIndex: (index) => messageRowIndexes[index] ?? index,
    };
  }
  const allRowKeysRef = useRef<string[]>([]);
  allRowKeysRef.current = [...rowKeys, "end"];
  const initialAnchorIndex =
    initialAnchor?.atBottom === false
      ? resolveChatViewportAnchorIndex(initialAnchor, rowKeys)
      : undefined;
  // Start at newest unless we have a saved viewport anchor.
  const initialIndex = Math.max(initialAnchorIndex ?? lastMessageRow, 0);
  const pendingActivityScrollRef = useRef<string | undefined>(undefined);
  const userScrollIntentRef = useRef(false);
  const userScrollIntentTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const rowKeysRef = useRef(rowKeys);
  const anchorCaptureFrameRef = useRef<number | undefined>(undefined);
  const anchorRestoreTokenRef = useRef(0);
  const anchorRestoreTimersRef = useRef<ReturnType<typeof setTimeout>[]>([]);
  const visibilityRestoreTokenRef = useRef(0);
  const visibilityRestoreTimersRef = useRef<ReturnType<typeof setTimeout>[]>(
    [],
  );
  const suppressAnchorCaptureUntilRef = useRef(0);
  const suppressAnchorRestoreUntilRef = useRef(0);
  const isVisibleRef = useRef(isVisible);

  rowKeysRef.current = rowKeys;
  isVisibleRef.current = isVisible;

  const clearAnchorRestoreTimers = () => {
    anchorRestoreTokenRef.current += 1;
    for (const timer of anchorRestoreTimersRef.current) {
      clearTimeout(timer);
    }
    anchorRestoreTimersRef.current = [];
  };

  const clearVisibilityRestoreTimers = () => {
    visibilityRestoreTokenRef.current += 1;
    for (const timer of visibilityRestoreTimersRef.current) {
      clearTimeout(timer);
    }
    visibilityRestoreTimersRef.current = [];
  };

  const scheduleAnchorCapture = useCallback(
    (forceAtBottom?: boolean) => {
      if (!useVirtuoso) return;
      if (!isVisibleRef.current) return;
      if (!forceAtBottom && Date.now() < suppressAnchorCaptureUntilRef.current)
        return;
      if (anchorCaptureFrameRef.current != null) return;
      // A capture runs a frame later. If the thread changed meanwhile (e.g.,
      // momentum scrolling while clicking another thread), the rows and
      // scroller now belong to that thread; saving them under this thread's
      // key would later restore this thread to a foreign message.
      const capture = () => {
        anchorCaptureFrameRef.current = undefined;
        if (cacheIdRef.current !== cacheId) return;
        if (
          !forceAtBottom &&
          Date.now() < suppressAnchorCaptureUntilRef.current
        )
          return;
        if (!isVisibleRef.current) return;
        const anchor = captureChatViewportAnchor({
          // Streaming can grow a row before Virtuoso follows it. Preserve the
          // user's bottom-following intent across that intermediate layout.
          forceAtBottom: forceAtBottom || keepBottomAnchoredRef?.current,
          scroller: scrollerRef.current,
          sortedDates: rowKeysRef.current,
        });
        saveChatViewportAnchor(cacheId, anchor);
      };
      if (typeof requestAnimationFrame === "function") {
        anchorCaptureFrameRef.current = requestAnimationFrame(capture);
      } else {
        anchorCaptureFrameRef.current = window.setTimeout(capture, 0);
      }
    },
    [cacheId, keepBottomAnchoredRef, useVirtuoso],
  );

  const clearUserScrollIntentLater = () => {
    if (userScrollIntentTimerRef.current != null) {
      clearTimeout(userScrollIntentTimerRef.current);
    }
    userScrollIntentTimerRef.current = setTimeout(() => {
      userScrollIntentRef.current = false;
    }, 1000);
  };

  const markManualScrollAway = () => {
    journalScroll("manual-away");
    if (keepBottomAnchoredRef) {
      keepBottomAnchoredRef.current = false;
    }
    if (manualScrollRef) {
      manualScrollRef.current = true;
    }
    setManualScroll?.(true);
  };

  const markUserScrollIntent = () => {
    journalScroll("input");
    clearAnchorRestoreTimers();
    // Foreground/layout retries predate this input. They must not reload a
    // cached bottom anchor and erase the user's newer manual-scroll intent.
    clearVisibilityRestoreTimers();
    suppressAnchorCaptureUntilRef.current = 0;
    userScrollIntentRef.current = true;
    clearUserScrollIntentLater();
  };

  useEffect(() => {
    return () => {
      if (userScrollIntentTimerRef.current != null) {
        clearTimeout(userScrollIntentTimerRef.current);
      }
      if (anchorCaptureFrameRef.current != null) {
        if (typeof cancelAnimationFrame === "function") {
          cancelAnimationFrame(anchorCaptureFrameRef.current);
        } else {
          clearTimeout(anchorCaptureFrameRef.current);
        }
      }
      clearAnchorRestoreTimers();
      for (const timer of visibilityRestoreTimersRef.current) {
        clearTimeout(timer);
      }
      visibilityRestoreTimersRef.current = [];
      anchorCaptureFrameRef.current = undefined;
      userScrollIntentRef.current = false;
      suppressAnchorCaptureUntilRef.current = 0;
      suppressAnchorRestoreUntilRef.current = 0;
    };
  }, [cacheId]);

  useEffect(() => {
    const latestLiveCodexTurnIdsByThread = new Map<string, string>();
    for (const date of sortedDates) {
      const message = getMessageAtDate({
        messages,
        date: parseFloat(date),
      });
      if (
        message == null ||
        !isAcpAssistantMessage(message) ||
        !isActiveAcpAssistantTurn({ message, acpState })
      ) {
        continue;
      }
      const messageId = `${field<string>(message, "message_id") ?? ""}`.trim();
      if (!messageId) continue;
      const threadKey =
        `${field<string>(message, "thread_id") ?? ""}`.trim() || messageId;
      latestLiveCodexTurnIdsByThread.set(threadKey, messageId);
    }
    const liveCodexTurnIds = Array.from(
      latestLiveCodexTurnIdsByThread.values(),
    );
    if (liveCodexTurnIds.length === 0) return;
    setExpandedCodexActivityByMessageId((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const messageId of liveCodexTurnIds) {
        if (next[messageId] != null) continue;
        next[messageId] = true;
        changed = true;
      }
      return changed ? next : prev;
    });
  }, [sortedDates, messages, acpState, setExpandedCodexActivityByMessageId]);

  const maybeBlockScrollEvent = (event: {
    preventDefault: () => void;
    stopPropagation: () => void;
    target?: EventTarget | null;
    deltaY?: number;
  }) => {
    const editableTarget = isEditableOrOverlayInteractionTarget(
      event.target ?? null,
    );
    if (!editableTarget && event.deltaY !== 0) {
      journalScroll("wheel", { dy: event.deltaY });
      markUserScrollIntent();
      if (event.deltaY == null || event.deltaY < 0) markManualScrollAway();
    }
    if (!blockScrollInput) return;
    if (editableTarget) return;
    event.preventDefault();
    event.stopPropagation();
  };

  const maybeBlockScrollKeys = (event: KeyboardEvent<HTMLDivElement>) => {
    if (
      isEditableOrOverlayInteractionTarget(event.target) ||
      isEditableOrOverlayInteractionTarget(document.activeElement)
    ) {
      return;
    }
    const key = `${event.key ?? ""}`.toLowerCase();
    if (
      [
        "arrowup",
        "arrowdown",
        "pageup",
        "pagedown",
        "home",
        "end",
        " ",
        "spacebar",
      ].includes(key)
    ) {
      markUserScrollIntent();
    }
    if (key === "arrowup" || key === "pageup" || key === "home") {
      markManualScrollAway();
    }
    if (!blockScrollInput) return;
    if (key === " " || key === "spacebar") {
      markManualScrollAway();
    }
    if (
      key === "arrowup" ||
      key === "arrowdown" ||
      key === "pageup" ||
      key === "pagedown" ||
      key === "home" ||
      key === "end" ||
      key === " " ||
      key === "spacebar"
    ) {
      event.preventDefault();
      event.stopPropagation();
    }
  };

  const resumeBottomFollowing = useCallback(() => {
    journalScroll("resume-bottom");
    // Explicit sends/newest requests supersede cached reading positions,
    // including delayed offset restoration already scheduled for them.
    clearAnchorRestoreTimers();
    clearVisibilityRestoreTimers();
    suppressAnchorCaptureUntilRef.current = 0;
    userScrollIntentRef.current = false;
    if (keepBottomAnchoredRef) keepBottomAnchoredRef.current = true;
    if (manualScrollRef) manualScrollRef.current = false;
    setManualScroll?.(false);
    setAtBottom(true);
    saveChatViewportAnchor(cacheId, {
      atBottom: true,
      date: rowKeysRef.current[rowKeysRef.current.length - 1],
      offsetPx: 0,
      savedAt: Date.now(),
    });
  }, [cacheId, keepBottomAnchoredRef, manualScrollRef, setManualScroll]);

  useEffect(() => {
    if (!resumeBottomFollowingRef) return;
    resumeBottomFollowingRef.current = resumeBottomFollowing;
    return () => {
      resumeBottomFollowingRef.current = undefined;
    };
  }, [resumeBottomFollowingRef, resumeBottomFollowing]);

  const forceScrollToBottom = useCallback(() => {
    resumeBottomFollowing();
    scheduleAnchorCapture(true);
    if (keepBottomAnchoredRef) {
      keepBottomAnchoredRef.current = true;
    }
    if (manualScrollRef) {
      manualScrollRef.current = false;
    }
    setManualScroll?.(false);
    scrollToBottomRef?.current?.(true);
  }, [
    resumeBottomFollowing,
    keepBottomAnchoredRef,
    manualScrollRef,
    scheduleAnchorCapture,
    scrollToBottomRef,
    setManualScroll,
  ]);

  const restoreSavedAnchor = useCallback(
    (anchor = loadChatViewportAnchor(cacheId)) => {
      if (!useVirtuoso || !anchor) return;
      if (!isVisibleRef.current) return;
      if (Date.now() < suppressAnchorRestoreUntilRef.current) return;
      if (scrollToDate != null || scrollToIndex != null) return;
      // Activity/search jumps are events, not pending state: ChatRoom passes
      // token 0 before any jump and never clears the dates. Treating them as
      // pending disabled every restore; the suppression window set when a jump
      // happens (below) is what keeps restores from fighting it.
      const dates = rowKeysRef.current;
      if (dates.length === 0) return;

      clearAnchorRestoreTimers();
      suppressAnchorCaptureUntilRef.current = Date.now() + 1200;
      journalScroll("anchor-restore", { atBottom: anchor.atBottom });

      // An anchor whose message is not among the rows (e.g., archived, or
      // from another thread) opens at the newest messages, like a fresh open.
      const index = anchor.atBottom
        ? undefined
        : resolveChatViewportAnchorIndex(anchor, dates);
      if (anchor.atBottom || index == null) {
        if (keepBottomAnchoredRef) {
          keepBottomAnchoredRef.current = true;
        }
        if (manualScrollRef) {
          manualScrollRef.current = false;
        }
        setManualScroll?.(false);
        setAtBottom(true);
        listVirtuosoRef.current?.scrollToIndex({
          index: Number.MAX_SAFE_INTEGER,
          behavior: INSTANT_SCROLL_BEHAVIOR,
        });
        scrollToBottomRef?.current?.(true);
        return;
      }

      // A freshly mounted list can report a transient bottom before this lands,
      // which saves an at-bottom anchor. Keep the reader's position saved.
      saveChatViewportAnchor(cacheId, anchor);
      if (keepBottomAnchoredRef) {
        keepBottomAnchoredRef.current = false;
      }
      if (manualScrollRef) {
        manualScrollRef.current = true;
      }
      setManualScroll?.(true);
      setAtBottom(false);
      // A retained chat shown again usually still renders its saved row, often
      // exactly in place. Snapping that row to the top first and then applying
      // the saved offset (on every retry) made the view flicker up and down;
      // only jump when the row is not rendered, otherwise just correct offset.
      const rendered =
        scrollerRef.current?.querySelector(`[data-item-index="${index}"]`) !=
        null;
      if (rendered) {
        restoreChatViewportAnchorOffset({
          anchor,
          scroller: scrollerRef.current,
          sortedDates: dates,
        });
      } else {
        listVirtuosoRef.current?.scrollToIndex({
          index,
          align: "start",
          behavior: INSTANT_SCROLL_BEHAVIOR,
        });
      }

      const token = ++anchorRestoreTokenRef.current;
      for (const delayMs of [0, 16, 75, 200, 500, 1000]) {
        const timer = setTimeout(() => {
          if (anchorRestoreTokenRef.current !== token) return;
          journalScroll("anchor-retry", { delayMs });
          restoreChatViewportAnchorOffset({
            anchor,
            scroller: scrollerRef.current,
            sortedDates: rowKeysRef.current,
          });
        }, delayMs);
        anchorRestoreTimersRef.current.push(timer);
      }
    },
    [
      cacheId,
      keepBottomAnchoredRef,
      listVirtuosoRef,
      manualScrollRef,
      scrollToBottomRef,
      scrollToDate,
      scrollToIndex,
      setManualScroll,
      useVirtuoso,
    ],
  );

  useEffect(() => {
    if (
      scrollToDate == null &&
      scrollToIndex == null &&
      activityJumpDate == null &&
      !activityJumpToken &&
      searchJumpDate == null &&
      !searchJumpToken
    ) {
      return;
    }
    clearAnchorRestoreTimers();
    suppressAnchorRestoreUntilRef.current = Date.now() + 1500;
  }, [
    activityJumpDate,
    activityJumpToken,
    scrollToDate,
    scrollToIndex,
    searchJumpDate,
    searchJumpToken,
  ]);

  // Restore on initial opens, chat identity changes, or when a retained chat is
  // shown again. Never on layout changes, new rows or window focus while the
  // chat stays visible: each restore suppresses anchor capture briefly, so
  // restoring during streaming would discard the user's scrolling and snap
  // the view back to the stale anchor.
  const wasHiddenRef = useRef(!isVisible);
  const restoredCacheIdRef = useRef<string | undefined>(undefined);
  const hasRows = sortedDates.length > 0;
  const restoreSavedAnchorRef = useRef(restoreSavedAnchor);
  restoreSavedAnchorRef.current = restoreSavedAnchor;
  useEffect(() => {
    if (!useVirtuoso) return;
    if (!isVisible) {
      wasHiddenRef.current = true;
      return;
    }
    if (!hasRows) return;
    if (!wasHiddenRef.current && restoredCacheIdRef.current === cacheId) return;
    wasHiddenRef.current = false;
    restoredCacheIdRef.current = cacheId;
    for (const timer of visibilityRestoreTimersRef.current) {
      clearTimeout(timer);
    }
    visibilityRestoreTimersRef.current = [];
    const token = ++visibilityRestoreTokenRef.current;
    // Every retry restores the position saved when the chat was left, not
    // whatever the settling list captured in between.
    const anchor = loadChatViewportAnchor(cacheId);
    restoreSavedAnchorRef.current(anchor);
    for (const delayMs of [16, 75, 250]) {
      const timer = setTimeout(() => {
        if (visibilityRestoreTokenRef.current !== token) return;
        restoreSavedAnchorRef.current(anchor);
      }, delayMs);
      visibilityRestoreTimersRef.current.push(timer);
    }
  }, [cacheId, hasRows, isVisible, useVirtuoso]);

  const scrollToNewestMessages = useCallback(() => {
    forceScrollToBottom();
    setAtBottom(true);
  }, [forceScrollToBottom]);

  const acpReplyParents = useMemo(
    () => acpReplyParentMessageIds(messages),
    [messages],
  );

  const renderMessage = (index: number) => {
    const date = sortedDates[index];
    const message: ChatMessageTyped | undefined = getMessageAtDate({
      messages,
      date: parseFloat(date),
    });
    if (message == null) {
      console.warn("empty message", { date, index, sortedDates });
      return <div style={{ height: "30px" }} />;
    }
    if (isContextClearedMarker(message)) {
      return (
        <div
          style={{
            ...CHAT_LOG_READING_WIDTH,
            paddingTop: index == 0 ? "20px" : undefined,
          }}
        >
          <Divider plain>Context cleared</Divider>
        </div>
      );
    }
    const messageId = `${field<string>(message, "message_id") ?? ""}`.trim();
    const messageAcpState = messageId
      ? resolvedMessageAcpState({
          message,
          acpState,
          hasAcpReply: acpReplyParents.has(messageId),
        })
      : undefined;
    const activitySteers = messageId
      ? activitySteersByAssistantMessageId?.get(messageId)
      : undefined;
    const attachedSteers = messageId
      ? attachedSteersByParentMessageId
          ?.get(messageId)
          ?.filter(
            (steer) =>
              !steer.assistantMessageId ||
              expandedCodexActivityByMessageId[steer.assistantMessageId] !==
                true,
          )
      : undefined;
    const expandedCodexActivity = messageId
      ? expandedCodexActivityByMessageId[messageId] === true
      : false;
    const cachedCodexActivityBlocks = messageId
      ? codexActivityBlocksStore.getSnapshot(messageId)
      : undefined;
    const allowAsyncCompletedCodexActivityLoad =
      expandedCodexActivity &&
      field<boolean>(message, "generating") !== true &&
      (explicitCodexActivityByMessageId[messageId] === true ||
        cachedCodexActivityBlocks == null);

    const is_thread = numChildren != null && isThread(message, numChildren);
    const h = virtuosoHeightsRef.current?.[date];
    const shouldDim = false;

    const wrapperStyle: CSSProperties = {
      ...CHAT_LOG_READING_WIDTH,
      overflow: "hidden",
      paddingTop: index == 0 ? "20px" : undefined,
      opacity: shouldDim ? 0.7 : 1,
    };

    return (
      <div style={wrapperStyle}>
        <DivTempHeight height={h ? `${h}px` : undefined}>
          <ReactiveActivitySteersMessage
            steerMessageId={messageId}
            messages={messages}
            key={date}
            index={index}
            account_id={account_id}
            user_map={user_map}
            message={message}
            selected={date == selectedDate}
            project_id={project_id}
            path={path}
            font_size={fontSize}
            actions={actions}
            is_thread={is_thread}
            is_thread_body={is_thread && parentMessageId(message) != null}
            is_prev_sender={isPrevMessageSender(index, sortedDates, messages)}
            show_avatar={!isNextMessageSender(index, sortedDates, messages)}
            mode={mode}
            get_user_name={(account_id: string | undefined) =>
              typeof account_id === "string"
                ? getUserName(user_map, account_id)
                : "Unknown name"
            }
            scroll_into_view={() =>
              listVirtuosoRef.current?.scrollIntoView({
                index: messageRowIndexes[index] ?? index,
              })
            }
            allowReply={
              !readOnly &&
              !singleThreadView &&
              (() => {
                const next = getMessageAtDate({
                  messages,
                  date: parseFloat(sortedDates[index + 1]),
                });
                return next == null ? true : parentMessageId(next) == null;
              })()
            }
            threadViewMode={singleThreadView}
            acpState={messageAcpState}
            attachedSteers={attachedSteers}
            activitySteers={activitySteers}
            expandedCodexActivity={expandedCodexActivity}
            allowAsyncCompletedCodexActivityLoad={
              !readOnly && allowAsyncCompletedCodexActivityLoad
            }
            cachedCodexActivityBlocks={cachedCodexActivityBlocks}
            codexActivityBlocksStore={codexActivityBlocksStore}
            activityFeed={feedMessageIds.has(messageId)}
            onCachedCodexActivityBlocksChange={
              messageId
                ? (blocks) => codexActivityBlocksStore.set(messageId, blocks)
                : undefined
            }
            onExpandedCodexActivityChange={
              messageId
                ? (visible: boolean) => {
                    // Show newly expanded activity, which is inserted above
                    // the message.
                    if (visible) pendingActivityScrollRef.current = messageId;
                    setExplicitCodexActivityByMessageId((prev) => {
                      if ((prev[messageId] === true) === visible) {
                        return prev;
                      }
                      if (!visible) {
                        const next = { ...prev };
                        delete next[messageId];
                        return next;
                      }
                      return { ...prev, [messageId]: true };
                    });
                    setExpandedCodexActivityByMessageId((prev) => {
                      if (prev[messageId] === visible) {
                        return prev;
                      }
                      return { ...prev, [messageId]: visible };
                    });
                  }
                : undefined
            }
            dim={shouldDim}
            searchHighlight={searchQuery}
            openActivityToken={
              activityJumpDate === date ? activityJumpToken : undefined
            }
            focusAttentionId={
              activityJumpDate === date ? activityJumpAttentionId : undefined
            }
            onOpenGitBrowser={readOnly ? undefined : onOpenGitBrowser}
            suppressInlineCodexStatus={suppressInlineCodexStatusDate === date}
            turnSuperseded={supersededDates.has(date)}
            read_only={readOnly}
          />
        </DivTempHeight>
      </div>
    );
  };

  // react-virtuoso republishes changed function props synchronously from a
  // layout effect. Chat messages can rerender several times per second while
  // streaming, so keep the functions stable and forward them to current state
  // through this ref instead of restarting Virtuoso's measurement graph.
  const virtuosoCallbackStateRef = useRef({
    keepBottomAnchoredRef,
    manualScrollRef,
    markManualScrollAway,
    onAtTopStateChange,
    scheduleAnchorCapture,
    setManualScroll,
    lastMessageRow,
  });
  virtuosoCallbackStateRef.current = {
    keepBottomAnchoredRef,
    manualScrollRef,
    markManualScrollAway,
    onAtTopStateChange,
    scheduleAnchorCapture,
    setManualScroll,
    lastMessageRow,
  };

  // What a row's measured height depends on: its content (message rows are
  // keyed by their date) and the log's width and font size.
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const rowContentIdentity = (key: string): string => {
    if (key.includes("#")) return "";
    const message = getMessageAtDate({
      messages: messagesRef.current,
      date: parseFloat(key),
    });
    return message ? `${newest_content(message)?.length ?? 0}` : "";
  };
  const fontSizeRef = useRef(fontSize);
  fontSizeRef.current = fontSize;
  const logLayout = (): string =>
    `${fontSizeRef.current ?? ""}|${Math.round((scrollerRef.current?.clientWidth ?? 0) / 40)}`;
  const undoScrollWritesRef = useRef<(() => void) | undefined>(undefined);
  const handleVirtuosoScrollerRef = useCallback(
    (node: HTMLElement | Window | null) => {
      undoScrollWritesRef.current?.();
      undoScrollWritesRef.current = undefined;
      scrollerRef.current = node instanceof HTMLElement ? node : null;
      if (scrollerRef.current)
        undoScrollWritesRef.current = journalScrollWrites(scrollerRef.current);
    },
    [],
  );
  const measureVirtuosoItem = useCallback((element: HTMLElement) => {
    const height = measureChatVirtuosoItemHeight(element);
    const data = element.getAttribute("data-item-index");
    const key =
      data == null ? undefined : allRowKeysRef.current[parseInt(data)];
    if (key != null) {
      const before = virtuosoHeightsRef.current[key];
      if (before != null && before !== height) {
        // Above the screen, the list moves the reader to compensate.
        const scroller = scrollerRef.current;
        journalScroll("resize", {
          index: data,
          from: before,
          to: height,
          above:
            scroller != null &&
            element.getBoundingClientRect().top <
              scroller.getBoundingClientRect().top,
        });
      }
      virtuosoHeightsRef.current[key] = height;
      // Opening this chat again starts from real heights.
      rememberRowHeight(cacheIdRef.current, key, height, {
        content: rowContentIdentity(key),
        layout: logLayout(),
      });
    }
    return height;
  }, []);
  type ChatVirtualRow = {
    key: string;
    render: () => ReactNode;
  };
  // Keys stay stable when guidance changes: remounting a live turn would drop
  // the reader's selection and re-measure its whole activity. Mounted rows get
  // new render functions through `data`, and guidance through context.
  const turnRowInset = narrow ? NARROW_TURN_ROW_INSET : TURN_ROW_INSET;
  // Heights for rows not drawn yet: measured ones as measured (also from an
  // earlier visit to this chat), others estimated from their Markdown. The
  // list uses them when it mounts, so its first guesses are close.
  const heightEstimates = useMemo(
    () => [
      ...listRows.map((listRow) => {
        const remembered = rememberedRowHeight(cacheId, listRow.key, {
          content: rowContentIdentity(listRow.key),
          layout: scrollerRef.current ? logLayout() : undefined,
        });
        if (remembered != null) return remembered;
        if (listRow.kind !== "message") return 48;
        const message = getMessageAtDate({
          messages,
          date: parseFloat(sortedDates[listRow.messageIndex]),
        });
        return estimateMessageRowHeight(
          message ? newest_content(message) : undefined,
        );
      }),
      // The end row (attention cards).
      40,
    ],
    // Only read when the list mounts: recomputing as rows change is enough.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [cacheId, listRows.length],
  );
  // Images in the log keep one height loaded or not.
  const parentFileContext = useFileContext();
  const logFileContext = useMemo(
    () => ({ ...parentFileContext, imageBoxHeight: CHAT_IMAGE_BOX_HEIGHT }),
    [parentFileContext],
  );
  const virtuosoData: ChatVirtualRow[] = [
    ...listRows.map((listRow) => ({
      key: listRow.key,
      render:
        listRow.kind === "message"
          ? () => renderMessage(listRow.messageIndex)
          : () => (
              <div style={CHAT_LOG_READING_WIDTH}>
                <div style={turnRowInset}>
                  <TurnActivityListRow
                    row={listRow.row}
                    first={listRow.first}
                    last={listRow.last}
                    context={listRow.context}
                  />
                </div>
              </div>
            ),
    })),
    {
      key: "end",
      render: () => (
        <div
          style={{
            ...CHAT_LOG_READING_WIDTH,
            padding: "8px 12px 25px",
          }}
        >
          {displayedAttentionRecords.map((record) => (
            <div key={record.attention_id} style={{ marginTop: 8 }}>
              <CodexAttentionCard
                initialRecord={record}
                responseInActivity={projectedAttentionIds.has(
                  record.attention_id,
                )}
                draft={attentionDrafts[record.attention_id]}
                onDraftChange={(update) =>
                  updateAttentionDraft(record.attention_id, update)
                }
              />
            </div>
          ))}
        </div>
      ),
    },
  ];
  const renderVirtuosoItem = useMemo(
    () =>
      virtuosoItemContent((_index: number, row: ChatVirtualRow) =>
        row.render(),
      ),
    [],
  );
  const computeVirtuosoItemKey = useMemo(
    () => virtuosoItemKey((_index: number, row: ChatVirtualRow) => row.key),
    [],
  );
  const handleVirtuosoRangeChanged = useCallback(
    ({ endIndex }: { endIndex: number }) => {
      const {
        manualScrollRef,
        markManualScrollAway,
        scheduleAnchorCapture,
        lastMessageRow,
      } = virtuosoCallbackStateRef.current;
      if (!manualScrollRef) return;
      scheduleAnchorCapture();
      if (endIndex < lastMessageRow && userScrollIntentRef.current) {
        markManualScrollAway();
      }
    },
    [],
  );
  const handleVirtuosoAtBottomStateChange = useCallback((atBottom: boolean) => {
    const {
      keepBottomAnchoredRef,
      manualScrollRef,
      markManualScrollAway,
      scheduleAnchorCapture,
      setManualScroll,
    } = virtuosoCallbackStateRef.current;
    if (!manualScrollRef) return;
    if (atBottom) {
      scheduleAnchorCapture(true);
      if (keepBottomAnchoredRef) {
        keepBottomAnchoredRef.current = true;
      }
      manualScrollRef.current = false;
      setManualScroll?.(false);
    } else if (userScrollIntentRef.current) {
      markManualScrollAway();
      scheduleAnchorCapture();
    }
    journalScroll("at-bottom", { atBottom });
    setAtBottom(atBottom);
  }, []);
  const handleVirtuosoAtTopStateChange = useCallback((atTop: boolean) => {
    virtuosoCallbackStateRef.current.onAtTopStateChange?.(atTop);
  }, []);
  const handleVirtuosoScroll = useCallback(() => {
    const scroller = scrollerRef.current;
    if (scroller != null)
      journalScroll("scroll", {
        top: Math.round(scroller.scrollTop),
        height: scroller.scrollHeight,
      });
    if (scroller != null && isVisibleRef.current) {
      visibleScrollTopRef.current = {
        cacheId: cacheIdRef.current,
        scrollTop: scroller.scrollTop,
      };
    }
    virtuosoCallbackStateRef.current.scheduleAnchorCapture();
  }, []);

  // Moving a retained chat in the DOM (e.g., a parent reordering keyed
  // siblings) resets its scrollTop to 0 without telling Virtuoso. Returning
  // would then show the oldest rows, and the next capture would save the top as
  // the reading position. Put the last visible offset back before paint; the
  // resulting scroll event resyncs Virtuoso, and the anchor restore corrects any
  // growth that happened while hidden.
  useLayoutEffect(() => {
    if (!useVirtuoso || !isVisible) return;
    const scroller = scrollerRef.current;
    const last = visibleScrollTopRef.current;
    if (scroller == null || last == null || last.cacheId !== cacheId) return;
    if (scroller.scrollTop === 0 && last.scrollTop > 0) {
      scroller.scrollTop = last.scrollTop;
    }
  }, [cacheId, isVisible, useVirtuoso]);

  useEffect(() => {
    if (!scrollToBottomRef || useVirtuoso) return;
    scrollToBottomRef.current = () => {
      endRef.current?.scrollIntoView({ block: "end" });
    };
  }, [scrollToBottomRef, useVirtuoso]);

  useEffect(() => {
    const messageId = pendingActivityScrollRef.current;
    if (!messageId || !useVirtuoso) return;
    const index = listRows.findIndex(
      (row) => row.kind === "turn" && row.context.messageId === messageId,
    );
    if (index < 0) return;
    pendingActivityScrollRef.current = undefined;
    markManualScrollAway();
    journalScroll("jump", { reason: "activity-jump" });
    listVirtuosoRef.current?.scrollToIndex({
      index,
      align: "start",
      behavior: INSTANT_SCROLL_BEHAVIOR,
    });
  });

  useEffect(() => {
    if (!showTurnOutputRef) return;
    const showTurnOutput = (messageId: string) => {
      let index = -1;
      listRows.forEach((row, i) => {
        if (row.kind === "turn") {
          if (
            row.context.messageId === messageId &&
            row.row.kind !== "guidance"
          )
            index = i;
        } else if (
          index < 0 &&
          // No output yet: the turn's own row.
          field<string>(
            getMessageAtDate({
              messages,
              date: parseFloat(sortedDates[row.messageIndex]),
            }),
            "message_id",
          ) === messageId
        ) {
          index = i;
        }
      });
      if (index < 0) return;
      markManualScrollAway();
      setAtBottom(false);
      journalScroll("jump", { reason: "running-answer" });
      listVirtuosoRef.current?.scrollToIndex({
        index,
        align: "start",
        behavior: INSTANT_SCROLL_BEHAVIOR,
      });
    };
    showTurnOutputRef.current = showTurnOutput;
    return () => {
      if (showTurnOutputRef.current === showTurnOutput)
        showTurnOutputRef.current = undefined;
    };
  });

  // A jump to an attention card is an event: apply each one once. It used to
  // re-run whenever the row count changed, so every new message scrolled a
  // reader back to the card for as long as the request existed.
  const appliedAttentionJumpRef = useRef<string | undefined>(undefined);
  const rowCountRef = useRef(rowKeys.length);
  rowCountRef.current = rowKeys.length;
  useEffect(() => {
    if (!activityJumpAttentionId || !attentionJumpExists) {
      return;
    }
    const jump = `${activityJumpAttentionId}:${activityJumpToken ?? 0}`;
    if (appliedAttentionJumpRef.current === jump) return;
    appliedAttentionJumpRef.current = jump;
    if (useVirtuoso) {
      journalScroll("jump", { reason: "activity-jump-2" });
      listVirtuosoRef.current?.scrollToIndex({
        index: rowCountRef.current,
        align: "center",
        behavior: INSTANT_SCROLL_BEHAVIOR,
      });
    }
    let canceled = false;
    let frame: number | undefined;
    let attempts = 0;
    const focusCard = () => {
      if (canceled) return;
      const nodes =
        listContainerRef.current?.querySelectorAll<HTMLElement>(
          "[data-codex-attention-id]",
        ) ?? [];
      const node = [...nodes].find(
        ({ dataset }) => dataset.codexAttentionId === activityJumpAttentionId,
      );
      if (node) {
        node.scrollIntoView({ block: "nearest" });
        node.focus({ preventScroll: true });
        return;
      }
      if (++attempts < 8) {
        frame = requestAnimationFrame(focusCard);
      }
    };
    frame = requestAnimationFrame(focusCard);
    return () => {
      canceled = true;
      if (frame != null) cancelAnimationFrame(frame);
    };
  }, [
    activityJumpAttentionId,
    attentionJumpExists,
    activityJumpToken,
    listVirtuosoRef,
    useVirtuoso,
  ]);

  useEffect(() => {
    if (!useVirtuoso) return;
    const host = listContainerRef.current;
    if (!host || !scrollToBottomRef || !keepBottomAnchoredRef) return;
    let frameId: number | undefined;
    const scheduleLayoutRestore = () => {
      const anchor = loadChatViewportAnchor(cacheId);
      if (!isVisibleRef.current) return;
      // A reader away from the bottom keeps their own position as rows grow.
      if (anchor && !anchor.atBottom) return;
      if (manualScrollRef?.current) return;
      if (!keepBottomAnchoredRef.current) return;
      if (anyOverlayOpen) return;
      if (frameId != null) {
        cancelAnimationFrame(frameId);
      }
      frameId = requestAnimationFrame(() => {
        frameId = undefined;
        if (manualScrollRef?.current) return;
        if (!keepBottomAnchoredRef.current) return;
        if (anyOverlayOpen) return;
        journalScroll("layout-restore");
        scrollToBottomRef.current?.(true);
      });
    };
    const onLoad = (event: Event) => {
      if (!(event.target instanceof HTMLImageElement)) return;
      scheduleLayoutRestore();
    };
    const resizeObserver =
      typeof ResizeObserver === "undefined"
        ? undefined
        : new ResizeObserver((entries) => {
            for (const entry of entries) {
              const target = entry.target as HTMLElement | undefined;
              // Rows change size while streaming; the scroller itself changes
              // size when the composer below it grows or shrinks.
              if (
                target?.dataset?.itemIndex == null &&
                target?.dataset?.virtuosoScroller == null
              )
                continue;
              scheduleLayoutRestore();
              break;
            }
          });
    const observed = new Set<HTMLElement>();
    const observeVisibleItems = () => {
      if (!resizeObserver) return;
      const scroller = host.querySelector<HTMLElement>(
        "[data-virtuoso-scroller]",
      );
      if (scroller && !observed.has(scroller)) {
        observed.add(scroller);
        resizeObserver.observe(scroller);
      }
      const items = host.querySelectorAll<HTMLElement>("[data-item-index]");
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i];
        if (observed.has(item)) continue;
        observed.add(item);
        resizeObserver.observe(item);
      }
    };
    const mutationObserver = new MutationObserver(() => {
      observeVisibleItems();
    });
    observeVisibleItems();
    mutationObserver.observe(host, { childList: true, subtree: true });
    host.addEventListener("load", onLoad, true);
    return () => {
      host.removeEventListener("load", onLoad, true);
      mutationObserver.disconnect();
      resizeObserver?.disconnect();
      if (frameId != null) {
        cancelAnimationFrame(frameId);
      }
    };
  }, [
    anyOverlayOpen,
    cacheId,
    keepBottomAnchoredRef,
    manualScrollRef,
    scrollToBottomRef,
    useVirtuoso,
  ]);

  useEffect(() => {
    if (!useVirtuoso) return;
    if (!sortedDates.length) return;
    const id = setTimeout(() => {
      const host = listContainerRef.current;
      if (!host) return;
      const scroller = host.querySelector<HTMLElement>(
        "[data-virtuoso-scroller]",
      );
      if (!scroller) return;
      if (scroller.getBoundingClientRect().height > 0) return;
      // Defensive self-heal for intermittent layout collapse in some sessions.
      const parent = scroller.parentElement as HTMLElement | null;
      if (parent) {
        parent.style.display = "flex";
        parent.style.flex = "1 1 0";
        parent.style.minHeight = "0";
      }
      scroller.style.flex = "1 1 0";
      scroller.style.minHeight = "0";
      scroller.style.height = "100%";
    }, 0);
    return () => clearTimeout(id);
  }, [sortedDates.length, useVirtuoso]);

  const feeds = feedTurns.map(({ messageId, message }) => (
    <ChatTurnActivityFeed
      key={messageId}
      store={turnActivityStore}
      blocksCache={codexActivityBlocksStore}
      messageId={messageId}
      message={message}
      actions={actions}
      project_id={project_id}
      path={path}
      activitySteers={activitySteersByAssistantMessageId?.get(messageId)}
      expanded={expandedCodexActivityByMessageId[messageId] === true}
      explicitlyExpanded={explicitCodexActivityByMessageId[messageId] === true}
      readOnly={readOnly}
    />
  ));

  if (!useVirtuoso) {
    return (
      <div
        ref={listContainerRef}
        style={MESSAGE_LIST_CONTAINER_STYLE}
        onWheelCapture={maybeBlockScrollEvent}
        onTouchMoveCapture={maybeBlockScrollEvent}
        onKeyDownCapture={maybeBlockScrollKeys}
        onPointerDownCapture={markUserScrollIntent}
      >
        <TurnActivityStoreContext.Provider value={turnActivityStore}>
          {feeds}
          {virtuosoData.slice(0, -1).map((row) => (
            <Fragment key={row.key}>{row.render()}</Fragment>
          ))}
        </TurnActivityStoreContext.Provider>
        <div
          ref={endRef}
          style={{ ...CHAT_LOG_READING_WIDTH, padding: "8px 12px 25px" }}
        >
          {displayedAttentionRecords.map((record) => (
            <div key={record.attention_id} style={{ marginTop: 8 }}>
              <CodexAttentionCard
                initialRecord={record}
                responseInActivity={projectedAttentionIds.has(
                  record.attention_id,
                )}
                draft={attentionDrafts[record.attention_id]}
                onDraftChange={(update) =>
                  updateAttentionDraft(record.attention_id, update)
                }
              />
            </div>
          ))}
        </div>
      </div>
    );
  }

  return (
    <div
      ref={listContainerRef}
      tabIndex={-1}
      style={MESSAGE_LIST_CONTAINER_STYLE}
      onWheelCapture={maybeBlockScrollEvent}
      onTouchMoveCapture={maybeBlockScrollEvent}
      onKeyDownCapture={maybeBlockScrollKeys}
      onPointerDownCapture={markUserScrollIntent}
    >
      <TurnActivityStoreContext.Provider value={turnActivityStore}>
        {feeds}
        <FileContext.Provider value={logFileContext}>
          <StatefulVirtuoso
            style={CHAT_VIRTUOSO_STYLE}
            ref={listVirtuosoRef}
            scrollerRef={handleVirtuosoScrollerRef}
            totalCount={virtuosoData.length}
            data={virtuosoData}
            context={virtuosoCallbackStateRef.current}
            cacheId={cacheId}
            persistState={false}
            increaseViewportBy={CHAT_VIRTUOSO_INCREASE_VIEWPORT_BY}
            initialTopMostItemIndex={initialIndex}
            atTopThreshold={240}
            // Sub-pixel re-measurement and streaming output jitter around the
            // default 4px; a little slack keeps "at bottom" stable.
            atBottomThreshold={24}
            itemSize={measureVirtuosoItem}
            heightEstimates={heightEstimates}
            // Correct a row's size in the frame it changes, not the next one:
            // no frame drawn at the old size.
            skipAnimationFrameInResizeObserver
            itemContent={renderVirtuosoItem}
            computeItemKey={computeVirtuosoItemKey}
            rangeChanged={
              manualScrollRef ? handleVirtuosoRangeChanged : undefined
            }
            atBottomStateChange={
              manualScrollRef ? handleVirtuosoAtBottomStateChange : undefined
            }
            atTopStateChange={
              onAtTopStateChange ? handleVirtuosoAtTopStateChange : undefined
            }
            onScroll={handleVirtuosoScroll}
            followOutput={
              isVisible && !manualScroll && atBottom && !anyOverlayOpen
            }
          />
        </FileContext.Provider>
      </TurnActivityStoreContext.Provider>
      {showNewestMessagesButton ? (
        <Button
          aria-label="Scroll to newest messages"
          size="small"
          type="primary"
          style={NEWEST_MESSAGES_BUTTON_STYLE}
          onClick={scrollToNewestMessages}
        >
          Newest messages
        </Button>
      ) : null}
    </div>
  );
}
