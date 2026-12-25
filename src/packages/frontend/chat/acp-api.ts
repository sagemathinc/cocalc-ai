import { webapp_client } from "@cocalc/frontend/webapp-client";
import { browserAgentUserLocale } from "./agent-user-locale";
import {
  hostCompatibleHarnessRuntime,
  parseAcpHarnessRuntime,
} from "@cocalc/util/ai/runtime";
import type { AcpHarnessRuntime } from "@cocalc/util/ai/runtime";
import {
  DEFAULT_CODEX_MODEL_NAME,
  normalizeCodexSessionId,
  type CodexPaymentSourcePreference,
} from "@cocalc/util/ai/codex";
import { uuid } from "@cocalc/util/misc";
import type { ChatMessage } from "./types";
import {
  buildAcpChatContext,
  buildCodexAcpConfig,
  normalizeCodexMention,
  CONTEXT_NOT_SYNCED_ERROR,
  contextStamp,
  messagesSinceContextCleared,
  storedSessionInContext,
  threadContext,
  resolveHarnessSessionId,
  type CodexThreadConfig,
} from "@cocalc/chat";
import {
  dateValue,
  field,
  historyArray,
  isAcpAutomationMessage,
  parentMessageId,
} from "./access";
import { type ChatActions } from "./actions";
import { hasAcpGuidanceReceipt } from "./message-state";
import {
  markCodexResponseTrace,
  recordCodexBackendAcknowledged,
  recordCodexResponseFailed,
  resetCodexUxLatencyForTests,
  startCodexResponseTrace,
} from "./codex-ux-latency";
import { recordProductActivity } from "@cocalc/frontend/monitoring/product-activity";
import {
  OTHER_SETTINGS_CODEX_MAX_CONCURRENT_SUBAGENTS,
  normalizeCodexMaxConcurrentSubagents,
} from "@cocalc/frontend/account/codex-subagent-concurrency";
import { redux } from "@cocalc/frontend/app-framework";
import {
  OTHER_SETTINGS_NOTIFICATION_PREFERENCES_KEY,
  OTHER_SETTINGS_NOTIFICATION_PREFERENCES_V2_KEY,
  normalizeNotificationPreferencesV2,
  resolveCodexCompletionNotificationEnabled,
} from "@cocalc/util/notification-preferences";
import { readCodexSubscriptionSelection } from "./codex-subscription-selection";
import { healedCodexSubscription } from "./codex-subscription-heal";
import { fetchPaymentSelectionForSend } from "./payment-selection-store";
import { healedHarnessCredential } from "./harness-credential-heal";
import { lite } from "@cocalc/frontend/lite";
import type { AcpHarnessCredential } from "@cocalc/util/ai/runtime";
import {
  confirmClaudeSubscriptionSharing,
  needsClaudeSubscriptionSharingConfirm,
} from "./claude-subscription-sharing";
import { readClaudePoolSelection } from "./harness-credential-selection";
import { rememberClaudeTurnCredential } from "./claude-turn-credential";

let lastGeneratedAcpMessageMs = 0;
const ACP_ACK_TIMEOUT_MS = 2 * 60 * 1000;
const ACP_ACK_MAX_ATTEMPTS = 5;
const ACP_ACK_BACKOFF_MS = 2000;

// This browser's view of a thread's context, for controls that replay a
// stored request: the hub waits for that clear before acting on it. Nothing
// to wait for in a thread that was never cleared.
function callerContextStamp(actions: ChatActions, threadId: string) {
  const context = threadContext(
    actions.getThreadMetadata?.(threadId, { threadId }),
    actions.getMessagesInThread?.(threadId) ?? [],
  );
  return context.generation ? contextStamp(context) : {};
}

// The hub saves the guidance receipt before a steer RPC returns, so by then
// the row may already be final; setting "sent" again would leave it stuck.
function guidanceAlreadyDelivered(syncdb: any, messageId: string): boolean {
  try {
    let row = syncdb?.get_one?.({ event: "chat", message_id: messageId });
    if (typeof row?.toJS === "function") row = row.toJS();
    return hasAcpGuidanceReceipt(row?.acp_guidance_delivered_at_ms);
  } catch {
    // A closed SyncDB throws; the state writes below already tolerate that.
    return false;
  }
}

export function sanitizeSharedCodexConfig(
  config: Partial<CodexThreadConfig> & { credentialId?: string },
): Partial<CodexThreadConfig> & { credentialId?: string } {
  const sanitized = { ...config };
  // Chat metadata is shared with project collaborators. Credential selection
  // is account-local state and must never be accepted from persisted config.
  delete sanitized.credentialId;
  return sanitized;
}

function chatMetadataCompletionNotificationEnabled(
  actions: ChatActions,
  threadId: string,
): boolean {
  const metadata = actions.getThreadMetadata?.(threadId, { threadId });
  const otherSettings = redux.getStore("account")?.get("other_settings");
  const rawV1 = otherSettings?.get?.(
    OTHER_SETTINGS_NOTIFICATION_PREFERENCES_KEY,
  );
  const rawV2 = otherSettings?.get?.(
    OTHER_SETTINGS_NOTIFICATION_PREFERENCES_V2_KEY,
  );
  const accountDefault = normalizeNotificationPreferencesV2(
    rawV2?.toJS?.() ?? rawV2,
    rawV1?.toJS?.() ?? rawV1,
  ).ai.completion_default;
  return resolveCodexCompletionNotificationEnabled({
    override: metadata?.codex_completion_notification,
    legacy: metadata?.acp_config,
    accountDefault,
  });
}

export function resetAcpApiStateForTests(): void {
  lastGeneratedAcpMessageMs = 0;
  resetCodexUxLatencyForTests();
}

function isRetryableAcpAckError(err: unknown): boolean {
  const message = `${err ?? ""}`.toLowerCase();
  return (
    message.includes("without acknowledgement") ||
    message.includes("timed out") ||
    message.includes("timeout")
  );
}

function getAcpFailureReply(err: unknown): string {
  const raw = `${err}`;
  const cleaned = raw.startsWith("Error: Error:")
    ? raw.slice("Error: ".length)
    : raw;
  const normalized = cleaned.toLowerCase();
  if (
    normalized.includes("token_expired") ||
    normalized.includes("provided authentication token is expired") ||
    normalized.includes("please try signing in again") ||
    normalized.includes("invalidated oauth token") ||
    normalized.includes("identity_edge_internal_error")
  ) {
    return "Codex authentication expired.";
  }
  if (
    normalized.includes("missing bearer or basic authentication") ||
    normalized.includes("missing authentication in header")
  ) {
    return "Codex is not configured.";
  }
  return cleaned;
}

const GENERATED_ACP_FAILURE_REPLIES = new Set([
  "Codex authentication expired.",
  "Codex is not configured.",
]);

function latestMessageContent(message: ChatMessage | undefined): string {
  return `${historyArray(message)[0]?.content ?? ""}`;
}

function stripCodexMentions(value: string): string {
  let stripped = value;
  for (const name of ["@codex"]) {
    while (true) {
      const index = stripped.toLowerCase().indexOf(name);
      if (index === -1) break;
      stripped = stripped.slice(0, index) + stripped.slice(index + name.length);
    }
  }
  while (true) {
    const index = stripped.indexOf('<span class="user-mention"');
    if (index === -1) break;
    const end = stripped.indexOf("</span>", index);
    if (end === -1) break;
    stripped =
      stripped.slice(0, index) + stripped.slice(end + "</span>".length);
  }
  return stripped.trim();
}

function getRetryInput(message: ChatMessage): string {
  const prompt =
    `${field<string>(message, "acp_prompt") ?? ""}`.trim() ||
    stripCodexMentions(latestMessageContent(message));
  // The interface's context, as the first attempt had it (see actions/ai).
  const context = `${field<string>(message, "acp_context") ?? ""}`.trim();
  return context && prompt ? `${prompt}\n\n${context}` : prompt;
}

function setAcpMessageState({
  actions,
  message,
  messageId,
  state,
  sendMode,
}: {
  actions: ChatActions;
  message: ChatMessage;
  messageId: string;
  state?: "not-sent" | "queue" | "sending" | "sent" | "running";
  sendMode?: "immediate";
}): void {
  const { store } = actions;
  if (!store) return;
  let next = store.get("acpState") ?? new Map();
  if (state) {
    next = next.set(`message:${messageId}`, state);
  } else {
    next = next.delete(`message:${messageId}`);
  }
  store.setState({ acpState: next });

  try {
    const nextMessage = { ...(message as any) };
    if (state) {
      nextMessage.acp_state = state;
    } else {
      delete nextMessage.acp_state;
    }
    if (sendMode) {
      nextMessage.acp_send_mode = sendMode;
    } else if (!state || state === "not-sent") {
      delete nextMessage.acp_send_mode;
    }
    actions.syncdb?.set?.(nextMessage);
    actions.syncdb?.commit?.();
  } catch {}
}

function cleanupGeneratedAcpFailureReplies({
  actions,
  messageId,
  threadId,
}: {
  actions: ChatActions;
  messageId: string;
  threadId: string;
}): void {
  const deleteMessage = actions.deleteMessage?.bind(actions);
  if (!deleteMessage) return;
  const threadMessages = actions.getMessagesInThread?.(threadId) ?? [];
  for (const candidate of threadMessages) {
    if (parentMessageId(candidate) !== messageId) continue;
    if (!GENERATED_ACP_FAILURE_REPLIES.has(latestMessageContent(candidate))) {
      continue;
    }
    try {
      deleteMessage(candidate as any);
    } catch {}
  }
}

async function waitForAcpRetryDelay(attempt: number): Promise<void> {
  const delayMs = Math.min(
    30_000,
    ACP_ACK_BACKOFF_MS * Math.max(1, 2 ** Math.max(0, attempt - 1)),
  );
  await new Promise<void>((resolve) => {
    setTimeout(resolve, delayMs);
  });
}

function nextAcpMessageDate({
  actions,
  minMs,
}: {
  actions: ChatActions;
  minMs: number;
}): Date {
  let candidate = Math.max(Date.now(), minMs, lastGeneratedAcpMessageMs + 1);
  let collisions = 0;
  while (
    actions.getMessageByDate?.(candidate) ??
    actions.getAllMessages?.().has(`${candidate}`)
  ) {
    collisions += 1;
    candidate += 1;
  }
  if (collisions > 0) {
    console.warn("ACP message_date collision avoided", {
      minMs,
      collisions,
      candidate,
    });
  }
  lastGeneratedAcpMessageMs = candidate;
  return new Date(candidate);
}

// Clear transient frontend-rendered ACP state for a thread. Persisted queue and
// running state is rehydrated from SyncDB, so there is no browser-owned queue
// to reset anymore.
export function resetAcpThreadState({
  actions,
  threadId,
}: {
  actions: ChatActions;
  threadId?: string;
}): void {
  const store = actions.store;
  if (!store) return;

  const normalizedThreadId = `${threadId ?? ""}`.trim();
  const threadMessages = normalizedThreadId
    ? (actions.getMessagesInThread(normalizedThreadId) ?? [])
    : [];
  let nextState = store.get("acpState");
  for (const msg of threadMessages) {
    const messageId = field<string>(msg, "message_id");
    if (messageId) {
      nextState = nextState.delete(`message:${messageId}`);
    }
    const threadId = field<string>(msg, "thread_id");
    if (threadId) {
      nextState = nextState.delete(`thread:${threadId}`);
    }
  }
  store.setState({ acpState: nextState });
}

type ProcessAcpRequest = {
  message: ChatMessage;
  model: string;
  input: string;
  actions: ChatActions;
  sendMode?: "immediate";
  acpConfigOverride?: Partial<CodexThreadConfig>;
};

export async function processAcpLLM({
  message,
  model,
  input,
  actions,
  sendMode,
  acpConfigOverride,
}: ProcessAcpRequest): Promise<void> {
  if (field<boolean>(message, "post_only")) return;
  const { syncdb, store, chatStreams } = actions;
  if (syncdb == null || store == null) return;

  let workingInput = input?.trim();
  if (!workingInput) {
    return;
  }

  const messageDate = dateValue(message);
  if (!messageDate) {
    throw Error("invalid message");
  }
  const project_id = store.get("project_id");
  const path = store.get("path");
  const thread_id = `${(message as any)?.thread_id ?? ""}`.trim();
  const user_message_id = (message as any)?.message_id;
  if (!user_message_id) {
    console.warn("ACP turn missing user message_id; skipping", {
      project_id,
      path,
      message_date: messageDate.toISOString(),
    });
    return;
  }
  if (!thread_id) {
    console.warn("ACP turn missing thread_id; skipping", {
      project_id,
      path,
      message_id: user_message_id,
    });
    return;
  }
  recordProductActivity({
    event_name: "ai_prompt_submitted",
    project_id,
    properties: { action_category: "ai_prompt" },
  });
  startCodexResponseTrace({
    message_id: user_message_id,
    project_id,
    send_mode: sendMode,
  });
  const threadMetadata = actions.getThreadMetadata?.(thread_id, {
    threadId: thread_id,
  });
  const isHarnessThread = threadMetadata?.agent_runtime != null;
  let runtime: AcpHarnessRuntime | undefined;
  let runtimeError: unknown;
  try {
    if (isHarnessThread)
      // Sent to a host that may run an older release (see the helper).
      runtime = hostCompatibleHarnessRuntime(
        parseAcpHarnessRuntime(threadMetadata!.agent_runtime),
      );
  } catch (error) {
    runtimeError = error;
  }
  const sender_id = isHarnessThread
    ? "acp-harness"
    : model || "openai-codex-agent";
  const config: Partial<CodexThreadConfig> & { credentialId?: string } =
    isHarnessThread
      ? {}
      : sanitizeSharedCodexConfig({
          ...(actions.getCodexConfig?.(thread_id) ?? {}),
          ...(acpConfigOverride ?? {}),
        });
  // Shown like any other failure to start: the message stays, marked not sent.
  let paymentError: unknown;
  // Use the latest choice, which may have been made on another device.
  if (!isHarnessThread) {
    const target = {
      accountId: redux.getStore("account")?.get("account_id"),
      projectId: project_id,
      threadKey: thread_id,
    };
    try {
      // Guidance for a running turn is not paid for on its own: no waiting.
      if (config.paymentSource === "subscription" && sendMode !== "immediate")
        await healedCodexSubscription(target);
      else await fetchPaymentSelectionForSend(target);
    } catch (error) {
      paymentError = error;
    }
  }
  const selectedCredentialId = paymentError
    ? undefined
    : readCodexSubscriptionSelection({
        accountId: redux.getStore("account")?.get("account_id"),
        projectId: project_id,
        threadKey: thread_id,
      });
  const claudeRuntime =
    runtime?.profile.version === 2 && runtime.profile.id === "claude-code";
  const harnessCredential: AcpHarnessCredential | undefined = !claudeRuntime
    ? undefined
    : lite
      ? // CoCalc Plus has one: this computer's own Claude Code sign-in.
        { version: 1, provider: "anthropic", mode: "project-secret" }
      : await healedHarnessCredential({
          accountId: redux.getStore("account")?.get("account_id"),
          projectId: project_id,
          threadKey: thread_id,
        }).catch((error) => {
          paymentError = error;
          return undefined;
        });
  // Before every turn: with other collaborators here, a session paid by the
  // user's own subscription is usable by them; the user is told first.
  const sharingCheck = {
    accountId: redux.getStore("account")?.get("account_id"),
    projectId: project_id,
    credential: harnessCredential,
    pool:
      runtime?.profile.id === "claude-code" &&
      !!readClaudePoolSelection({
        accountId: redux.getStore("account")?.get("account_id"),
        projectId: project_id,
        threadKey: thread_id,
      }),
  };
  if (
    !lite &&
    needsClaudeSubscriptionSharingConfirm(sharingCheck) &&
    !(await confirmClaudeSubscriptionSharing(sharingCheck))
  ) {
    throw new Error(
      "Not sent: the warning about collaborators using your Claude subscription was not accepted.",
    );
  }
  if (
    !isHarnessThread &&
    selectedCredentialId &&
    config.paymentSource === "subscription"
  ) {
    let capability: { version?: number } | undefined;
    try {
      capability =
        await webapp_client.conat_client.hub.projects.getCodexCredentialSelectionCapability(
          { project_id: project_id! },
        );
    } catch {
      throw new Error(
        "This project host must be updated before a specific ChatGPT subscription can be selected.",
      );
    }
    if ((capability?.version ?? 0) < 1) {
      throw new Error(
        "This project host does not support selecting a specific ChatGPT subscription.",
      );
    }
    config.credentialId = selectedCredentialId;
  }
  const maxConcurrentSubagents = normalizeCodexMaxConcurrentSubagents(
    redux
      .getStore("account")
      ?.getIn?.([
        "other_settings",
        OTHER_SETTINGS_CODEX_MAX_CONCURRENT_SUBAGENTS,
      ]),
  );
  const normalizedModel =
    typeof model === "string" ? normalizeCodexMention(model) : undefined;
  // If thread_config.sessionId has not been persisted yet, recover it from the
  // most recent ACP assistant message in this thread so follow-up turns still
  // resume the same Codex session.
  // Nothing before a "Context cleared" line counts.
  const threadMessages = actions.getMessagesInThread?.(thread_id) ?? [];
  const context = threadContext(threadMetadata, threadMessages);
  const sinceCleared = messagesSinceContextCleared(
    threadMessages,
    context.clearedAtMs,
  );
  // A session saved by a turn from before the latest clear does not count.
  const stored = storedSessionInContext(threadMetadata, context);
  const inferredSessionId = (() => {
    const threadMessages = sinceCleared.messages;
    for (let i = threadMessages.length - 1; i >= 0; i--) {
      if (isAcpAutomationMessage(threadMessages[i])) continue;
      const sessionId = field<string>(threadMessages[i], "acp_thread_id");
      if (typeof sessionId === "string" && sessionId.trim().length > 0) {
        return sessionId.trim();
      }
    }
    return undefined;
  })();
  const effectiveSessionId = runtime
    ? resolveHarnessSessionId(
        stored ? threadMetadata?.agent_session_id : undefined,
        inferredSessionId,
      )
    : ((stored ? normalizeCodexSessionId(config.sessionId) : undefined) ??
      inferredSessionId);
  // Backend chat writer must own a distinct assistant row for this turn.
  // Reusing the user's message_id can cause backend updates to overwrite the
  // input message history instead of writing assistant output.
  const message_id = uuid();

  const id = uuid();
  chatStreams.add(id);
  // NOTE: the stream is ONLY used to submit the message for acp;
  // the actual resonse is via a pub/sub channel.  Thus this 3 minutes
  // is fine, even if the response is very long.
  setTimeout(() => chatStreams.delete(id), 3 * 60 * 1000);

  const setState = (
    state: string,
    { persist = true }: { persist?: boolean } = {},
  ) => {
    const messageIdKey = `message:${user_message_id}`;
    let next = store.get("acpState");
    if (state === "sent" && guidanceAlreadyDelivered(syncdb, user_message_id)) {
      store.setState({ acpState: next.delete(messageIdKey) });
      return;
    }
    if (state) {
      next = next.set(messageIdKey, state);
    } else {
      next = next.delete(messageIdKey);
    }
    store.setState({
      acpState: next,
    });
    if (
      (sendMode === "immediate" || persist) &&
      typeof syncdb?.set === "function"
    ) {
      try {
        const nextMessage = { ...(message as any) };
        if (state) {
          nextMessage.acp_state = state;
        } else {
          delete nextMessage.acp_state;
        }
        syncdb.set(nextMessage);
        syncdb.commit?.();
      } catch {}
    }
  };

  const sessionKey = runtime
    ? effectiveSessionId
    : (effectiveSessionId ?? (context.generation || thread_id));
  const ensureChatStatePersisted = async (): Promise<void> => {
    if (typeof syncdb?.save !== "function") return;
    await syncdb.save();
  };
  // Generate a stable assistant-reply key for this turn, but do NOT write any
  // corresponding chat row here. The backend is the sole writer of the assistant
  // reply row (avoids frontend/backend sync races on the same row).
  const newMessageDate = nextAcpMessageDate({
    actions,
    minMs: messageDate.valueOf() + 1,
  });
  const chatMetadata = buildAcpChatContext({
    project_id,
    path,
    sender_id,
    user_message_date: messageDate.toISOString(),
    user_message_content: message.history?.[0]?.content,
    user_parent_message_id: (message as any)?.parent_message_id,
    api_url:
      typeof window !== "undefined"
        ? `${window.location.protocol}//${window.location.host}`
        : undefined,
    browser_id: webapp_client.browser_id,
    messageDate: newMessageDate,
    thread_id,
    message_id,
    parent_message_id: user_message_id,
    sendMode: sendMode,
    completionNotificationEnabled: chatMetadataCompletionNotificationEnabled(
      actions,
      thread_id,
    ),
    userLocale: browserAgentUserLocale(),
  });
  chatMetadata.thread_title = actions.getThreadMetadata?.(thread_id, {
    threadId: thread_id,
  })?.name;
  chatMetadata.workbench = actions.workbenchEnabled !== false;
  Object.assign(chatMetadata, contextStamp(context));
  let acknowledged = false;
  // Persist the pre-acknowledgement state before waiting for the chat file or
  // backend. This keeps the truthful "submitting" status visible when a newly
  // created Agent switches from its bootstrap actions to the mounted editor.
  setState("sending");
  try {
    if (runtimeError) throw runtimeError;
    if (paymentError) throw paymentError;
    await ensureChatStatePersisted();
    markCodexResponseTrace(user_message_id, "chat_state_persisted");
    // Guidance joins a running turn, which may be paid by another choice.
    if (claudeRuntime)
      rememberClaudeTurnCredential({
        accountId: redux.getStore("account")?.get("account_id"),
        projectId: project_id,
        messageId: user_message_id,
        credentialId:
          sendMode !== "immediate" &&
          harnessCredential?.mode === "account-subscription"
            ? harnessCredential.credentialId
            : undefined,
      });
    const acpRequest = {
      project_id,
      prompt: workingInput,
      session_id: sessionKey,
      runtime,
      harness_credential: harnessCredential,
      config: runtime
        ? undefined
        : buildCodexAcpConfig({
            path,
            config: { ...config, sessionId: effectiveSessionId },
            model: normalizedModel,
            maxConcurrentSubagents,
          }),
      chat: chatMetadata,
    };
    if (sendMode === "immediate") {
      setState("sending");
      const response = await webapp_client.conat_client.steerAcp(acpRequest);
      acknowledged = !!response?.ok;
      if (!acknowledged) {
        throw Error("ACP steer submission failed");
      }
      if (response.state === "queued") {
        setState("queue");
      } else if (response.state === "running" || response.state === "steered") {
        setState("sent");
      } else {
        setState("");
      }
      recordCodexBackendAcknowledged({
        message_id: user_message_id,
        state: response.state ?? "unknown",
      });
    } else {
      let lastError: unknown;
      for (let attempt = 1; attempt <= ACP_ACK_MAX_ATTEMPTS; attempt += 1) {
        acknowledged = false;
        try {
          setState("sending");
          const stream = await webapp_client.conat_client.streamAcp(
            acpRequest,
            { timeout: ACP_ACK_TIMEOUT_MS },
          );
          for await (const response of stream) {
            if (response?.type === "error") {
              throw Error(response.error);
            }
            if (response?.type !== "status") {
              continue;
            }
            acknowledged = true;
            recordCodexBackendAcknowledged({
              message_id: user_message_id,
              state: response.state ?? "unknown",
            });
            if (response.state === "queued") {
              setState("queue");
            } else if (response.state === "running") {
              setState("running");
            } else {
              setState("sent");
            }
          }
          if (!acknowledged) {
            throw Error("ACP queue submission ended without acknowledgement");
          }
          lastError = undefined;
          break;
        } catch (err) {
          lastError = err;
          if (
            runtime ||
            attempt >= ACP_ACK_MAX_ATTEMPTS ||
            !isRetryableAcpAckError(err)
          ) {
            throw err;
          }
          try {
            await webapp_client.conat_client.interruptAcp({
              project_id,
              threadId: sessionKey,
              chat: chatMetadata,
              note: `frontend retry after no ACP acknowledgement (attempt ${attempt})`,
            });
          } catch {}
          setState("sending");
          await waitForAcpRetryDelay(attempt);
        }
      }
      if (lastError != null) {
        throw lastError;
      }
    }
  } catch (err) {
    recordCodexResponseFailed({
      message_id: user_message_id,
      error_name: err instanceof Error ? err.name : "unknown",
      acknowledged,
    });
    console.error("ACP turn failed", err);
    // Backend owns the assistant reply row, but if we fail before the backend
    // can even enqueue the turn, we still want the user to see *something*.
    try {
      actions.sendReply({
        message,
        reply: getAcpFailureReply(err),
        from: sender_id,
        noNotification: true,
      });
      syncdb.commit();
    } catch (writeErr) {
      console.error("Failed to write ACP error reply", writeErr);
    }
    setState(acknowledged ? "" : "not-sent", { persist: !acknowledged });
  } finally {
    chatStreams.delete(id);
  }
}

export async function cancelQueuedAcpTurn({
  actions,
  message,
}: {
  actions: ChatActions;
  message: ChatMessage;
}): Promise<boolean> {
  const { store } = actions;
  if (!store) return false;
  const messageId = field<string>(message, "message_id");
  if (!messageId) return false;
  const threadId = field<string>(message, "thread_id");
  if (!threadId) return false;
  const project_id = store.get("project_id");
  const path = store.get("path");
  if (!project_id || !path) return false;
  const result = await webapp_client.conat_client.controlAcp({
    project_id,
    path,
    thread_id: threadId,
    user_message_id: messageId,
    action: "cancel",
  });
  if (!result?.ok) {
    return false;
  }
  store.setState({
    acpState: (store.get("acpState") ?? new Map()).set(
      `message:${messageId}`,
      "not-sent",
    ),
  });
  return true;
}

export async function sendQueuedAcpTurnImmediately({
  actions,
  message,
}: {
  actions: ChatActions;
  message: ChatMessage;
}): Promise<boolean> {
  const { store } = actions;
  if (!store) return false;
  const messageId = field<string>(message, "message_id");
  if (!messageId) return false;
  const threadId = field<string>(message, "thread_id");
  if (!threadId) return false;
  const project_id = store.get("project_id");
  const path = store.get("path");
  if (!project_id || !path) return false;
  const setLocalState = ({
    state,
    sendMode,
  }: {
    state?: "queue" | "sending" | "sent" | "not-sent";
    sendMode?: "immediate";
  }): void => {
    let next = store.get("acpState") ?? new Map();
    if (
      state === "sent" &&
      guidanceAlreadyDelivered(actions.syncdb, messageId)
    ) {
      store.setState({ acpState: next.delete(`message:${messageId}`) });
      return;
    }
    if (state) {
      next = next.set(`message:${messageId}`, state);
    } else {
      next = next.delete(`message:${messageId}`);
    }
    store.setState({ acpState: next });

    try {
      const nextMessage = { ...(message as any) };
      if (state) {
        nextMessage.acp_state = state;
      } else {
        delete nextMessage.acp_state;
      }
      if (sendMode) {
        nextMessage.acp_send_mode = sendMode;
      } else {
        delete nextMessage.acp_send_mode;
      }
      actions.syncdb?.set?.(nextMessage);
      actions.syncdb?.commit?.();
    } catch {}
  };

  setLocalState({
    state: "sending",
    sendMode: "immediate",
  });
  try {
    const result = await webapp_client.conat_client.controlAcp({
      project_id,
      path,
      thread_id: threadId,
      user_message_id: messageId,
      action: "send_immediately",
      ...callerContextStamp(actions, threadId),
    });
    if (!result?.ok) {
      // A turn that recovery ended at its requeue cap is not in the queue:
      // keep it shown as not sent, so that it can be resent.
      setLocalState({
        state: result?.reason === "requeue_cap" ? "not-sent" : "queue",
      });
      return false;
    }
    setLocalState({
      state: result.state === "queued" ? "queue" : "sent",
      sendMode: "immediate",
    });
    return true;
  } catch (err) {
    setLocalState({
      state: "queue",
    });
    throw err;
  }
}

// "Resubmit to Agent": send the request again as a new turn, exactly as if the
// user had typed it now, so it uses the conversation's current agent, model and
// payment setup. Replaying the stored request would reuse the original turn's
// funding, and is not possible after a turn's outcome became unknown.
export function resubmitAcpTurnAsNew({
  actions,
  message,
}: {
  actions: ChatActions;
  message: ChatMessage;
}): boolean {
  const threadId = field<string>(message, "thread_id");
  const input = latestMessageContent(message).trim();
  if (!threadId || !input) return false;
  const sent = actions.sendChat({
    input,
    acp_prompt:
      `${field<string>(message, "acp_prompt") ?? ""}`.trim() || undefined,
    acp_context:
      `${field<string>(message, "acp_context") ?? ""}`.trim() || undefined,
    reply_thread_id: threadId,
    preserveSelectedThread: true,
    skipDraftDelete: true,
  });
  return !!sent;
}

export async function resendCanceledAcpTurn({
  actions,
  message,
  modelRecovery,
  useCurrentPayment = false,
}: {
  actions: ChatActions;
  message: ChatMessage;
  modelRecovery?: { model: string; expected_model: string };
  useCurrentPayment?: boolean;
}): Promise<boolean> {
  const { store } = actions;
  if (!store) return false;
  const messageId = field<string>(message, "message_id");
  if (!messageId) return false;
  const threadId = field<string>(message, "thread_id");
  if (!threadId) return false;
  const project_id = store.get("project_id");
  const path = store.get("path");
  if (!project_id || !path) return false;
  const config =
    useCurrentPayment && !modelRecovery
      ? actions.getCodexConfig?.(threadId)
      : null;
  const paymentSource = config?.paymentSource;
  const paymentRecovery =
    useCurrentPayment && !modelRecovery && paymentSource
      ? {
          payment_source: paymentSource as CodexPaymentSourcePreference,
          credential_id:
            paymentSource === "subscription"
              ? await healedCodexSubscription({
                  accountId: redux.getStore("account")?.get("account_id"),
                  projectId: project_id,
                  threadKey: threadId,
                })
              : undefined,
        }
      : undefined;
  setAcpMessageState({
    actions,
    message,
    messageId,
    state: "sending",
  });
  try {
    const result = await webapp_client.conat_client.controlAcp({
      project_id,
      path,
      thread_id: threadId,
      user_message_id: messageId,
      action: modelRecovery
        ? "resend_with_model"
        : paymentRecovery
          ? "resend_with_payment"
          : "resend",
      ...(modelRecovery ? { model_recovery: modelRecovery } : {}),
      ...(paymentRecovery ? { payment_recovery: paymentRecovery } : {}),
      ...callerContextStamp(actions, threadId),
    });
    if (result?.ok) {
      cleanupGeneratedAcpFailureReplies({ actions, messageId, threadId });
      setAcpMessageState({
        actions,
        message,
        messageId,
        state: result.state === "running" ? "running" : "queue",
      });
      return true;
    }
    if (modelRecovery || result?.state !== "missing") {
      setAcpMessageState({
        actions,
        message,
        messageId,
        state: "not-sent",
      });
      return false;
    }
  } catch (err) {
    setAcpMessageState({
      actions,
      message,
      messageId,
      state: "not-sent",
    });
    // Retryable in a moment: tell the user rather than fail silently.
    if (`${(err as Error)?.message ?? err}`.includes(CONTEXT_NOT_SYNCED_ERROR))
      throw err;
    console.error("ACP resend failed", err);
    return false;
  }

  const input = getRetryInput(message);
  if (!input) {
    setAcpMessageState({
      actions,
      message,
      messageId,
      state: "not-sent",
    });
    return false;
  }
  cleanupGeneratedAcpFailureReplies({ actions, messageId, threadId });
  await processAcpLLM({
    actions,
    message,
    model:
      actions.getCodexConfig?.(threadId)?.model ?? DEFAULT_CODEX_MODEL_NAME,
    input,
  });
  return store.get("acpState")?.get?.(`message:${messageId}`) !== "not-sent";
}
