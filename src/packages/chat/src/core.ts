import type {
  CodexCompletionNotificationOverride,
  CodexThreadConfig,
} from "./acp";
import type {
  CodexGoalSnapshot,
  CodexGoalCommand,
  CodexGoalAck,
} from "@cocalc/util/ai/codex-goal";
import type { AcpHarnessRuntime } from "@cocalc/util/ai/runtime";

export const CHAT_SCHEMA_V2 = 2;
export const CHAT_THREAD_META_ROW_DATE = "1970-01-01T00:00:00.000Z";
export const CHAT_PRIMARY_KEYS = [
  "date",
  "sender_id",
  "event",
  "message_id",
  "thread_id",
] as const;
export const CHAT_STRING_COLS = ["input"] as const;

function normalizeThreadIdPart(threadId: string): string {
  const trimmed = `${threadId ?? ""}`.trim();
  if (!trimmed) {
    throw new Error("thread_id is required");
  }
  return trimmed;
}

export function threadConfigSenderId(threadId: string): string {
  return `__thread_config__:${normalizeThreadIdPart(threadId)}`;
}

export function threadStateSenderId(threadId: string): string {
  return `__thread_state__:${normalizeThreadIdPart(threadId)}`;
}

export function threadConfigRecordKey(threadId: string) {
  const normalized = normalizeThreadIdPart(threadId);
  return {
    event: "chat-thread-config" as const,
    sender_id: threadConfigSenderId(normalized),
    date: CHAT_THREAD_META_ROW_DATE,
    thread_id: normalized,
  };
}

export function threadStateRecordKey(threadId: string) {
  const normalized = normalizeThreadIdPart(threadId);
  return {
    event: "chat-thread-state" as const,
    sender_id: threadStateSenderId(normalized),
    date: CHAT_THREAD_META_ROW_DATE,
    thread_id: normalized,
  };
}

export interface MessageHistory {
  author_id: string;
  content: string;
  date: string;
}

export interface InlineCodeLink {
  code: string;
  abs_path: string;
  display_path_at_turn: string;
  workspace_root_at_turn?: string;
  line?: number;
  col?: number;
  // Legacy field kept optional for backward compatibility.
  project_path?: string;
}

export interface ChatMessage {
  artifact_feedback?: import("./artifacts").ArtifactFeedback;
  event: "chat";
  sender_id: string;
  history: MessageHistory[];
  date: Date | string;
  schema_version?: number;
  generating?: boolean;
  editing?: string[];
  feedback?: Record<string, unknown>;
  acp_events?: any[];
  acp_log_store?: string | null;
  acp_log_key?: string | null;
  acp_log_thread?: string | null;
  acp_log_turn?: string | null;
  acp_log_subject?: string | null;
  acp_live_log_stream?: string | null;
  acp_live_preview_stream?: string | null;
  acp_thread_id?: string | null;
  // Legacy: set on replies of the retired scheduled thread automations, which
  // ran in their own sessions. Read only, so those sessions are never resumed.
  acp_automation_id?: string | null;
  acp_started_at_ms?: number;
  // Project-visible working directory of this turn, not the current thread preference.
  acp_working_directory?: string;
  acp_guidance_delivered_at_ms?: number;
  /** This automatic message resumes, at this time (ms), a turn whose agent's
   * program died. Null once it runs or was stopped. */
  acp_resume_at?: number | null;
  acp_usage?: any;
  acp_config?: CodexThreadConfig;
  acp_account_id?: string;
  acp_runtime_kind?: "codex" | "acp";
  acp_state?: "queued" | "running" | null;
  acp_manager_finished?: boolean;
  acp_active_descendant_thread_ids?: string[];
  acp_active_descendant_agents?: number;
  acp_background_terminal_processes?: number;
  acp_ai_usage_may_continue?: boolean;
  message_id?: string;
  thread_id?: string;
  parent_message_id?: string;
  inline_code_links?: InlineCodeLink[] | null;
}

export interface HistoryEntryInput {
  author_id: string;
  content: string;
  date?: string;
}

export function addToHistory(
  history: MessageHistory[] = [],
  entry: HistoryEntryInput,
): MessageHistory[] {
  const timestamp = entry.date ?? new Date().toISOString();
  const next: MessageHistory = {
    author_id: entry.author_id,
    content: entry.content,
    date: timestamp,
  };
  return [next, ...(history ?? [])];
}

export interface BuildChatMessageOptions {
  sender_id: string;
  date: Date | string;
  prevHistory: MessageHistory[] | undefined;
  content: string;
  generating: boolean;
  schema_version?: number;
  acp_events?: any[];
  acp_log_store?: string | null;
  acp_log_key?: string | null;
  acp_log_subject?: string | null;
  acp_live_log_stream?: string | null;
  acp_live_preview_stream?: string | null;
  acp_thread_id?: string | null;
  acp_started_at_ms?: number;
  acp_working_directory?: string;
  acp_usage?: any;
  historyAuthorId?: string;
  historyEntryDate?: string;
  acp_account_id?: string;
  acp_runtime_kind?: "codex" | "acp";
  message_id?: string;
  thread_id?: string;
  parent_message_id?: string;
  inline_code_links?: InlineCodeLink[] | null;
}

export function buildChatMessage(
  options: BuildChatMessageOptions,
): ChatMessage {
  const history = addToHistory(options.prevHistory ?? [], {
    author_id: options.historyAuthorId ?? options.sender_id,
    content: options.content,
    date: options.historyEntryDate,
  });

  const messageDate =
    options.date instanceof Date ? options.date : new Date(options.date);

  return {
    event: "chat",
    sender_id: options.sender_id,
    date: messageDate.toISOString(),
    history,
    generating: options.generating,
    schema_version: options.schema_version,
    acp_events: options.acp_events,
    acp_log_store: options.acp_log_store,
    acp_log_key: options.acp_log_key,
    acp_log_subject: options.acp_log_subject,
    acp_live_log_stream: options.acp_live_log_stream,
    acp_live_preview_stream: options.acp_live_preview_stream,
    acp_thread_id: options.acp_thread_id,
    acp_started_at_ms: options.acp_started_at_ms,
    acp_working_directory: options.acp_working_directory,
    acp_usage: options.acp_usage,
    acp_account_id: options.acp_account_id,
    acp_runtime_kind: options.acp_runtime_kind,
    message_id: options.message_id,
    thread_id: options.thread_id,
    parent_message_id: options.parent_message_id,
    inline_code_links: options.inline_code_links,
  };
}

function toISOStringDate(value?: Date | string): string {
  if (value == null) {
    return new Date().toISOString();
  }
  if (typeof value === "string") {
    return value;
  }
  return value.toISOString();
}

function toOptionalISOStringDate(value?: Date | string): string | undefined {
  if (value == null) {
    return undefined;
  }
  if (typeof value === "string") {
    return value;
  }
  return value.toISOString();
}

export interface ChatThreadRecord {
  event: "chat-thread";
  sender_id: string;
  date: string;
  thread_id: string;
  root_message_id: string;
  created_at: string;
  created_by: string;
  schema_version: number;
}

export interface BuildThreadRecordOptions {
  thread_id: string;
  root_message_id: string;
  created_by: string;
  created_at?: Date | string;
  sender_id?: string;
  date?: Date | string;
  schema_version?: number;
}

export function buildThreadRecord(
  options: BuildThreadRecordOptions,
): ChatThreadRecord {
  const createdAt = toISOStringDate(options.created_at);
  const date = toOptionalISOStringDate(options.date) ?? createdAt;
  return {
    event: "chat-thread",
    sender_id: options.sender_id ?? "__thread__",
    date,
    thread_id: options.thread_id,
    root_message_id: options.root_message_id,
    created_by: options.created_by,
    created_at: createdAt,
    schema_version: options.schema_version ?? CHAT_SCHEMA_V2,
  };
}

// A thread can be anchored to a location in the document the side chat
// belongs to.  The anchor id is opaque to chat: for Jupyter it is the
// cell's UUID, for LaTeX it is the marker hash of a "% chat: <hash>"
// comment in the source.  `path` optionally names a sub-file for
// multi-file editors (e.g. LaTeX \input files).
export interface ChatThreadAnchor {
  id: string;
  path?: string;
}

// Set when an anchored thread has been resolved (collaborative-TODO
// flow).  The live anchor is cleared and preserved here so stale
// markers left in the source can still be recognized.
export interface ChatThreadResolvedMeta {
  account_id: string;
  at: string; // ISO timestamp
  anchorId: string;
  path?: string;
  label?: string;
}

export interface ChatThreadConfigRecord {
  agent_runtime?: AcpHarnessRuntime;
  // Empty string is an explicit reset, not permission to infer from old messages.
  agent_session_id?: string;
  // The context generation the saved session (agent_session_id, or
  // acp_config.sessionId) belongs to; see storedSessionInContext.
  agent_session_generation?: string;
  // The last assistant message of the latest completed turn of that session:
  // copying the agent while a turn runs copies it up to there.
  agent_session_fork_point?: { session_id: string; message_id: string };
  // The latest "Context cleared" line (id and date); see threadContext.
  context_generation?: string;
  context_cleared_at?: string;
  acp_goal?: CodexGoalSnapshot;
  acp_goal_request?: CodexGoalCommand;
  acp_goal_ack?: CodexGoalAck;
  event: "chat-thread-config";
  sender_id: string;
  date: string;
  thread_id: string;
  name?: string;
  anchor?: ChatThreadAnchor;
  resolved?: ChatThreadResolvedMeta;
  thread_color?: string;
  thread_accent_color?: string;
  thread_icon?: string;
  thread_image?: string;
  pin?: boolean;
  archived?: boolean;
  archived_chat_rows?: number;
  latest_chat_date_ms?: number;
  agent_kind?: "acp" | "llm" | "none";
  agent_model?: string;
  agent_mode?: "interactive" | "single_turn";
  acp_config?: CodexThreadConfig;
  codex_completion_notification?: CodexCompletionNotificationOverride;
  notification_followers?: string[];
  notification_muted?: string[];
  updated_at: string;
  updated_by: string;
  schema_version: number;
}

export interface BuildThreadConfigRecordOptions {
  agent_runtime?: AcpHarnessRuntime;
  agent_session_id?: string;
  acp_goal?: CodexGoalSnapshot;
  acp_goal_request?: CodexGoalCommand;
  acp_goal_ack?: CodexGoalAck;
  thread_id: string;
  updated_by: string;
  updated_at?: Date | string;
  sender_id?: string;
  date?: Date | string;
  name?: string;
  anchor?: ChatThreadAnchor;
  resolved?: ChatThreadResolvedMeta;
  thread_color?: string;
  thread_accent_color?: string;
  thread_icon?: string;
  thread_image?: string;
  pin?: boolean;
  archived?: boolean;
  archived_chat_rows?: number;
  latest_chat_date_ms?: number;
  agent_kind?: "acp" | "llm" | "none";
  agent_model?: string;
  agent_mode?: "interactive" | "single_turn";
  acp_config?: CodexThreadConfig;
  codex_completion_notification?: CodexCompletionNotificationOverride;
  notification_followers?: string[];
  notification_muted?: string[];
  schema_version?: number;
}

// Migrated chats can hold a legacy and a canonical config row for a thread.
// Prefer the canonical row, then the most recently updated.
export function threadConfigRowRank(
  row: Record<string, unknown>,
  threadId: string,
): number {
  const field = (key: string) =>
    typeof (row as any)?.get === "function"
      ? (row as any).get(key)
      : (row as any)?.[key];
  const canonical = threadConfigRecordKey(threadId);
  const isCanonical =
    field("sender_id") === canonical.sender_id &&
    field("date") === canonical.date;
  const updatedAt = Date.parse(`${field("updated_at") ?? ""}`);
  const rowDate = Date.parse(`${field("date") ?? ""}`);
  return (
    (isCanonical ? 1_000_000_000_000_000 : 0) +
    (Number.isFinite(updatedAt) ? updatedAt : 0) +
    (Number.isFinite(rowDate) ? rowDate : 0)
  );
}

export function preferredThreadConfigRecord<T extends Record<string, any>>(
  rows: readonly T[],
  threadId: string,
): T | undefined {
  let best: T | undefined;
  let bestRank = Number.NEGATIVE_INFINITY;
  for (const row of rows) {
    if (row?.event !== "chat-thread-config" || row.thread_id !== threadId)
      continue;
    const rank = threadConfigRowRank(row, threadId);
    if (best == null || rank > bestRank) {
      best = row;
      bestRank = rank;
    }
  }
  return best;
}

export function buildThreadConfigRecord(
  options: BuildThreadConfigRecordOptions,
): ChatThreadConfigRecord {
  const updatedAt = toISOStringDate(options.updated_at);
  const key = threadConfigRecordKey(options.thread_id);
  const date = toOptionalISOStringDate(options.date) ?? key.date;
  return {
    event: key.event,
    sender_id: options.sender_id ?? key.sender_id,
    date,
    thread_id: key.thread_id,
    name: options.name,
    anchor: options.anchor,
    resolved: options.resolved,
    thread_color: options.thread_color,
    thread_accent_color: options.thread_accent_color,
    thread_icon: options.thread_icon,
    thread_image: options.thread_image,
    pin: options.pin,
    archived: options.archived,
    archived_chat_rows: options.archived_chat_rows,
    latest_chat_date_ms: options.latest_chat_date_ms,
    agent_kind: options.agent_kind,
    agent_model: options.agent_model,
    agent_mode: options.agent_mode,
    agent_runtime: options.agent_runtime,
    agent_session_id: options.agent_session_id,
    acp_config: options.acp_config,
    acp_goal: options.acp_goal,
    acp_goal_request: options.acp_goal_request,
    acp_goal_ack: options.acp_goal_ack,
    codex_completion_notification: options.codex_completion_notification,
    notification_followers: options.notification_followers,
    notification_muted: options.notification_muted,
    updated_at: updatedAt,
    updated_by: options.updated_by,
    schema_version: options.schema_version ?? CHAT_SCHEMA_V2,
  };
}

export interface ChatMessageRecordV2 extends ChatMessage {
  event: "chat";
  message_id: string;
  thread_id: string;
  schema_version: number;
}

export interface BuildChatMessageRecordV2Options extends Omit<
  BuildChatMessageOptions,
  "schema_version"
> {
  message_id: string;
  thread_id: string;
  schema_version?: number;
}

export function buildChatMessageRecordV2(
  options: BuildChatMessageRecordV2Options,
): ChatMessageRecordV2 {
  return buildChatMessage({
    ...options,
    schema_version: options.schema_version ?? CHAT_SCHEMA_V2,
  }) as ChatMessageRecordV2;
}

export type ChatThreadRuntimeState =
  | "idle"
  | "queued"
  | "running"
  | "interrupted"
  | "error"
  | "complete";

export interface ChatThreadStateRecord {
  event: "chat-thread-state";
  sender_id: string;
  date: string;
  thread_id: string;
  state: ChatThreadRuntimeState;
  active_message_id?: string;
  // Set by hubs that fence turns by context generation, so a context can be
  // cleared while a turn runs; see CONTEXT_FENCE_VERSION.
  context_fence?: number;
  updated_at: string;
  schema_version: number;
}

// Hubs at or above this version keep a turn that started before a "Context
// cleared" line from saving its session back or taking new guidance.
export const CONTEXT_FENCE_VERSION = 1;

export interface BuildThreadStateRecordOptions {
  thread_id: string;
  state: ChatThreadRuntimeState;
  active_message_id?: string;
  updated_at?: Date | string;
  sender_id?: string;
  date?: Date | string;
  schema_version?: number;
}

export function buildThreadStateRecord(
  options: BuildThreadStateRecordOptions,
): ChatThreadStateRecord {
  const updatedAt = toISOStringDate(options.updated_at);
  const key = threadStateRecordKey(options.thread_id);
  const date = toOptionalISOStringDate(options.date) ?? key.date;
  return {
    event: key.event,
    sender_id: options.sender_id ?? key.sender_id,
    date,
    thread_id: key.thread_id,
    state: options.state,
    active_message_id: options.active_message_id,
    context_fence: CONTEXT_FENCE_VERSION,
    updated_at: updatedAt,
    schema_version: options.schema_version ?? CHAT_SCHEMA_V2,
  };
}

export * from "./acp";
export * from "./acp-log";
export * from "./markdown-blocks";
export * from "./integrity";
