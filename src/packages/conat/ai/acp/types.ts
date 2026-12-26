import type {
  CodexPaymentSourcePreference,
  CodexSessionConfig,
} from "@cocalc/util/ai/codex";
import type {
  AcpHarnessCredential,
  AcpHarnessRuntime,
} from "@cocalc/util/ai/runtime";
import type { HarnessSessionControls } from "@cocalc/util/ai/harness-controls";
import type { LineDiffResult } from "@cocalc/util/line-diff";
import type { CodexGoalEvent } from "@cocalc/util/ai/codex-goal";
import type { AgentUserLocale } from "@cocalc/util/ai/agent-user-locale";
import type { AgentEndpoint, AgentRpcSource } from "@cocalc/conat/agents/rpc";
import type { AgentMessageRuntimeEvent } from "@cocalc/conat/agents/runtime-events";

export interface AcpChatContext {
  // Trusted receiving service marks model-authored messages; never bind their refs.
  agent_message?: boolean;
  // Revalidate legacy delivery rows before execution; new work never sets these.
  agent_delivery_id?: string;
  agent_delivery_generation?: string;
  // Immutable provenance for reauthorizing an RPC message at queue execution.
  // A turn an approved sensor started; the hub rechecks the approval at
  // execution. Like agent_rpc_execution, the turn is agent-authored.
  sensor_wake?: import("@cocalc/conat/agents/sensors").SensorExecutionAuthorization;
  agent_rpc_execution?: {
    version: 3;
    source: AgentRpcSource;
    source_run_id?: string;
    target: AgentEndpoint;
    target_path: string;
    target_thread_id: string;
    agent_network_id: string;
    network_generation: string;
    account_generation: number;
    configured_delivery: "queued" | "live";
    principal_account_id: string;
    guidance: boolean;
    /** The sender's attempt, so a failed turn can be reported to it. */
    attempt_id?: string;
    /**
     * The hub's signature over this exact admitted message (not a secret
     * grant): a delivery report must carry it, so no host can report a
     * message it was never sent.
     */
    report_capability?: string;
    /** The sender asked to be told if the turn ends without replying to it.
     * Not in the signed binding: it only adds a report about this message,
     * which report_capability already authorizes. */
    report_no_reply?: true;
  };
  // A turn a delivery report started (another agent's turn on this agent's
  // message failed). Rechecked at execution; never itself reported.
  agent_rpc_report?: import("@cocalc/conat/agents/rpc-reports").AgentRpcTurnFailureReport;
  project_id: string;
  path: string;
  message_date: string;
  sender_id: string;
  user_message_date?: string;
  user_message_content?: string;
  user_parent_message_id?: string;
  started_at_ms?: number;
  // Browser-visible API origin for this chat turn (e.g. https://host:port).
  api_url?: string;
  // Browser session initiating this turn (for agent/browser automation routing).
  browser_id?: string;
  // Whether the turn publishes its durable results as workbench artifacts. On
  // unless false: turns from surfaces without workbench tabs and turns started
  // on the server (agent messages, sensor wakes) leave it unset, and still
  // publish; the cards are usable there too.
  workbench?: boolean;
  // Schema-v2 identities for robust row targeting.
  message_id?: string;
  thread_id?: string;
  thread_title?: string;
  parent_message_id?: string;
  // Stamped by the harness on durable questions, never inferred from later turns.
  harness_session_id?: string;
  // The thread's context generation (latest "Context cleared" line id, "" for
  // none) the session in this request was chosen under, and when that clear
  // happened, which orders generations. Set by the sender; the hub replaces
  // them with the generation the turn actually runs in.
  context_generation?: string;
  context_cleared_at?: string;
  // Marks that this user message was sent via "Send Immediately" while an ACP
  // turn was active, so the backend can preserve continue semantics.
  send_mode?: "immediate";
  // Optional restart-recovery metadata for turns automatically resumed after
  // backend or host interruption.
  recovery_parent_op_id?: string;
  recovery_reason?: string;
  recovery_count?: number;
  // Capture the thread preference when the turn is submitted. The chat writer
  // uses this if its completion-time sync view has not received the config row.
  notify_on_turn_finish?: boolean;
  // Version 2 effective account + thread policy. Unlike the legacy field,
  // false here is an intentional effective opt-out.
  completion_notification_enabled?: boolean;
  // The sender's time zone and (if they allow it) approximate location, from
  // their browser; the host remembers the latest per account for turns that
  // no browser started.
  user_locale?: AgentUserLocale;
}

export type AcpRequest = {
  request_kind?: "codex";
  // Omitted for legacy/native Codex. A profile is snapshotted at admission.
  runtime?: AcpHarnessRuntime;
  // Private admission snapshot. Never source this from shared chat config.
  harness_credential?: AcpHarnessCredential;
  // Set at admission when the account pays with Auto: each dispatch picks
  // harness_credential from the account's pooled Claude subscriptions.
  // Host-set only; admission drops any value a client sends.
  harness_pool?: { claude_ai_connectors?: false };
  project_id: string;
  account_id: string;
  prompt: string;
  session_id?: string;
  recovery_parent_op_id?: string;
  recovery_reason?: string;
  recovery_count?: number;
  config?: CodexSessionConfig;
  runtime_env?: Record<string, string>;
  chat?: AcpChatContext;
};

/** A queued turn. (Retired thread automations also queued shell commands.) */
export type AcpJobRequest = AcpRequest;

export type AcpInterruptRequest = {
  project_id: string;
  account_id: string;
  threadId?: string;
  chat?: AcpChatContext;
  // Stop only the turn that was active when the user asked to stop.
  expected_message_id?: string;
  expected_session_id?: string;
  note?: string;
};

export type AcpInterruptResponse = {
  ok: boolean;
  state: "interrupted" | "repaired" | "queued" | "missing" | "stale";
  threadId?: string | null;
};

export type AcpSteerRequest = {
  request_kind?: "codex";
  runtime?: AcpHarnessRuntime;
  harness_credential?: AcpHarnessCredential;
  project_id: string;
  account_id: string;
  prompt: string;
  local_images?: string[];
  session_id?: string;
  config?: CodexSessionConfig;
  runtime_env?: Record<string, string>;
  chat: AcpChatContext;
};

export type AcpSteerResponse = {
  ok: boolean;
  state: "steered" | "queued" | "running" | "missing";
  /** steered, but handed to the worker running the turn: it may still run
   * as a turn of its own. */
  pending?: boolean;
  threadId?: string | null;
};

export type AcpForkSessionRequest = {
  project_id: string;
  account_id: string;
  sessionId: string;
  newSessionId?: string;
};

export type AcpTruncateSessionRequest = {
  project_id: string;
  account_id: string;
  sessionId: string;
  force?: boolean;
};

export type AcpControlRequest =
  | {
      project_id: string;
      account_id: string;
      action: "status";
    }
  | {
      project_id: string;
      account_id: string;
      path: string;
      thread_id: string;
      user_message_id: string;
      action:
        | "cancel"
        | "send_immediately"
        | "resend"
        | "resend_with_payment"
        | "resend_with_model"
        | "prepare_fresh_conversation"
        | "discover_harness_v1"
        | "fork_harness_v1";
      // Reject a copy if the source context changed since the UI read it.
      expected_session_id?: string;
      expected_runtime?: AcpHarnessRuntime;
      // Account-local selection for capability discovery, never shared chat metadata.
      harness_credential?: AcpHarnessCredential;
      // Only for retrying a confirmed ChatGPT model-unavailable rejection.
      model_recovery?: { model: string; expected_model: string };
      // Retry a terminal failed job using only a newly selected funding source.
      payment_recovery?: {
        payment_source: CodexPaymentSourcePreference;
        credential_id?: string;
      };
      // The caller's view of the thread's context (send now and resends): the
      // hub waits until it has synced that clear before replaying anything.
      context_generation?: string;
      context_cleared_at?: string;
    };

export type AcpControlResponse = {
  ok: boolean;
  forked_session_id?: string;
  harness?: {
    profile: AcpHarnessRuntime["profile"];
    controls: HarnessSessionControls;
  };
  active_threads?: Array<{
    path: string;
    thread_id: string;
    state: "queued" | "running";
  }>;
  successor_thread_id?: string;
  // Why a control could not act, when the client must tell it apart: the turn
  // was ended by recovery at its requeue cap and never restarted.
  reason?: "requeue_cap";
  state?:
    | "queued"
    | "running"
    | "completed"
    | "error"
    | "canceled"
    | "interrupted"
    | "missing"
    // A project restart holds the message; it runs once the project is back.
    | "held";
};

export type AcpAttentionSourceKind =
  | "codex_sync_question"
  | "codex_async_question"
  | "cocalc_action";

export type AcpAttentionKind =
  | "question"
  | "fresh_auth"
  | "external_login"
  | "approval"
  | "manual_action"
  | "manual_test";

export type AcpAttentionState =
  | "pending"
  | "answered"
  | "declined"
  | "canceled"
  | "resolved"
  | "expired"
  | "superseded"
  | "stale";

export type AcpAttentionOption = {
  label: string;
  description?: string;
};

export type AcpAttentionQuestion = {
  id: string;
  header: string;
  question: string;
  isOther?: boolean;
  options?: AcpAttentionOption[];
};

export type AcpAttentionAction = {
  kind: "fresh_auth";
  reference: string;
  expires_at: number;
};

export type AcpAttentionRecord = {
  attention_id: string;
  project_id: string;
  account_id: string;
  path: string;
  thread_id: string;
  turn_id?: string;
  // Exact assistant chat row that owns the activity stream for this request.
  message_date?: string;
  source_kind: AcpAttentionSourceKind;
  source_id: string;
  attention_kind: AcpAttentionKind;
  is_blocking: boolean;
  title: string;
  summary?: string;
  questions: AcpAttentionQuestion[];
  action?: AcpAttentionAction;
  state: AcpAttentionState;
  created_at: number;
  updated_at: number;
  resolved_at?: number;
  expires_at?: number;
  seen_at?: number;
  acknowledged_at?: number;
  snoozed_until?: number;
  response_submitted_at?: number;
  resolution_reason?: string;
  // The saved answer, only in a "list" reply to the account that wrote it
  // (never in chat activity, which every viewer of the chat sees).
  own_response?: { answers: Record<string, string[]>; declined?: boolean };
};

export type AcpAttentionRequest =
  | {
      action: "list";
      project_id: string;
      account_id: string;
      path?: string;
      thread_id?: string;
      state?: AcpAttentionState | "all" | "actionable";
    }
  | {
      action: "register_action";
      project_id: string;
      account_id: string;
      path: string;
      thread_id: string;
      turn_id?: string;
      message_date?: string;
      action_kind: "fresh_auth";
      action_reference: string;
    }
  | {
      action: "execute_action";
      project_id: string;
      account_id: string;
      attention_id: string;
    }
  | {
      action: "respond";
      project_id: string;
      account_id: string;
      attention_id: string;
      response_id: string;
      // Private browser selection; authorize again if this starts a new turn.
      codex_credential_id?: string;
      answers?: Record<string, string[]>;
      decline?: boolean;
    }
  | {
      action: "seen";
      project_id: string;
      account_id: string;
      attention_id: string;
    }
  | {
      action: "acknowledge";
      project_id: string;
      account_id: string;
      attention_id: string;
    }
  | {
      action: "snooze";
      project_id: string;
      account_id: string;
      attention_id: string;
      snoozed_until: number;
    }
  | {
      /** Close an unanswered async question for good: no answer, no turn. */
      action: "dismiss";
      project_id: string;
      account_id: string;
      attention_id: string;
    }
  | {
      action: "continue";
      codex_credential_id?: string;
      project_id: string;
      account_id: string;
      attention_id: string;
    };

export type AcpAttentionResponse = {
  ok: boolean;
  state?: AcpAttentionState | "submitted" | "already_submitted" | "missing";
  records?: AcpAttentionRecord[];
  record?: AcpAttentionRecord;
  error?: string;
};

export type AcpStreamUsage = {
  input_tokens?: number;
  output_tokens?: number;
  cached_input_tokens?: number;
  reasoning_output_tokens?: number;
  total_tokens?: number;
  model_context_window?: number;
};

/** What a running turn is doing while it writes no text. */
export type AcpTurnPhase = "working" | "tool" | "compacting";

export type AcpStreamEvent =
  | CodexGoalEvent
  | {
      // Generic ACP metadata/tool updates; never interpret data as authority.
      type: "harness";
      source: "acp";
      // "retry": the agent sends its last model request again (HarnessRetry).
      kind: "update" | "permission" | "stop" | "controls" | "retry";
      data: Record<string, unknown>;
    }
  | {
      type: "config";
      model: string;
      reasoning?: string;
      serviceTier?: string;
      appServerServiceTier?: string | null;
      sessionMode?: string;
      sandbox?: string;
      workingDirectory?: string;
      authSource?: string;
      siteFundedReservationId?: string;
    }
  | {
      // Whether this turn's account has agent memory on, and whether its
      // saved-note index reached the agent. Display only.
      type: "memory";
      state: "loaded" | "unavailable";
      notes?: number;
    }
  | {
      // An Auto agent's turn: the Claude subscription it runs on, by the name
      // its owner gave it, and whether it moved there from another one (a
      // limit, or much more room). Display only, and project-visible: never
      // credential ids or usage numbers.
      type: "payment";
      mode: "auto";
      label?: string;
      moved?: boolean;
      previous_label?: string;
    }
  | {
      // The turn was admitted, but the account has used most of an included
      // AI window. Display only, and project-visible: only the window and
      // the level crossed, never the account's exact use or reset time.
      type: "usage_warning";
      window: "5h" | "7d";
      threshold: 80 | 95;
    }
  | {
      // The turn is active although it writes no text. Only in the live
      // preview, whose readers never see tool calls: no names or content.
      type: "turn_phase";
      phase: AcpTurnPhase;
    }
  | {
      type: "thinking";
      text: string;
      delta?: boolean;
    }
  | {
      type: "message";
      text: string;
      delta?: boolean;
    }
  | {
      type: "diff";
      path: string;
      diff: LineDiffResult;
    }
  | {
      type: "file";
      path: string;
      operation: "read" | "write";
      cwd?: string;
      command?: string;
      args?: string[];
      bytes?: number;
      // True only when producer knows this is an exact byte count for the
      // operation itself (not a heuristic such as resulting file size).
      bytes_known?: boolean;
      truncated?: boolean;
      line?: number;
      limit?: number;
      existed?: boolean;
    }
  | {
      type: "image";
      id?: string;
      status: string;
      revisedPrompt?: string;
      savedPath?: string;
      blob?: {
        uuid: string;
        filename: string;
        url: string;
      };
    }
  | {
      type: "subagent";
      operationId: string;
      threadId: string;
      parentThreadId?: string;
      state:
        | "pending"
        | "running"
        | "completed"
        | "failed"
        | "interrupted"
        | "shutdown"
        | "missing"
        | "unknown";
      tool?: "spawn" | "send" | "resume" | "wait" | "close" | "activity";
      task?: string;
      message?: string;
      agentPath?: string;
      model?: string;
      reasoning?: string;
    }
  | {
      type: "terminal";
      terminalId: string;
      phase: "start" | "data" | "exit";
      command?: string;
      args?: string[];
      cwd?: string;
      chunk?: string;
      truncated?: boolean;
      exitStatus?: {
        exitCode?: number;
        signal?: string;
      };
      output?: string;
      /** exit: the command was refused, so it never ran. */
      declined?: boolean;
    }
  | ({ type: "peerMessage" } & Omit<
      AgentMessageRuntimeEvent,
      "type" | "version"
    >)
  | {
      type: "attention";
      request: AcpAttentionRecord;
    };

export type AcpStreamPayload =
  | {
      type: "status";
      state: "init" | "queued" | "running";
      threadId?: string | null;
    }
  | {
      type: "event";
      event: AcpStreamEvent;
    }
  | {
      type: "usage";
      usage: AcpStreamUsage;
    }
  | {
      type: "summary";
      finalResponse: string;
      usage?: AcpStreamUsage | null;
      threadId?: string | null;
      /** The ACP message id of the turn's last assistant message, if known. */
      lastMessageId?: string | null;
    }
  | {
      type: "error";
      error: string;
      code?: string;
      retryable?: boolean;
      /** What the failure was, when the agent knows (turn-outcome.ts). */
      failure?: import("./turn-outcome").TurnFailure;
    };

export type AcpStreamMessage = AcpStreamPayload & {
  seq: number;
  // Wall-clock time when the event was recorded by CoCalc. Persisted so log
  // rows can keep stable timestamps after reload instead of only during the
  // live subscription window.
  time?: number;
};
