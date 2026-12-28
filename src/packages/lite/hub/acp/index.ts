import { isQualifiedClaudeCodeProfile } from "@cocalc/util/ai/qualified-harnesses";
import { agentTurnRefusalMessage } from "./turn-refusal-message";
import { parseAcpHarnessRuntime } from "@cocalc/util/ai/runtime";
import {
  agentMemoryOffTurnContext,
  agentMemoryTurnContext,
} from "@cocalc/conat/agents/memory";
import {
  chainToolRan,
  toolRanOf,
  parseTurnOutcome,
  turnFailureOf,
  withTurnFailure,
  turnOutcomeOf,
  type TurnFailure,
  type TurnOutcome,
} from "@cocalc/conat/ai/acp/turn-outcome";
import path from "node:path";
import { hubApi } from "../api";
import { installLiteCodexSpawner } from "../codex-runtime";
import type { CodexGoalCommand } from "@cocalc/util/ai/codex-goal";
import os from "node:os";
import { randomUUID } from "node:crypto";
import {
  drainAgentRpcReports,
  noteAgentMessageTurnFailed,
} from "./agent-rpc-report";
import {
  deleteAgentRpcReportByOpId,
  restoreAgentRpcReport,
  takeAgentRpcReportByOpId,
} from "../sqlite/agent-rpc-reports";
import { agentRpcReportCapabilityExpiresAt } from "@cocalc/conat/agents/rpc-reports";
import { SENSOR_WAKE_CLAIM_LEASE_MS } from "@cocalc/conat/agents/sensors";
import { toolUseTracker } from "./tool-use";
import { TurnPhaseTracker } from "./turn-phase";
import { logStaleWorkerTreatedAsLive } from "./stale-worker-log";
import { saveChatFileToDiskBestEffort } from "./chat-file-save";
import { sweepAgentStatus } from "./agent-status-report";
import { reportAgentModelFromEvent } from "./agent-runtime-report";
import {
  rpcOutcome,
  type AgentRpcAttempt,
  type AgentRpcOutcome,
  type AgentRpcSource,
} from "@cocalc/conat/agents/rpc";
import { agentRpcTurnState, agentRpcWithdrawable } from "./agent-rpc-turn";
import { reconcileSlowAgentRpcReceiptsOnce } from "./agent-rpc-slow-receipts";
import {
  authorizeAgentDeliveryExecution,
  redactChatForLog,
} from "./agent-delivery-authorization";
import { buildRecoveryContinuationPrompt } from "./recovery-prompt";
import { promises as fs } from "node:fs";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import getLogger from "@cocalc/backend/logger";
import { data } from "@cocalc/backend/data";
import { uuidsha1 } from "@cocalc/backend/misc_node";
import { MAX_BLOB_SIZE } from "@cocalc/util/db-schema/blobs";
import {
  ACP_MAX_IMAGES,
  ACP_MAX_TOTAL_IMAGE_BYTES,
} from "@cocalc/util/ai/harness-limits";
import {
  CODEX_ACP_RECOVERY_ERROR_CODE,
  CodexAppServerAgent,
  EchoAgent,
  type AcpAgent,
  type AcpEvaluateRequest,
  type CodexAcpRecoveryErrorCode,
  forkCodexAppServerSession,
} from "@cocalc/ai/acp";
import { AgentTimeTravelRecorder } from "@cocalc/ai/sync";
import {
  formatMemoryLimit,
  oomKilledBetween,
  readProjectMemoryEvents,
  type ProjectMemoryEvents,
} from "./project-memory";
import { init as initConatAcp } from "@cocalc/conat/ai/acp/server";
import {
  initAcpDaemonControlService,
  type AcpDaemonStatus,
} from "@cocalc/conat/ai/acp/daemon-control";
import type {
  AcpAttentionRequest,
  AcpAttentionResponse,
  AcpControlRequest,
  AcpControlResponse,
  AcpJobRequest,
  AcpRequest,
  AcpSteerRequest,
  AcpSteerResponse,
  AcpStreamPayload,
  AcpStreamMessage,
  AcpStreamEvent,
  AcpChatContext,
  AcpForkSessionRequest,
  AcpInterruptRequest,
  AcpInterruptResponse,
} from "@cocalc/conat/ai/acp/types";

import {
  normalizeCodexSessionId,
  resolveCodexSessionMode,
} from "@cocalc/util/ai/codex";
import {
  DEFAULT_PROJECT_RUNTIME_HOME,
  projectRuntimeHomeRelativePath,
} from "@cocalc/util/project-runtime";
import { type Client as ConatClient } from "@cocalc/conat/core/client";
import type {
  FileAdapter,
  TerminalAdapter,
  TerminalStartOptions,
} from "@cocalc/ai/acp/adapters";
import { type AcpExecutor, ContainerExecutor, LocalExecutor } from "./executor";
import {
  DEFAULT_AGENT_CHAT_SENDER_ID,
  resolveAgentChatSenderId,
} from "./agent-chat-sender";
import {
  preferContainerExecutor,
  resolveWorkspaceRoot,
} from "./workspace-root";
import {
  acpImageAttachment,
  buildSafeBlobFilename,
  dedupeBlobReferences,
  extractBlobReferences,
  harnessAttachmentNote,
  openProjectBlobStorage,
  projectBlobMaterializationRoots,
  rewriteBlobReferencesInPrompt,
  type MaterializedBlobAttachment,
} from "./blob-materialization";
import { getBlobstore } from "../blobs/download";
import {
  buildChatMessage,
  buildThreadStateRecord,
  computeChatIntegrityReport,
  CONTEXT_NOT_SYNCED_ERROR,
  contextStamp,
  preferredThreadConfigRecord,
  sharedCodexThreadConfig,
  threadConfigRowRank,
  storedSessionInContext,
  threadContext,
  type ThreadContext,
  deriveAcpLogRefs,
  threadStateRecordKey,
  threadConfigRecordKey,
  type MessageHistory,
} from "@cocalc/chat";
import { prepareChatSend } from "@cocalc/chat/send";
import { acquireChatSyncDB, releaseChatSyncDB } from "@cocalc/chat/server";
import { prepareFreshConversation } from "./fresh-conversation";
import {
  appendStreamMessage,
  appendGeneratedImageMarkdown,
  extractEventText,
  getInterruptedResponseMarkdown,
  getLiveResponseMarkdown,
  getLatestMessageText,
  getLatestSummaryText,
  mergeProgressiveMessageText,
} from "@cocalc/chat";
import {
  resolveInlineCodeLinks,
  type InlineCodeLink,
} from "./inline-code-links";
import {
  jsonBytes,
  logSaveDelayMs,
  type LogSaveLimits,
} from "./log-save-policy";
import { compactLivePreviewBatch } from "./live-preview-batch";
import {
  applyQueuedUserMessageEditToRequest,
  getLatestQueuedUserMessageContent,
} from "./queued-user-message";
import {
  admitAcpJobCreation,
  admitAcpJobExecution,
  acpAdmissionLimitsFromEffectiveLimits,
  recordAcpAdmissionDenial,
  resolveAcpAdmissionLimits,
  setAcpAdmissionDenialRecorder,
  setAcpAdmissionLimitsProvider,
  throwIfAcpAdmissionDenied,
  withoutRecoveryLineage,
  AcpAdmissionDeniedError,
} from "./admission";
import {
  buildAgentLimitNoticeOptions,
  buildCodexTurnNoticeOptions,
  publishCodexTurnNotice,
} from "./codex-turn-notice";
import { resolveLiteCodexHome } from "../codex-auth";
import type { SyncDB } from "@cocalc/conat/sync-doc/syncdb";
import type { AcpStreamUsage } from "@cocalc/ai/acp";
import { once } from "@cocalc/util/async-utils";
import {
  createAdaptiveAsyncBatcher,
  type AdaptiveAsyncBatcher,
} from "@cocalc/util/adaptive-batching";
import {
  enqueueAcpPayload,
  listAcpPayloads,
  clearAcpPayloads,
  clearAcpPayloadsForProject,
} from "../sqlite/acp-queue";
import { initAcpDatabase } from "../sqlite/acp-database";
import {
  finalizeAcpTurnLease,
  fenceAcpTurnLeasesForProject,
  getAcpTurnLease,
  getAcpTurnLeaseByMessageId,
  heartbeatAcpTurnLease,
  countRunningAcpTurnLeasesForWorker,
  listRecentTerminalAcpTurnLeases,
  acpThreadTurnStartMark,
  listRunningAcpTurnLeases,
  startAcpTurnLease,
  updateAcpTurnLeaseSessionId,
} from "../sqlite/acp-turns";
import { stopSessionOpenTurn } from "../sqlite/acp-session-open-turns";
import {
  ACP_FENCE_CHAT_FINALIZED,
  ACP_FENCE_INTENT_RESUME_PENDING,
  ACP_FENCE_INTENT_RESUME_READY,
  ACP_FENCE_INTENT_RESUMING,
  ACP_FENCE_INTENT_STOPPED,
  ACP_PROJECT_RESTART_FENCE_REASON,
  acpJobHasLiveFenceResume,
  ACP_PROJECT_RESUME_FENCE_REASON,
  ACP_PROJECT_RUNTIME_LOST_FENCE_REASON,
  cancelQueuedAcpJobForControl,
  claimNextQueuedAcpJobForThread,
  clearAcpJobRecoveryIntentIf,
  listAcpJobsWithIntent,
  markAcpJobRecoveryIntent,
  clearQueuedAcpJobWorkerAffinity,
  countQueuedAcpJobsForThread,
  countRunningAcpJobsForWorker,
  decodeAcpJobRequest,
  enqueueAcpJob,
  enqueueAcpJobCancelingQueuedRecoveries,
  fenceAcpJobsForProject,
  getAcpJob,
  getOwnedAcpJob,
  getAcpJobByOpId,
  hasNewerNonRecoveryAcpJob,
  hasQueuedOrRunningAcpJobs,
  hasRunningAcpJobForThread,
  listQueuedAcpJobThreadKeys,
  listQueuedAcpJobs,
  listAcpJobsByRecoveryParent,
  listHeldAcpJobs,
  recordAcpJobSignInSeen,
  releaseHeldAcpJob,
  setQueuedAcpJobRequest,
  listAcpJobsWithFenceIntent,
  startRetiredAutomationJobSweep,
  listAcpJobsWithRecoveryIntent,
  listQueuedAcpJobsForThread,
  listRunningAcpJobs,
  markRunningAcpJobsInterrupted,
  moveAcpJobFenceIntent,
  finishSupersededFencedResume,
  nextQueuedAcpJobAvailability,
  releaseAcpProjectFenceResumes,
  requeueFencedAcpJob,
  requeueRunningAcpJob,
  endedAtRequeueCap,
  resendCanceledAcpJob,
  ACP_HOLD_INTENT,
  ACP_LOST_WORKER_INTENT,
  acpJobStopAsked,
  stopAcpDeadAgentResumes,
  stopAcpFenceResumesForThread,
  reprioritizeAcpJobImmediate,
  setAcpJobState,
  recordAcpJobOutcome,
  cancelQueuedAcpJobReportingChange,
  type AcpJobRow,
} from "../sqlite/acp-jobs";
import {
  getAcpRuntimeOwner,
  releaseAcpRuntimeOwner,
  releaseAcpRuntimeOwnersForWorker,
  upsertAcpRuntimeOwner,
} from "../sqlite/acp-runtime-owners";
import {
  getAcpSessionByOpId,
  heartbeatAcpSession,
  publishActiveAcpSessions,
  setAcpSessionPublisher,
  upsertAcpSession,
  type AcpSessionRow,
  type AcpSessionState,
} from "../sqlite/acp-sessions";
import { agentUserTimeContext, withAgentUserTime } from "./user-locale";
import { assertSameTurnPrincipal } from "@cocalc/ai/acp";
import {
  humanTurnComputerNote,
  resolveHumanAgentMentions,
  resolveHumanTurnMentions,
  humanTurnArtifacts,
} from "./turn-mentions";
import { augmentPromptWithAgentMentions } from "@cocalc/util/agent-mentions";
import {
  decodeAcpInterruptCandidateIds,
  decodeAcpInterruptChat,
  enqueueAcpInterrupt,
  listPendingAcpInterrupts,
  markAcpInterruptError,
  markAcpInterruptHandled,
  markAcpInterruptsHandledForThread,
  markAcpInterruptsHandledForTurn,
} from "../sqlite/acp-interrupts";
import {
  claimAcpSteer,
  decodeAcpSteerCandidateIds,
  decodeAcpSteerFallbackRequest,
  decodeAcpSteerRequest,
  enqueueAcpSteer,
  getAcpSteer,
  heartbeatAcpSteerClaim,
  listHandledAcpSteersForThread,
  listPendingAcpSteers,
  markAcpSteerError,
  markAcpSteerHandled,
  ownsAcpSteerClaim,
  releaseAcpSteerClaim,
} from "../sqlite/acp-steers";
import {
  claimAcpAttentionResponseDispatch,
  claimStaleAcpAttentionContinue,
  deferAcpAttentionResponseDispatch,
  getAcpAttention,
  listAcpAttention,
  listPendingAcpAttentionResponseDispatches,
  listPendingAcpActions,
  markAllPendingAcpSyncAttentionStale,
  resolveAcpAttention,
  submitAcpAttentionResponse,
  dismissAcpAsyncAttention,
  updateAcpAttentionDelivery,
  type AcpAttentionStoredRecord,
} from "../sqlite/acp-attention";
import {
  createCodexAttentionHandler,
  createCodexFreshAuthAttention,
  publishStoredAttentionNoticeBestEffort,
  reconcileCodexAction,
} from "./codex-attention";
import {
  attentionResponseMessageId,
  attentionResponseMetadata,
  buildAttentionResponseProjection,
  formatAttentionResponseTranscript,
} from "./attention-response-projection";
import {
  getAcpWorker,
  heartbeatAcpWorker,
  listAcpWorkers,
  listLiveAcpWorkers,
  stopAcpWorker,
  upsertAcpWorker,
} from "../sqlite/acp-workers";
import type { AcpWorkerRow, AcpWorkerState } from "../sqlite/acp-workers";
import { RunBeside } from "./run-beside";
import { beginAcpWorkerDrain } from "./worker-drain";
import { processStartTimeTicks, workerProcessState } from "./worker-process";
import type { AcpTurnLeaseRow } from "../sqlite/acp-turns";
import { throttle } from "lodash";
import { akv, type AKV } from "@cocalc/conat/sync/akv";
import { astream, type AStream } from "@cocalc/conat/sync/astream";
import {
  rotateChatStore,
  type RotateChatStoreApplyHeadChangesContext,
} from "@cocalc/backend/chat-store/sqlite-offload";
import {
  clearAcpWorkerHeartbeat,
  clearAcpWorkerHeartbeatSync,
  recordAcpWorkerHeartbeat,
  sweepStaleAcpWorkerHeartbeats,
  ensureAcpWorkerRunning,
  startAcpWorkerSupervisor,
} from "./worker-manager";
import { buildCodexRuntimeEnv } from "./runtime-env";
import { validateAttentionAnswers } from "@cocalc/ai/acp";
import {
  pinCodexCredentialAtAdmission,
  withClaudePoolControlCredential,
} from "./codex-credential-admission";
import { claudeRefusedRetryMs } from "@cocalc/util/ai/claude-pool";
import {
  beginClaudePoolTurnUsage,
  claudePoolAfterLimit,
  claudePoolAfterRefusedSignIn,
  claudePoolReconnectMessage,
  claudeSubscriptionRef,
  dispatchClaudePoolTurn,
  endClaudePoolTurnUsage,
  reportRefusedSignIn,
} from "./claude-pool";
import {
  prepareHarnessRequest,
  harnessProfileKey,
  harnessRuntimeKey,
  createHarnessAgent,
  discoverHarnessControls,
  forkHarnessSession,
  harnessForkSource,
  harnessForkPoint,
  forkWithoutPartialTurn,
  assertAnswerHarnessProfile,
  assertConfiguredHarnessRuntime,
  queuedAgentSession,
} from "./harness-runtime";
import { HarnessIdleDisposer, harnessIdleDisposeMs } from "./harness-idle";
import { replaceAngleTags } from "@cocalc/util/linear-text";
export {
  setHarnessAuthorityValidator,
  setHarnessLauncher,
} from "./harness-runtime";

export {
  pinCodexCredentialAtAdmission,
  setCodexCredentialAdmissionResolver,
} from "./codex-credential-admission";

export {
  acpAdmissionLimitsFromEffectiveLimits,
  setAcpAdmissionDenialRecorder,
  setAcpAdmissionLimitsProvider,
};

// How often to persist in-flight ACP metadata (thread state/usage/flags).
// Message body content is persisted at terminal commits only.
const COMMIT_INTERVAL = 2_000;
const LEASE_HEARTBEAT_INTERVAL = 2_000;
const TERMINAL_CHAT_VERIFY_DELAYS_MS = [0, 100, 250, 500, 1_000] as const;
const ACP_LOG_PERSIST_RETRY_DELAYS_MS = [0, 100, 500, 1_000] as const;
const MESSAGE_ID_LOOKUP_WARN_ROWS = 2_000;
const MESSAGE_ID_LOOKUP_WARN_EVERY = 100;
const ENABLE_MESSAGE_ID_LINEAR_SCAN_FALLBACK = false;
const CHAT_OFFLOAD_AUTOROTATE_ENABLED =
  `${process.env.COCALC_CHAT_OFFLOAD_AUTOROTATE ?? "1"}`.trim() !== "0";
const CHAT_OFFLOAD_AUTOROTATE_COOLDOWN_MS = 60_000;
const CHAT_OFFLOAD_AUTOROTATE_KEEP_MESSAGES = 500;
const CHAT_OFFLOAD_AUTOROTATE_MAX_BYTES = 2 * 1024 * 1024;
const CHAT_OFFLOAD_AUTOROTATE_MAX_MESSAGES = 500;
const ACP_RECOVERY_SYNCDB_READY_TIMEOUT_MS = envNumber(
  "COCALC_ACP_RECOVERY_SYNCDB_READY_TIMEOUT_MS",
  10_000,
);
// How long a turn waits for its chat SyncDB to open. Without a bound, a chat
// whose SyncDB never becomes ready holds the turn forever: it neither runs
// nor fails, the worker's queue makes no progress, and the supervisor kills
// the worker, which requeues the same turn on the next one.
const ACP_TURN_SYNCDB_READY_TIMEOUT_MS = envNumber(
  "COCALC_ACP_TURN_SYNCDB_READY_TIMEOUT_MS",
  60_000,
);

function acpAdmissionContextFromRequest(request: AcpJobRequest) {
  return {
    account_id: request.account_id,
    project_id: request.chat?.project_id ?? request.project_id,
    path: request.chat?.path,
    thread_id: request.chat?.thread_id,
  };
}

const logger = getLogger("lite:hub:acp");
// Use a stable externally assigned instance id when a detached worker process
// is managed by project-host. That lets leases, queued jobs, and worker state
// all refer to the same durable worker identity across restarts of the main
// process.
const ACP_INSTANCE_ID =
  `${process.env.COCALC_ACP_INSTANCE_ID ?? ""}`.trim() || randomUUID();

let blobStore: AKV | null = null;
type AttachmentBlobReader = (opts: {
  uuid: string;
  projectId: string;
}) => Promise<Buffer | undefined>;
type GeneratedImageBlobWriter = (opts: {
  uuid: string;
  blob: Buffer;
  accountId?: string;
  projectId?: string;
}) => Promise<void>;

let generatedImageBlobWriter: GeneratedImageBlobWriter | undefined;
let attachmentBlobReader: AttachmentBlobReader | undefined;

type AgentMemoryContextProvider = (opts: {
  projectId: string;
  accountId: string;
  /** The turn's chat, so the index can list its agent's own notes. */
  chatPath?: string;
  threadId?: string;
}) => Promise<{
  notes: number;
  index: string;
  off?: true;
  /** The account's note limit (its membership may raise it). */
  max_notes?: number;
} | null>;
let agentMemoryContextProvider: AgentMemoryContextProvider | undefined;

export function setAgentMemoryContextProvider(
  provider: AgentMemoryContextProvider | undefined,
): void {
  agentMemoryContextProvider = provider;
}

// The saved-note index for this turn's account, or no context when memory is
// off or unavailable, plus the activity event that shows which happened. Never
// blocks a turn for long.
async function loadAgentMemoryContext(
  projectId: string,
  accountId: string,
  chat?: { path?: string; thread_id?: string },
): Promise<{ context?: string; event?: AcpStreamEvent }> {
  if (!agentMemoryContextProvider || !accountId) return {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      agentMemoryContextProvider({
        projectId,
        accountId,
        chatPath: chat?.path,
        threadId: chat?.thread_id,
      }),
      new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), 5_000);
      }),
    ]);
    if (result === "timeout") {
      logger.warn("agent memory context timed out");
      return { event: { type: "memory", state: "unavailable" } };
    }
    if (!result) return {};
    // Memory is off: no notes and no Memory line, only the hint that it exists.
    if (result.off) return { context: agentMemoryOffTurnContext() };
    return {
      context: agentMemoryTurnContext(
        result.index,
        '"/opt/cocalc/bin/node" "/opt/cocalc/bin2/cocalc-cli.js"',
        result.max_notes,
      ),
      event: { type: "memory", state: "loaded", notes: result.notes },
    };
  } catch (err) {
    logger.warn("agent memory context unavailable", { err: `${err}` });
    return { event: { type: "memory", state: "unavailable" } };
  } finally {
    clearTimeout(timer);
  }
}

export function setAttachmentBlobReader(
  reader: AttachmentBlobReader | undefined,
): void {
  attachmentBlobReader = reader;
}

export function setGeneratedImageBlobWriter(
  writer: GeneratedImageBlobWriter | undefined,
): void {
  generatedImageBlobWriter = writer;
}

const agents = new Map<string, AcpAgent>();
const harnessConversationProfiles = new Map<string, string>();
const agentProjectIds = new WeakMap<AcpAgent, string>();
const harnessAgents = new WeakSet<AcpAgent>();
// A retained harness agent holds its process (and, for a Claude controller on
// a project host, a transcript staging slot) until it is disposed: dispose one
// that has been idle a while. Its conversation's next turn starts a fresh one.
const harnessIdle = new HarnessIdleDisposer<AcpAgent>({
  idleMs: harnessIdleDisposeMs(),
  retire: (key, agent) => {
    if (agents.get(key) !== agent) return false;
    agents.delete(key);
    agentProjectIds.delete(agent);
    return true;
  },
  dispose: async (agent) => await agent.dispose?.(),
  busy: async (agent) => (await agent.hasBackgroundWork?.()) ?? false,
  onError: (key, err, attempt) =>
    logger.warn("failed to dispose idle ACP harness agent", {
      key,
      err,
      attempt,
    }),
});
let conatClient: ConatClient | null = null;
let cachedMockScriptPromise: Promise<AcpMockScript> | null = null;
const pumpingAcpJobThreads = new Set<string>();
const queuedAcpJobThreadRetryTimers = new Map<
  string,
  ReturnType<typeof setTimeout>
>();
let ensureDetachedWorkerRunning = ensureAcpWorkerRunning;
let acpExecutionOwnedByCurrentProcess = false;
let acpInterruptPollerStarted = false;
let acpInterruptPollInFlight = false;
let acpSteerPollerStarted = false;
let acpSteerPollInFlight = false;

const INTERRUPT_STATUS_TEXT = "Conversation interrupted.";
const RESTART_INTERRUPTED_NOTICE =
  "**Conversation interrupted because CoCalc had to recover the live agent turn.**";
const STALE_TURN_INTERRUPTED_NOTICE =
  "**Conversation interrupted because CoCalc lost the live agent turn.**";
const APP_SERVER_EXITED_NOTICE =
  "**Conversation interrupted because the Codex app-server exited unexpectedly.**";
const COMMAND_BLOCKED_NOTICE =
  "**Codex stopped because CoCalc blocked an unsafe command pattern.**";
const MODEL_CAPACITY_NOTICE =
  "**Codex could not start this turn because the selected model was at capacity.**";
const RESOURCE_KILLED_NOTICE =
  "**Codex was killed, usually because the project temporarily ran out of RAM.**";
const TERMINAL_STALE_TURN_INTERRUPTED_NOTICE =
  "**Conversation interrupted: CoCalc could not confirm that this turn finished saving. The reply above may be incomplete; ask the agent to continue if anything is missing.**";
const THREAD_CONFIG_EVENT = "chat-thread-config";
const THREAD_STATE_EVENT = "chat-thread-state";
const THREAD_STATE_SCHEMA_VERSION = 2;
const ACP_QUEUED_PROMPT_NOTE_THRESHOLD_MS = 1500;
const ACP_CHAT_INTEGRITY_RECOMPUTE_MIN_MS = envNumber(
  "COCALC_ACP_CHAT_INTEGRITY_RECOMPUTE_MIN_MS",
  60_000,
);
const ACP_CHAT_INTEGRITY_SLOW_MS = envNumber(
  "COCALC_ACP_CHAT_INTEGRITY_SLOW_MS",
  75,
);
const ACP_WATCHDOG_SNAPSHOT_SLOW_MS = envNumber(
  "COCALC_ACP_WATCHDOG_SNAPSHOT_SLOW_MS",
  50,
);
const ACP_COMMIT_SLOW_MS = envNumber("COCALC_ACP_COMMIT_SLOW_MS", 50);
const ACP_SYNCDB_SAVE_SLOW_MS = envNumber(
  "COCALC_ACP_SYNCDB_SAVE_SLOW_MS",
  100,
);
const ACP_TERMINAL_STORAGE_TIMEOUT_MS = envNumber(
  "COCALC_ACP_TERMINAL_STORAGE_TIMEOUT_MS",
  15_000,
);
const ACP_CHAT_WRITER_DISPOSE_TIMEOUT_MS = envNumber(
  "COCALC_ACP_CHAT_WRITER_DISPOSE_TIMEOUT_MS",
  15_000,
);
const ACP_LOG_PERSIST_SLOW_MS = envNumber(
  "COCALC_ACP_LOG_PERSIST_SLOW_MS",
  150,
);
const ACP_LOG_CHECKPOINT_INTERVAL_MS = envNumber(
  "COCALC_ACP_LOG_CHECKPOINT_INTERVAL_MS",
  30_000,
);
const ACP_LIVE_LOG_PUBLISH_SLOW_MS = envNumber(
  "COCALC_ACP_LIVE_LOG_PUBLISH_SLOW_MS",
  100,
);
const ACP_LIVE_LOG_BATCH_MIN_MS = envNumber(
  "COCALC_ACP_LIVE_LOG_BATCH_MS",
  100,
);
const ACP_LIVE_LOG_BATCH_MAX_MS = envNumber(
  "COCALC_ACP_LIVE_LOG_BATCH_MAX_MS",
  1000,
);
const ACP_LIVE_PREVIEW_BATCH_MAX_MS = Math.max(
  ACP_LIVE_LOG_BATCH_MIN_MS,
  envNumber("COCALC_ACP_LIVE_PREVIEW_BATCH_MAX_MS", 250),
);
const ACP_LIVE_LOG_BATCH_EWMA_ALPHA = envNumber(
  "COCALC_ACP_LIVE_LOG_BATCH_EWMA_ALPHA",
  0.25,
);
const ACP_LIVE_LOG_BATCH_LATENCY_MULTIPLIER = envNumber(
  "COCALC_ACP_LIVE_LOG_BATCH_LATENCY_MULTIPLIER",
  2,
);
const ACP_LIVE_LOG_BATCH_MAX_EVENTS = envNumber(
  "COCALC_ACP_LIVE_LOG_BATCH_MAX_EVENTS",
  128,
);
const ACP_LIVE_PREVIEW_RETRY_MIN_MS = envNumber(
  "COCALC_ACP_LIVE_PREVIEW_RETRY_MIN_MS",
  100,
);
const ACP_LIVE_PREVIEW_RETRY_MAX_MS = envNumber(
  "COCALC_ACP_LIVE_PREVIEW_RETRY_MAX_MS",
  2_000,
);
const ACP_LIVE_LOG_MAX_BYTES = envNumber(
  "COCALC_ACP_LIVE_LOG_MAX_BYTES",
  8 * 1024 * 1024,
);
const ACP_LIVE_LOG_MAX_MSGS = envNumber("COCALC_ACP_LIVE_LOG_MAX_MSGS", 5_000);
// The most that may wait to be published to a live preview while the storage
// service or the connection to it is slow; about this many characters.
const ACP_LIVE_PREVIEW_MAX_WAITING = envNumber(
  "COCALC_ACP_LIVE_PREVIEW_MAX_WAITING",
  1024 * 1024,
);
const ACP_LOG_SAVE_LIMITS: LogSaveLimits = {
  minIntervalMs: ACP_LOG_CHECKPOINT_INTERVAL_MS,
  maxIntervalMs: envNumber(
    "COCALC_ACP_LOG_CHECKPOINT_MAX_INTERVAL_MS",
    10 * 60_000,
  ),
  bytesPerSecond: 32 * 1024,
  slowSaveFactor: 20,
  // Half of what the live stream keeps, so a client that joins from the saved
  // log and the live stream finds no gap between them.
  maxUnsavedBytes: ACP_LIVE_LOG_MAX_BYTES / 2,
  maxUnsavedMessages: ACP_LIVE_LOG_MAX_MSGS / 2,
};
const ACP_PATCHFLOW_COMMIT_TARGET = envNumber(
  "COCALC_ACP_PATCHFLOW_COMMIT_TARGET",
  6,
);
const ACP_PATCHFLOW_COMMIT_CEILING = envNumber(
  "COCALC_ACP_PATCHFLOW_COMMIT_CEILING",
  10,
);
const ACP_TIME_TRAVEL_ENABLED = envBoolean(
  "COCALC_ACP_TIME_TRAVEL_ENABLED",
  false,
);
const ACP_BLOB_MATERIALIZE_SLOW_MS = envNumber(
  "COCALC_ACP_BLOB_MATERIALIZE_SLOW_MS",
  250,
);
const ACP_WORKER_POLL_MS = envNumber("COCALC_ACP_WORKER_POLL_MS", 1000);
const ACP_QUEUE_ADMISSION_RETRY_MS = Math.max(
  250,
  envNumber("COCALC_ACP_QUEUE_ADMISSION_RETRY_MS", 5000),
);
const ACP_WORKER_IDLE_EXIT_MS = envNumber(
  "COCALC_ACP_WORKER_IDLE_EXIT_MS",
  5000,
);
const ACP_INTERRUPT_POLL_MS = envNumber("COCALC_ACP_INTERRUPT_POLL_MS", 250);
const ACP_STEER_POLL_MS = envNumber("COCALC_ACP_STEER_POLL_MS", 250);
const ACP_INTERRUPT_MAX_AGE_MS = envNumber(
  "COCALC_ACP_INTERRUPT_MAX_AGE_MS",
  30_000,
);
const ACP_WORKER_HEARTBEAT_MS = envNumber(
  "COCALC_ACP_WORKER_HEARTBEAT_MS",
  2_000,
);
const ACP_WORKER_HEARTBEAT_FAILURE_EXIT_THRESHOLD = Math.max(
  0,
  envNumber("COCALC_ACP_WORKER_HEARTBEAT_FAILURE_EXIT_THRESHOLD", 0),
);
const ACP_WORKER_DRAIN_QUIESCE_MS = envNumber(
  "COCALC_ACP_WORKER_DRAIN_QUIESCE_MS",
  30_000,
);
const ACP_WORKER_STALE_MS = envNumber("COCALC_ACP_WORKER_STALE_MS", 15_000);
const ACP_ORPHAN_RECOVERY_POLL_MS = envNumber(
  "COCALC_ACP_ORPHAN_RECOVERY_POLL_MS",
  5_000,
);
const ACP_CURRENT_WORKER_TURN_RECOVERY_GRACE_MS = envNumber(
  "COCALC_ACP_CURRENT_WORKER_TURN_RECOVERY_GRACE_MS",
  10_000,
);
const ACP_CURRENT_WORKER_WRITER_STALE_MS = envNumber(
  "COCALC_ACP_CURRENT_WORKER_WRITER_STALE_MS",
  35 * 60_000,
);
const ACP_ORPHAN_TURN_RECOVERY_GRACE_MS = envNumber(
  "COCALC_ACP_ORPHAN_TURN_RECOVERY_GRACE_MS",
  2 * 60_000,
);
const ACP_ORPHAN_TURN_PID_ALIVE_GRACE_MS = envNumber(
  "COCALC_ACP_ORPHAN_TURN_PID_ALIVE_GRACE_MS",
  ACP_ORPHAN_TURN_RECOVERY_GRACE_MS,
);
const ACP_QUIET_WORKER_REPORT_MS = 10 * 60_000;
// What is left after this is for the next poll.
const ACP_ORPHAN_RECOVERY_MAX_MS = 60_000;
// Detached workers establish acp_jobs state slightly before ChatStreamWriter
// creates the matching acp_turns lease. If a worker dies in that narrow
// pre-lease window, the job is left stuck as `running` forever. Only reclaim
// lease-less jobs after a grace window so we do not steal a turn that another
// worker is still legitimately bootstrapping.
const ACP_JOB_WITHOUT_LEASE_RECOVERY_GRACE_MS = envNumber(
  "COCALC_ACP_JOB_WITHOUT_LEASE_RECOVERY_GRACE_MS",
  15_000,
);
const ACP_AUTO_RECOVERY_MAX_AGE_MS = envNumber(
  "COCALC_ACP_AUTO_RECOVERY_MAX_AGE_MS",
  2 * 60 * 60_000,
);
const ACP_TERMINAL_STALE_TURN_RECOVERY_MAX_AGE_MS = envNumber(
  "COCALC_ACP_TERMINAL_STALE_TURN_RECOVERY_MAX_AGE_MS",
  24 * 60 * 60_000,
);
const ACP_TERMINAL_STALE_TURN_RECOVERY_LIMIT = envNumber(
  "COCALC_ACP_TERMINAL_STALE_TURN_RECOVERY_LIMIT",
  200,
);
const ACP_TERMINAL_STALE_TURN_RECOVERY_POLL_MS = envNumber(
  "COCALC_ACP_TERMINAL_STALE_TURN_RECOVERY_POLL_MS",
  30_000,
);
const ACP_AUTO_RECOVERY_MAX_RETRIES = envNumber(
  "COCALC_ACP_AUTO_RECOVERY_MAX_RETRIES",
  2,
);
const ACP_MODEL_CAPACITY_RECOVERY_DELAY_MS = envNumber(
  "COCALC_ACP_MODEL_CAPACITY_RECOVERY_DELAY_MS",
  15 * 60_000,
);
// A turn that hit a usage limit is held, then resumes when the limit resets
// (I4): with a margin after the reset the provider gave, or after this long
// when it gave none. Held again if it is still limited, a few times at most.
const ACP_LIMIT_HOLD_UNKNOWN_RESET_MS = envNumber(
  "COCALC_ACP_LIMIT_HOLD_UNKNOWN_RESET_MS",
  60 * 60_000,
);
const ACP_LIMIT_HOLD_MARGIN_MS = 60_000;
/** A withdrawn message whose chat still shows it queued. */
const ACP_WITHDRAWN_PROJECTION_INTENT = "cocalc-withdrawn-projection";
/** A held agent message resumes at least this long before its report
 * capability expires, so its final report can still be sent. */
const HOLD_REPORT_MARGIN_MS = 60 * 60_000;
const ACP_LIMIT_HOLD_MAX_RETRIES = 4;
const LIMIT_HOLD_NOTICE =
  "**Conversation paused because a usage limit was reached.**";
// A turn whose sign-in failed is held until the account signs in again (the
// host asks the hub when the credential was last updated, about once a
// minute), until a day after it was first held; then it is over (I4c).
const ACP_SIGNIN_HOLD_MS = envNumber(
  "COCALC_ACP_SIGNIN_HOLD_MS",
  24 * 60 * 60_000,
);
const ACP_SIGNIN_HOLD_MAX = 20;
const LIMIT_HOLD_REASON = "usage limit hold";
const SIGNIN_HOLD_REASON = "sign-in hold";
/** Auto went on with another subscription: nothing waits for a sign-in. */
const SIGNIN_MOVE_REASON = "sign-in refused, moved";
/** Then the turn pauses instead of trying every subscription in Auto. */
const ACP_SIGNIN_MAX_MOVES_IN_A_ROW = 2;
const ACP_SIGNIN_MOVES_PAUSE_MS = 10 * 60_000;
const SIGNIN_HOLD_NOTICE =
  "**Conversation paused because the subscription's sign-in needs renewing.** Sign in again and it resumes on its own.";
const ACP_RESOURCE_KILLED_RECOVERY_DELAY_MS = envNumber(
  "COCALC_ACP_RESOURCE_KILLED_RECOVERY_DELAY_MS",
  5 * 60_000,
);
// Not at once: what ended it may still be going on. And spread out: it can have
// ended many agents of a project together.
const ACP_HARNESS_ENDED_RECOVERY_DELAY_MS = 15_000;
const ACP_HARNESS_ENDED_RECOVERY_SPREAD_MS = 45_000;
const HARNESS_DEAD_REASONS = {
  ended: "agent program ended",
  oom: "agent stopped: project out of memory",
  killed: "agent process killed",
} as const;
const WORKER_INTERRUPTED_NOTICE =
  "**Conversation interrupted because the ACP worker stopped unexpectedly.**";
const ACP_RECOVERY_CHAT_SENDER_ID = DEFAULT_AGENT_CHAT_SENDER_ID;
const ACP_RECOVERY_VISIBLE_LABEL = "System recovery";

function interruptedNoticeForRecoveryReason(recoveryReason: string): string {
  const normalized = `${recoveryReason ?? ""}`.trim().toLowerCase();
  if (
    normalized === "backend server restarted" ||
    normalized.includes("server restart")
  ) {
    return RESTART_INTERRUPTED_NOTICE;
  }
  if (
    normalized === "backend lost live codex turn" ||
    normalized.includes("lost live codex turn")
  ) {
    return STALE_TURN_INTERRUPTED_NOTICE;
  }
  return WORKER_INTERRUPTED_NOTICE;
}

function buildRecoveryContinuationContent({
  interruptedNotice,
  recoveryCount,
  delayMs = 0,
  maxRetries = ACP_AUTO_RECOVERY_MAX_RETRIES,
  agentLabel = "Codex",
}: {
  interruptedNotice: string;
  recoveryCount: number;
  delayMs?: number;
  maxRetries?: number;
  agentLabel?: string;
}): string {
  const plain = `${interruptedNotice ?? ""}`.replace(/^\*\*|\*\*$/g, "").trim();
  const session = `this ${agentLabel} session`;
  const timing =
    delayMs > 0
      ? `CoCalc will automatically resume ${session} in about ${formatQueuedDelay(delayMs)}, unless you send another turn first`
      : `CoCalc is automatically resuming ${session}`;
  return `${ACP_RECOVERY_VISIBLE_LABEL}: ${plain} ${timing} (attempt ${recoveryCount}/${maxRetries}).`;
}

type AcpFailureRecoveryDirective = {
  code: CodexAcpRecoveryErrorCode;
  interruptedNotice: string;
  recoveryReason: string;
  delayMs: number;
  maxRetries: number;
  recoveryGuidance?: string;
  agentEnded?: boolean;
  /** See buildRecoveryContinuationPrompt. */
  restarted?: boolean;
};

function failureRecoveryDirective(
  code: string | undefined,
  detail?: string,
): AcpFailureRecoveryDirective | undefined {
  switch (code) {
    case CODEX_ACP_RECOVERY_ERROR_CODE.turnLost:
      return {
        code,
        interruptedNotice: STALE_TURN_INTERRUPTED_NOTICE,
        recoveryReason: "backend lost live Codex turn",
        delayMs: 0,
        maxRetries: ACP_AUTO_RECOVERY_MAX_RETRIES,
      };
    case CODEX_ACP_RECOVERY_ERROR_CODE.appServerExited:
      return {
        code,
        interruptedNotice: APP_SERVER_EXITED_NOTICE,
        recoveryReason: "Codex app-server exited unexpectedly",
        delayMs: 0,
        maxRetries: ACP_AUTO_RECOVERY_MAX_RETRIES,
      };
    case CODEX_ACP_RECOVERY_ERROR_CODE.commandBlocked: {
      const blockedDetail = `${detail ?? ""}`
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 1_000);
      return {
        code,
        interruptedNotice: COMMAND_BLOCKED_NOTICE,
        restarted: false,
        recoveryReason: "Codex command blocked by CoCalc safety policy",
        delayMs: 0,
        maxRetries: Math.min(1, ACP_AUTO_RECOVERY_MAX_RETRIES),
        recoveryGuidance: [
          blockedDetail
            ? `The prior turn ended with this safety denial: ${JSON.stringify(blockedDetail)}`
            : "The prior turn ended because CoCalc rejected a command as unsafe.",
          "Do not repeat the rejected command or an equivalent destructive shell form. Inspect the workspace, then use a safer, narrowly scoped approach that complies with the safety policy.",
        ].join("\n"),
      };
    }
    case CODEX_ACP_RECOVERY_ERROR_CODE.modelCapacity:
      return {
        code,
        interruptedNotice: MODEL_CAPACITY_NOTICE,
        restarted: false,
        recoveryReason: "Codex model capacity retry",
        delayMs: Math.max(1_000, ACP_MODEL_CAPACITY_RECOVERY_DELAY_MS),
        maxRetries: ACP_AUTO_RECOVERY_MAX_RETRIES,
      };
    case CODEX_ACP_RECOVERY_ERROR_CODE.resourceKilled: {
      const killedDetail = `${detail ?? ""}`
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 1_000);
      return {
        code,
        interruptedNotice: RESOURCE_KILLED_NOTICE,
        recoveryReason: "Codex process killed by resource pressure",
        delayMs: Math.max(1_000, ACP_RESOURCE_KILLED_RECOVERY_DELAY_MS),
        maxRetries: ACP_AUTO_RECOVERY_MAX_RETRIES,
        recoveryGuidance: [
          killedDetail
            ? `The prior process ended with: ${JSON.stringify(killedDetail)}`
            : "The prior Codex process was killed, likely by memory pressure.",
          "Before repeating a memory-intensive build or command, inspect current workspace and memory state. Reuse completed work and reduce concurrency or memory use where practical.",
        ].join("\n"),
      };
    }
    case CODEX_ACP_RECOVERY_ERROR_CODE.harnessKilled: {
      const { agent, oom, ended } = parseHarnessKilledDetail(detail);
      if (ended)
        return {
          code,
          interruptedNotice: `**${agent} was cut off: its program ended. CoCalc had received no Stop.**`,
          recoveryReason: HARNESS_DEAD_REASONS.ended,
          delayMs:
            ACP_HARNESS_ENDED_RECOVERY_DELAY_MS +
            Math.floor(Math.random() * ACP_HARNESS_ENDED_RECOVERY_SPREAD_MS),
          maxRetries: Math.min(
            HARNESS_KILLED_MAX_RECOVERIES,
            ACP_AUTO_RECOVERY_MAX_RETRIES,
          ),
          agentEnded: true,
        };
      return {
        code,
        interruptedNotice: oom
          ? `**${agent} was stopped because this project ran out of memory.**`
          : `**${agent}'s process was killed unexpectedly.**`,
        recoveryReason: oom
          ? HARNESS_DEAD_REASONS.oom
          : HARNESS_DEAD_REASONS.killed,
        delayMs: Math.max(1_000, ACP_RESOURCE_KILLED_RECOVERY_DELAY_MS),
        maxRetries: Math.min(
          HARNESS_KILLED_MAX_RECOVERIES,
          ACP_AUTO_RECOVERY_MAX_RETRIES,
        ),
        recoveryGuidance: oom
          ? "The previous turn was stopped because the project ran out of memory, most likely from a memory-heavy command you were running (for example test suites with many parallel workers). Check what completed and whether any of its processes are still running before continuing. Run memory-heavy commands one at a time and limit their parallelism (for example jest --maxWorkers=2, or --runInBand for one heavy suite); never start one while another is still running."
          : "The previous turn's agent process was killed unexpectedly (SIGKILL). Check what completed before continuing. If you were running memory-heavy commands, run them one at a time with limited parallelism.",
      };
    }
    default:
      return undefined;
  }
}

/** When a turn that waits to go on, after its agent's program died, does so. */
function deadAgentResumeAt(job: AcpJobRow | undefined): number | null {
  return job?.state === "queued" &&
    job.recovery_parent_op_id &&
    (Object.values(HARNESS_DEAD_REASONS) as string[]).includes(
      job.recovery_reason ?? "",
    )
    ? (job.available_at ?? null)
    : null;
}

// A harness turn whose agent was killed is resumed at most this many times
// in a row, so a turn that keeps exhausting memory does not loop.
const HARNESS_KILLED_MAX_RECOVERIES = 1;

function harnessKilledDetail(
  agent: string,
  oom: boolean,
  ended: boolean,
): string {
  return JSON.stringify({ agent, oom, ...(ended ? { ended } : {}) });
}

function parseHarnessKilledDetail(detail?: string): {
  agent: string;
  oom: boolean;
  ended: boolean;
} {
  try {
    const parsed = JSON.parse(detail ?? "");
    return {
      agent:
        parsed?.agent === "Claude" || parsed?.agent === "The agent"
          ? parsed.agent
          : "The agent",
      oom: parsed?.oom === true,
      ended: parsed?.ended === true && parsed?.oom !== true,
    };
  } catch {
    return { agent: "The agent", oom: false, ended: false };
  }
}

// When a harness turn failed because its agent was killed or ended: an explanation
// for the chat, and the recovery detail. A memory kill is recognized from the
// project's OOM counter even if the harness itself died without reporting it.
async function harnessKilledFailure({
  err,
  projectId,
  memoryBefore,
  agent,
  resumable,
  readMemory = readProjectMemoryEvents,
}: {
  err: unknown;
  projectId: string;
  memoryBefore: ProjectMemoryEvents;
  agent: string;
  resumable: boolean;
  readMemory?: (projectId: string) => Promise<ProjectMemoryEvents>;
}): Promise<{ message: string; detail: string } | undefined> {
  const memoryAfter = await readMemory(projectId);
  const oom = oomKilledBetween(memoryBefore, memoryAfter);
  // Its program ended in an orderly way (e.g. SIGTERM), and nobody asked.
  const ended = !oom && (err as { ended?: unknown })?.ended === true;
  if (!oom && !ended && (err as { killed?: unknown })?.killed !== true) return;
  const diagnostic =
    `${(err as Error)?.message ?? ""}`.match(
      /\[Diagnostic ID: [^\]]+\]/,
    )?.[0] ?? "";
  const limit = formatMemoryLimit(
    memoryAfter.limitBytes ?? memoryBefore.limitBytes,
  );
  const next = resumable
    ? "CoCalc will try to resume it automatically."
    : ended
      ? "It was already resumed automatically once, so it was not resumed again. Send a message to continue."
      : "It was already resumed automatically once, so it was not resumed again. Check what is using memory before trying again.";
  const message = oom
    ? `${agent} was stopped because this project ran out of memory${limit ? ` (its limit is ${limit})` : ""}, most likely from a memory-heavy command it was running. ${next}`
    : ended
      ? `${agent} was cut off: its program ended while it was working. CoCalc had received no Stop. ${next}`
      : `${agent}'s process was killed unexpectedly (SIGKILL). ${next}`;
  return {
    message: diagnostic ? `${message} ${diagnostic}` : message,
    detail: harnessKilledDetail(agent, oom, ended),
  };
}

function shouldAutoResumeRecoveredTurn({
  turn,
  job,
  now = Date.now(),
  maxRetries = ACP_AUTO_RECOVERY_MAX_RETRIES,
}: {
  turn: {
    started_at?: number | null;
    heartbeat_at?: number | null;
    message_date?: string | null;
  };
  job?: Pick<AcpJobRow, "recovery_count"> | null;
  now?: number;
  maxRetries?: number;
}): { ok: boolean; reason?: "expired" | "max_retries" } {
  const recoveryCount = Math.max(
    0,
    Math.floor(Number(job?.recovery_count ?? 0)) || 0,
  );
  if (recoveryCount >= maxRetries) {
    return { ok: false, reason: "max_retries" };
  }
  const heartbeatAt = Number(turn.heartbeat_at ?? 0);
  const startedAt = Number(turn.started_at ?? 0);
  const messageAt = Date.parse(`${turn.message_date ?? ""}`);
  const lastKnownAt = Math.max(
    Number.isFinite(heartbeatAt) ? heartbeatAt : 0,
    Number.isFinite(startedAt) ? startedAt : 0,
    Number.isFinite(messageAt) ? messageAt : 0,
  );
  if (lastKnownAt > 0 && now - lastKnownAt > ACP_AUTO_RECOVERY_MAX_AGE_MS) {
    return { ok: false, reason: "expired" };
  }
  return { ok: true };
}

type DetachedWorkerContext = {
  worker_id: string;
  host_id: string;
  bundle_version: string;
  bundle_path: string;
  state: AcpWorkerState;
  started_at?: number;
  last_heartbeat_at?: number;
  last_seen_running_jobs?: number;
  last_queue_progress_at?: number;
  exit_requested_at?: number | null;
  stop_reason?: string | null;
};

let currentDetachedWorkerContext: DetachedWorkerContext | null = null;

function noteDetachedWorkerQueueProgress(): void {
  const context = currentDetachedWorkerContext;
  if (!context) return;
  const now = Date.now();
  context.last_queue_progress_at = now;
  heartbeatAcpWorker({
    worker_id: context.worker_id,
    pid: process.pid,
    state: context.state,
    last_seen_running_jobs: countRunningAcpJobsForWorker(context.worker_id),
    last_queue_progress_at: now,
  });
}

function noteDetachedWorkerExecutionSettled(op_id?: string): void {
  try {
    noteDetachedWorkerQueueProgress();
  } catch (err) {
    // Queue bookkeeping must not change the result of a completed ACP turn.
    logger.warn("failed recording settled ACP execution queue progress", {
      op_id,
      err,
    });
  }
}

function noteDetachedWorkerQueuePoll({
  context = currentDetachedWorkerContext,
  now = Date.now(),
}: {
  context?: DetachedWorkerContext | null;
  now?: number;
} = {}): void {
  if (!context) return;
  context.last_queue_progress_at = now;
}

function liteUseDetachedAcpWorker(): boolean {
  const value = `${process.env.COCALC_LITE_ACP_DETACHED_WORKER ?? ""}`
    .trim()
    .toLowerCase();
  return !["0", "false", "no", "off"].includes(value);
}

function projectHostWorkerContextFromEnv(): DetachedWorkerContext | null {
  if (`${process.env.COCALC_PROJECT_HOST_ACP_WORKER ?? ""}`.trim() !== "1") {
    return null;
  }
  const host_id =
    `${process.env.PROJECT_HOST_ID ?? process.env.COCALC_PROJECT_HOST_ID ?? ""}`.trim();
  const bundle_version =
    `${process.env.COCALC_PROJECT_HOST_ACP_WORKER_BUNDLE_VERSION ?? process.env.COCALC_PROJECT_HOST_VERSION ?? ""}`.trim();
  const bundle_path =
    `${process.env.COCALC_PROJECT_HOST_ACP_WORKER_BUNDLE_PATH ?? ""}`.trim();
  const requestedState =
    `${process.env.COCALC_PROJECT_HOST_ACP_WORKER_STATE ?? ""}`.trim() ===
    "draining"
      ? "draining"
      : "active";
  if (!host_id || !bundle_version || !bundle_path) {
    logger.warn("project-host ACP worker environment is incomplete", {
      host_id,
      bundle_version,
      bundle_path,
    });
    return null;
  }
  return {
    worker_id: ACP_INSTANCE_ID,
    host_id,
    bundle_version,
    bundle_path,
    state: requestedState,
    started_at: 0,
    last_heartbeat_at: 0,
    last_seen_running_jobs: 0,
    last_queue_progress_at: 0,
    exit_requested_at: requestedState === "draining" ? Date.now() : null,
    stop_reason: null,
  };
}

function detachedWorkerCanClaimQueuedJob(
  job: AcpJobRow,
  context = currentDetachedWorkerContext,
): boolean {
  if (!context) return true;
  const preferredWorkerId = `${job.worker_id ?? ""}`.trim();
  if (preferredWorkerId && preferredWorkerId !== context.worker_id) {
    return false;
  }
  return (
    context.state !== "draining" || preferredWorkerId === context.worker_id
  );
}

function acpThreadHasRunningJob({
  project_id,
  path,
  thread_id,
}: {
  project_id: string;
  path: string;
  thread_id: string;
}): boolean {
  return hasRunningAcpJobForThread({ project_id, path, thread_id });
}

function liveWorkerOwnerIds(host_id: string): Set<string> {
  const live = new Set(
    listLiveAcpWorkers({
      host_id,
      stale_after_ms: ACP_WORKER_STALE_MS,
    })
      // (a worker can be lost right after a sign of life)
      .filter(
        (row) =>
          row.pid == null ||
          workerProcessState({
            ...row,
            last_sign_at: row.last_heartbeat_at,
          }) !== "gone",
      )
      .map((row) => row.worker_id),
  );
  for (const row of listAcpWorkers({
    host_id,
    states: ["active", "draining"],
  })) {
    if (live.has(row.worker_id)) continue;
    if (
      workerRowStillLikelyOwnsTurns({
        worker_id: row.worker_id,
        pid: row.pid ?? undefined,
        pid_start_time_ticks: row.pid_start_time_ticks,
        heartbeat_at: row.last_heartbeat_at,
      })
    ) {
      live.add(row.worker_id);
    }
  }
  return live;
}

function recoveryReferenceAt({
  heartbeat_at,
  started_at,
}: {
  heartbeat_at?: number | null;
  started_at?: number | null;
}): number {
  const heartbeatAt = Number(heartbeat_at ?? 0);
  if (Number.isFinite(heartbeatAt) && heartbeatAt > 0) {
    return heartbeatAt;
  }
  const startedAt = Number(started_at ?? 0);
  if (Number.isFinite(startedAt) && startedAt > 0) {
    return startedAt;
  }
  return 0;
}

function workerRowStillLikelyOwnsTurns({
  worker_id,
  pid,
  pid_start_time_ticks,
  heartbeat_at,
}: {
  worker_id: string;
  pid?: number | null;
  pid_start_time_ticks?: string | null;
  heartbeat_at?: number | null;
}): boolean {
  const now = Date.now();
  const referenceAt = recoveryReferenceAt({
    heartbeat_at,
  });
  if (
    referenceAt > 0 &&
    now - referenceAt < ACP_ORPHAN_TURN_PID_ALIVE_GRACE_MS &&
    workerProcessState({
      pid,
      pid_start_time_ticks,
      last_sign_at: referenceAt,
    }) !== "gone"
  ) {
    logStaleWorkerTreatedAsLive(logger, {
      worker_id,
      pid,
      age_ms: now - referenceAt,
      grace_ms: ACP_ORPHAN_TURN_PID_ALIVE_GRACE_MS,
    });
    return true;
  }
  return false;
}

function preferredWorkerForRetainedSession(
  project_id: string,
  session_id?: string | null,
): string | undefined {
  const projectId = `${project_id ?? ""}`.trim();
  const sessionId = `${session_id ?? ""}`.trim();
  if (!projectId || !sessionId) return;
  const owner = getAcpRuntimeOwner({
    project_id: projectId,
    session_id: sessionId,
  });
  if (!owner) return;
  const worker = getAcpWorker(owner.worker_id);
  const currentHostId = currentDetachedWorkerContext?.host_id;
  const live =
    worker != null &&
    worker.state !== "stopped" &&
    (!currentHostId || worker.host_id === currentHostId) &&
    (Date.now() - worker.last_heartbeat_at < ACP_WORKER_STALE_MS ||
      workerRowStillLikelyOwnsTurns({
        worker_id: worker.worker_id,
        pid: worker.pid,
        pid_start_time_ticks: worker.pid_start_time_ticks,
        heartbeat_at: worker.last_heartbeat_at,
      }));
  if (live) return owner.worker_id;
  releaseAcpRuntimeOwner({
    project_id: projectId,
    session_id: sessionId,
    worker_id: owner.worker_id,
  });
  return;
}

function releaseStaleQueuedJobAffinity(job: AcpJobRow): AcpJobRow {
  const preferredWorkerId = `${job.worker_id ?? ""}`.trim();
  if (!preferredWorkerId) return job;
  const worker = getAcpWorker(preferredWorkerId);
  const live =
    worker != null &&
    worker.state !== "stopped" &&
    (Date.now() - worker.last_heartbeat_at < ACP_WORKER_STALE_MS ||
      workerRowStillLikelyOwnsTurns({
        worker_id: worker.worker_id,
        pid: worker.pid,
        pid_start_time_ticks: worker.pid_start_time_ticks,
        heartbeat_at: worker.last_heartbeat_at,
      }));
  if (live) return job;
  clearQueuedAcpJobWorkerAffinity({
    op_id: job.op_id,
    worker_id: preferredWorkerId,
  });
  return { ...job, worker_id: null, worker_bundle_version: null };
}

function nextQueuedAcpJobForThread({
  project_id,
  path,
  thread_id,
}: {
  project_id: string;
  path: string;
  thread_id: string;
}): AcpJobRow | undefined {
  const listed = listQueuedAcpJobsForThread({
    project_id,
    path,
    thread_id,
  }).find(
    (job) => job.available_at == null || Number(job.available_at) <= Date.now(),
  );
  return listed ? releaseStaleQueuedJobAffinity(listed) : undefined;
}

function lastSignOfTurn(
  turn: Pick<AcpTurnLeaseRow, "heartbeat_at" | "started_at">,
  worker?: AcpWorkerRow,
): number {
  return Math.max(
    Number(worker?.last_heartbeat_at ?? 0),
    Number(turn.heartbeat_at ?? 0),
    Number(turn.started_at ?? 0),
  );
}

// Turns that were reported by turnMayStillBeRunning, so that each is only once.
const reportedQuietTurns = new Set<string>();

/** Whether a turn mustn't be ended, since its worker may still be running it.
 * If the worker's own process is certainly there, that is so however long ago
 * its last sign of life was: it can be frozen, e.g. by its disk, and go on. */
function turnMayStillBeRunning(turn: AcpTurnLeaseRow): boolean {
  const worker = getAcpWorker(`${turn.owner_instance_id ?? ""}`.trim());
  const last_sign_at = lastSignOfTurn(turn, worker);
  if (
    worker == null ||
    worker.state === "stopped" ||
    workerProcessState({ ...worker, last_sign_at }) !== "same"
  ) {
    return turnStillLikelyOwnedByLiveWorker(turn);
  }
  const quiet_ms = Date.now() - last_sign_at;
  const key = `${worker.worker_id}\0${acpTurnLeaseKey(turn)}`;
  if (quiet_ms > ACP_QUIET_WORKER_REPORT_MS && !reportedQuietTurns.has(key)) {
    reportedQuietTurns.add(key);
    logger.warn("ACP turn left running: its worker is quiet, but there", {
      project_id: turn.project_id,
      path: turn.path,
      message_id: turn.message_id,
      worker_id: worker.worker_id,
      pid: worker.pid,
      quiet_ms,
    });
  }
  return true;
}

function turnStillLikelyOwnedByLiveWorker(
  turn: Pick<
    AcpTurnLeaseRow,
    "owner_instance_id" | "pid" | "heartbeat_at" | "started_at"
  >,
): boolean {
  const workerId = `${turn.owner_instance_id ?? ""}`.trim();
  const worker = getAcpWorker(workerId);
  if (
    workerRowStillLikelyOwnsTurns({
      worker_id: workerId || "unknown-worker",
      pid: worker?.pid ?? turn.pid,
      pid_start_time_ticks: worker?.pid_start_time_ticks,
      heartbeat_at: lastSignOfTurn(turn, worker),
    })
  ) {
    return true;
  }
  return false;
}

function attentionResponderStillLive(
  record: AcpAttentionStoredRecord,
): boolean {
  const messageDate = `${record.chat?.message_date ?? ""}`.trim();
  if (!messageDate) return false;
  const lease = getAcpTurnLease({
    project_id: record.project_id,
    path: record.path,
    message_date: messageDate,
  });
  return lease?.state === "running" && turnStillLikelyOwnedByLiveWorker(lease);
}

function reconcileOrphanedAcpSyncAttention(client: ConatClient): void {
  for (const record of markAllPendingAcpSyncAttentionStale(
    "The agent attention responder was lost when its ACP runtime stopped",
    { preserve: attentionResponderStillLive },
  )) {
    void publishStoredAttentionNoticeBestEffort({ client, record });
  }
}

function jobStillLikelyOwnedByLiveWorker({
  worker_id,
  started_at,
}: {
  worker_id?: string | null;
  started_at?: number | null;
}): boolean {
  const workerId = `${worker_id ?? ""}`.trim();
  if (!workerId) return false;
  const worker = getAcpWorker(workerId);
  if (!worker) return false;
  return workerRowStillLikelyOwnsTurns({
    worker_id: workerId,
    pid: worker.pid,
    pid_start_time_ticks: worker.pid_start_time_ticks,
    heartbeat_at: Math.max(
      Number(worker.last_heartbeat_at ?? 0),
      Number(started_at ?? 0),
    ),
  });
}

function envNumber(name: string, fallback: number): number {
  const value = `${process.env[name] ?? ""}`.trim();
  if (!value) return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function envBoolean(name: string, fallback: boolean): boolean {
  const value = `${process.env[name] ?? ""}`.trim().toLowerCase();
  if (!value) return fallback;
  if (["1", "true", "yes", "on"].includes(value)) return true;
  if (["0", "false", "no", "off"].includes(value)) return false;
  return fallback;
}

function roundMs(value: number): number {
  return Math.round(value * 10) / 10;
}

function appendInterruptedNoticeToContent(
  content: string | undefined,
  interruptedText: string | undefined,
): string | undefined {
  const base = `${content ?? ""}`.trim();
  const suffix = `${interruptedText ?? INTERRUPT_STATUS_TEXT}`.trim();
  if (!base) return suffix || undefined;
  if (!suffix || base.includes(suffix)) return base;
  return `${base}\n\n${suffix}`;
}

function formatQueuedDelay(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remain = seconds % 60;
  return remain > 0 ? `${minutes}m ${remain}s` : `${minutes}m`;
}

type AcpMockRule = {
  name?: string;
  match?: string;
  flags?: string;
  includes?: string;
  response?: string;
  thinking?: string;
  message?: string;
  delayMs?: number;
  usage?: AcpStreamUsage;
  threadId?: string;
};

type AcpMockScript = {
  defaultResponse: string;
  defaultThinking?: string;
  defaultMessage?: string;
  defaultDelayMs: number;
  rules: AcpMockRule[];
};

type ChatIntegrityCounters = ReturnType<
  typeof computeChatIntegrityReport
>["counters"];

type ChatIntegritySnapshot = {
  counters?: ChatIntegrityCounters;
  computedAtMs: number;
  durationMs: number;
  rowCount: number;
  dirty: boolean;
  dirtySinceMs: number;
  recomputeCount: number;
  lastReason?: string;
  lastError?: string;
};

const DEFAULT_ACP_MOCK_SCRIPT: AcpMockScript = {
  defaultResponse: "ACP Mock: deterministic response.",
  defaultThinking: "Mock agent analyzing request...",
  defaultMessage: "Mock agent composing answer...",
  defaultDelayMs: 50,
  rules: [],
};

const chatWritersByChatKey = new Map<string, ChatStreamWriter>();
const chatWritersByThreadId = new Map<string, ChatStreamWriter>();
let acpFinalizeMismatchCount = 0;
let acpFinalizeRecoveredAfterRetryCount = 0;
let acpLookupByMessageIdScans = 0;
let acpLookupByMessageIdHits = 0;
let acpLookupByMessageIdMisses = 0;
let acpLookupByMessageIdRowsScanned = 0;
let acpLookupByMessageIdRowsScannedMax = 0;
let acpLookupByMessageIdLargeScanWarnings = 0;
let acpLookupByMessageIdIndexHits = 0;
let acpLookupByMessageIdIndexMisses = 0;
const chatOffloadRotateAt = new Map<string, number>();

function syncdbRowsMatching(
  syncdb: SyncDB,
  where: Record<string, unknown>,
): Record<string, unknown>[] {
  const source =
    typeof (syncdb as any)?.get === "function"
      ? ((syncdb as any).get(where) ?? (syncdb as any).get())
      : [];
  const rows = Array.isArray(source)
    ? source
    : typeof source?.toJS === "function"
      ? source.toJS()
      : [];
  if (!Array.isArray(rows)) return [];
  return rows.filter((row) =>
    Object.entries(where).every(
      ([key, value]) => (row as any)?.[key] === value,
    ),
  ) as Record<string, unknown>[];
}

function hubThreadContext(syncdb: SyncDB, threadId: string): ThreadContext {
  return threadContext(
    preferredThreadConfigRow(syncdb, threadId),
    syncdbRowsMatching(syncdb, { event: "chat", thread_id: threadId }),
  );
}

// How the session a request carries relates to the thread's context:
// - current: chosen in it;
// - stale: chosen before a later clear, so that session is gone. So is any
//   unstamped request (older clients, server-built requests): when it chose
//   its session is unknown, however recent the message;
// - ahead: the sender saw a later clear than this hub has synced, so the
//   request's session is already the fresh one.
// Generations are ordered by their clear time. `generation` is the one a turn
// for this request runs in.
type ContextStanding = {
  standing: "current" | "stale" | "ahead";
  generation: string;
};

function requestContextStanding(
  request: AcpRequest,
  context: ThreadContext,
): ContextStanding {
  const stamped = request.chat?.context_generation;
  if (typeof stamped === "string" && stamped === context.generation)
    return { standing: "current", generation: stamped };
  if (typeof stamped === "string" && stamped) {
    const clearedAt = Date.parse(`${request.chat?.context_cleared_at ?? ""}`);
    if (clearedAt > context.clearedAtMs)
      return { standing: "ahead", generation: stamped };
  }
  // Never cleared (as far as this hub knows): no session can predate a clear.
  if (!context.generation) return { standing: "current", generation: "" };
  return { standing: "stale", generation: context.generation };
}

function queuedContextStanding(syncdb: SyncDB, request: AcpRequest) {
  const values = syncdb.get();
  const rows: any[] = Array.isArray(values) ? values : (values?.toJS?.() ?? []);
  const threadId = `${request.chat?.thread_id ?? ""}`;
  const thread = preferredThreadConfigRecord(rows, threadId);
  const threadRows = rows.filter(
    (row) => row?.event === "chat" && row.thread_id === threadId,
  );
  const context = threadContext(thread, threadRows);
  return {
    rows,
    thread,
    context,
    ...requestContextStanding(request, context),
  };
}

function preferredThreadConfigRow(
  syncdb: SyncDB,
  threadId: string,
): Record<string, unknown> | undefined {
  const rows = syncdbRowsMatching(syncdb, {
    event: THREAD_CONFIG_EVENT,
    thread_id: threadId,
  });
  if (rows.length === 0) {
    const single = (syncdb as any)?.get_one?.({
      event: THREAD_CONFIG_EVENT,
      thread_id: threadId,
    });
    if (single != null) {
      return typeof single?.toJS === "function" ? single.toJS() : single;
    }
    return undefined;
  }
  let best: Record<string, unknown> | undefined;
  let bestRank = Number.NEGATIVE_INFINITY;
  for (const row of rows) {
    const rank = threadConfigRowRank(row, threadId);
    if (best == null || rank > bestRank) {
      best = row;
      bestRank = rank;
    }
  }
  return best;
}

function preferredThreadStateRow(
  syncdb: SyncDB,
  threadId: string,
): Record<string, unknown> | undefined {
  const canonical = threadStateRecordKey(threadId);
  const direct = (syncdb as any)?.get_one?.(canonical);
  if (direct != null) {
    return typeof direct?.toJS === "function" ? direct.toJS() : direct;
  }
  const rows = syncdbRowsMatching(syncdb, {
    event: THREAD_STATE_EVENT,
    thread_id: threadId,
  });
  if (rows.length === 0) return undefined;
  return rows.slice().sort((a, b) => {
    const aUpdated = Date.parse(
      `${syncdbField<string>(a, "updated_at") ?? ""}`,
    );
    const bUpdated = Date.parse(
      `${syncdbField<string>(b, "updated_at") ?? ""}`,
    );
    return (
      (Number.isFinite(bUpdated) ? bUpdated : 0) -
      (Number.isFinite(aUpdated) ? aUpdated : 0)
    );
  })[0];
}

function replaceThreadScopedRow(
  syncdb: SyncDB,
  event: "chat-thread-config" | "chat-thread-state",
  threadId: string,
  row: any,
): void {
  (syncdb as any)?.delete?.({
    event,
    thread_id: threadId,
  });
  syncdb.set(row);
}

function threadConfigMetadataPatch(opts: {
  thread_id: string;
  updated_by: string;
  updated_at?: string;
}): Record<string, unknown> {
  const key = threadConfigRecordKey(opts.thread_id);
  return {
    event: key.event,
    sender_id: key.sender_id,
    date: key.date,
    thread_id: key.thread_id,
    updated_at: opts.updated_at ?? new Date().toISOString(),
    updated_by: opts.updated_by,
    schema_version: THREAD_STATE_SCHEMA_VERSION,
  };
}

async function maybeAutoRotateChatStore({
  client,
  chatPath,
  chatKey,
  projectId,
  chatPathKey,
}: {
  client: ConatClient;
  chatPath?: string;
  chatKey: string;
  projectId: string;
  chatPathKey: string;
}): Promise<void> {
  if (!CHAT_OFFLOAD_AUTOROTATE_ENABLED) return;
  if (!chatPath || !path.isAbsolute(chatPath)) return;
  // Idleness is determined by live ACP leases, not stale historical
  // generating flags embedded in old chat rows.
  const runningSameChat = listRunningAcpTurnLeases().filter(
    (x) =>
      x.project_id === projectId &&
      x.path === chatPathKey &&
      x.state === "running",
  ).length;
  if (runningSameChat > 0) {
    logger.debug("chat offload autorotate skipped", {
      chatKey,
      chatPath,
      reason: `chat has ${runningSameChat} running ACP leases`,
    });
    return;
  }
  const now = Date.now();
  const last = chatOffloadRotateAt.get(chatPath) ?? 0;
  if (now - last < CHAT_OFFLOAD_AUTOROTATE_COOLDOWN_MS) return;
  chatOffloadRotateAt.set(chatPath, now);
  try {
    const result = await rotateChatStore({
      chat_path: chatPath,
      keep_recent_messages: CHAT_OFFLOAD_AUTOROTATE_KEEP_MESSAGES,
      max_head_bytes: CHAT_OFFLOAD_AUTOROTATE_MAX_BYTES,
      max_head_messages: CHAT_OFFLOAD_AUTOROTATE_MAX_MESSAGES,
      // We already gate idleness using live ACP leases above; this avoids
      // stale legacy generating=true rows blocking rotation forever.
      require_idle: false,
      force: false,
      apply_head_changes: (context) =>
        applyRotatedChatHeadViaSyncDB({
          client,
          project_id: projectId,
          path: chatPathKey,
          context,
        }),
    });
    if (result.rotated) {
      logger.info("chat offload autorotate completed", {
        chatKey,
        chatPath,
        segment_id: result.segment_id,
        archived_rows: result.archived_rows,
        head_bytes_before: result.head_bytes_before,
        head_bytes_after: result.head_bytes_after,
        rewrite_warning: result.rewrite_warning,
      });
    } else if (result.reason && result.reason !== "thresholds not exceeded") {
      logger.debug("chat offload autorotate skipped", {
        chatKey,
        chatPath,
        reason: result.reason,
      });
    }
  } catch (err) {
    logger.warn("chat offload autorotate failed", {
      chatKey,
      chatPath,
      err: `${err}`,
    });
  }
}

async function applyRotatedChatHeadViaSyncDB({
  client,
  project_id,
  path,
  context,
}: {
  client: ConatClient;
  project_id: string;
  path: string;
  context: RotateChatStoreApplyHeadChangesContext;
}): Promise<{ applied: boolean; status: "done"; warning?: string }> {
  await withChatSyncDB({
    client,
    project_id,
    path,
    fn: async (syncdb) => {
      for (const change of context.delete_changes) {
        syncdb.delete(change.where);
      }
      for (const row of context.upsert_rows) {
        syncdb.set(row);
      }
      syncdb.commit();
      await syncdb.save();
    },
  });
  return { applied: true, status: "done" };
}

function safeJsonParse(value: string): any | undefined {
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function parseDelayMs(value: unknown, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(60_000, Math.round(n)));
}

function normalizeMockScript(raw: any): AcpMockScript {
  const base = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const rulesRaw = Array.isArray(base.rules) ? base.rules : [];
  const rules: AcpMockRule[] = [];
  for (const item of rulesRaw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rule: AcpMockRule = {
      name:
        typeof item.name === "string" && item.name.trim().length > 0
          ? item.name.trim()
          : undefined,
      match:
        typeof item.match === "string" && item.match.trim().length > 0
          ? item.match.trim()
          : undefined,
      flags:
        typeof item.flags === "string" && item.flags.trim().length > 0
          ? item.flags.trim()
          : undefined,
      includes:
        typeof item.includes === "string" && item.includes.trim().length > 0
          ? item.includes.trim()
          : undefined,
      response:
        typeof item.response === "string" && item.response.length > 0
          ? item.response
          : undefined,
      thinking:
        typeof item.thinking === "string" && item.thinking.length > 0
          ? item.thinking
          : undefined,
      message:
        typeof item.message === "string" && item.message.length > 0
          ? item.message
          : undefined,
      delayMs: parseDelayMs(
        item.delayMs,
        DEFAULT_ACP_MOCK_SCRIPT.defaultDelayMs,
      ),
      threadId:
        typeof item.threadId === "string" && item.threadId.trim().length > 0
          ? item.threadId.trim()
          : undefined,
      usage:
        item.usage &&
        typeof item.usage === "object" &&
        !Array.isArray(item.usage)
          ? (item.usage as AcpStreamUsage)
          : undefined,
    };
    rules.push(rule);
  }
  return {
    defaultResponse:
      typeof base.defaultResponse === "string" &&
      base.defaultResponse.length > 0
        ? base.defaultResponse
        : DEFAULT_ACP_MOCK_SCRIPT.defaultResponse,
    defaultThinking:
      typeof base.defaultThinking === "string" &&
      base.defaultThinking.length > 0
        ? base.defaultThinking
        : DEFAULT_ACP_MOCK_SCRIPT.defaultThinking,
    defaultMessage:
      typeof base.defaultMessage === "string" && base.defaultMessage.length > 0
        ? base.defaultMessage
        : DEFAULT_ACP_MOCK_SCRIPT.defaultMessage,
    defaultDelayMs: parseDelayMs(
      base.defaultDelayMs,
      DEFAULT_ACP_MOCK_SCRIPT.defaultDelayMs,
    ),
    rules,
  };
}

async function loadAcpMockScript(): Promise<AcpMockScript> {
  if (cachedMockScriptPromise) return await cachedMockScriptPromise;
  cachedMockScriptPromise = (async () => {
    const inlineRaw = `${process.env.COCALC_ACP_MOCK_SCRIPT ?? ""}`.trim();
    if (inlineRaw) {
      const parsed = safeJsonParse(inlineRaw);
      if (parsed) {
        logger.info("acp mock mode: using inline script");
        return normalizeMockScript(parsed);
      }
      logger.warn("acp mock mode: invalid inline script JSON; using defaults");
      return DEFAULT_ACP_MOCK_SCRIPT;
    }
    const file = `${process.env.COCALC_ACP_MOCK_FILE ?? ""}`.trim();
    if (!file) {
      logger.info("acp mock mode: using default script");
      return DEFAULT_ACP_MOCK_SCRIPT;
    }
    try {
      const raw = await fs.readFile(file, "utf8");
      const parsed = safeJsonParse(raw);
      if (parsed) {
        logger.info("acp mock mode: loaded script from file", { file });
        return normalizeMockScript(parsed);
      }
      logger.warn(
        "acp mock mode: invalid JSON in script file; using defaults",
        {
          file,
        },
      );
      return DEFAULT_ACP_MOCK_SCRIPT;
    } catch (err) {
      logger.warn("acp mock mode: failed reading script file; using defaults", {
        file,
        err: `${err}`,
      });
      return DEFAULT_ACP_MOCK_SCRIPT;
    }
  })();
  return await cachedMockScriptPromise;
}

function renderMockTemplate(template: string, prompt: string): string {
  return template
    .replaceAll("{{prompt}}", prompt)
    .replaceAll("{{prompt_json}}", JSON.stringify(prompt));
}

function ruleMatchesPrompt(rule: AcpMockRule, prompt: string): boolean {
  if (rule.match) {
    try {
      const re = new RegExp(rule.match, rule.flags ?? "i");
      return re.test(prompt);
    } catch {
      return false;
    }
  }
  if (rule.includes) {
    return prompt.toLowerCase().includes(rule.includes.toLowerCase());
  }
  return false;
}

function chooseMockRule(
  script: AcpMockScript,
  prompt: string,
): AcpMockRule | undefined {
  for (const rule of script.rules) {
    if (ruleMatchesPrompt(rule, prompt)) return rule;
  }
  return;
}

class MockAgent implements AcpAgent {
  constructor(private readonly script: AcpMockScript) {}

  async evaluate({
    prompt,
    session_id,
    stream,
  }: AcpEvaluateRequest): Promise<void> {
    const rule = chooseMockRule(this.script, prompt);
    const thinking = rule?.thinking ?? this.script.defaultThinking;
    const message = rule?.message ?? this.script.defaultMessage;
    const responseTemplate = rule?.response ?? this.script.defaultResponse;
    const response = renderMockTemplate(responseTemplate, prompt);
    const delayMs = parseDelayMs(rule?.delayMs, this.script.defaultDelayMs);
    if (thinking) {
      await stream({
        type: "event",
        event: { type: "thinking", text: thinking },
      });
    }
    if (delayMs > 0) {
      await sleep(delayMs);
    }
    if (message) {
      await stream({
        type: "event",
        event: { type: "message", text: message },
      });
    }
    if (delayMs > 0) {
      await sleep(delayMs);
    }
    await stream({
      type: "summary",
      finalResponse: response,
      usage: rule?.usage ?? {
        input_tokens: prompt.length,
        output_tokens: response.length,
      },
      threadId: rule?.threadId ?? session_id ?? randomUUID(),
    });
  }
}

// For a line in the log: cheap to compute, and only numbers.
export function getAcpMemoryCounts() {
  const counts = {
    writers: 0,
    finished: 0,
    events: 0,
    logBytes: 0,
    largestLogBytes: 0,
  };
  for (const writer of chatWritersByChatKey.values()) {
    const { finished, events, logBytes } = writer.memoryCounts();
    counts.writers += 1;
    if (finished) counts.finished += 1;
    counts.events += events;
    counts.logBytes += logBytes;
    counts.largestLogBytes = Math.max(counts.largestLogBytes, logBytes);
  }
  return counts;
}

export function getAcpWatchdogStats({ topN = 5 }: { topN?: number } = {}) {
  const top = Math.max(1, topN);
  const snapshots = Array.from(chatWritersByChatKey.values()).map((writer) =>
    writer.watchdogSnapshot(),
  );
  const activeWriters = snapshots.filter((x) => !x.closed).length;
  const finishedWriters = snapshots.filter((x) => x.finished).length;
  const disposeScheduled = snapshots.filter((x) => x.disposeScheduled).length;
  const syncdbErrors = snapshots.filter((x) => x.hasSyncdbError).length;
  const totalBufferedEvents = snapshots.reduce((sum, x) => sum + x.events, 0);
  const timeTravelSnapshots = snapshots
    .map((x) => x.timeTravel)
    .filter(
      (x): x is NonNullable<(typeof snapshots)[number]["timeTravel"]> =>
        x != null,
    );
  const timeTravelActiveRecorders = timeTravelSnapshots.filter(
    (x) => !x.disposed,
  ).length;
  const timeTravelDisposePending = timeTravelSnapshots.filter(
    (x) => x.disposePending,
  ).length;
  const timeTravelPendingOps = timeTravelSnapshots.reduce(
    (sum, x) => sum + x.pendingOps,
    0,
  );
  const timeTravelSyncDocs = timeTravelSnapshots.reduce(
    (sum, x) => sum + x.syncDocs,
    0,
  );
  const timeTravelInflightLoads = timeTravelSnapshots.reduce(
    (sum, x) => sum + x.inflightLoads,
    0,
  );
  const watchdogSnapshotDurationMsTotal = snapshots.reduce(
    (sum, x) => sum + (x.watchdog?.durationMs ?? 0),
    0,
  );
  const watchdogSnapshotDurationMsMax = snapshots.reduce(
    (max, x) => Math.max(max, x.watchdog?.durationMs ?? 0),
    0,
  );
  const integrityDirtyWriters = snapshots.filter(
    (x) => x.watchdog?.integrityDirty,
  ).length;
  const integrityRecomputedWriters = snapshots.filter(
    (x) => x.watchdog?.integrityRecomputed,
  ).length;
  const integrityDurationMsMax = snapshots.reduce(
    (max, x) => Math.max(max, x.watchdog?.integrityDurationMs ?? 0),
    0,
  );
  const integrityAgeMsMax = snapshots.reduce(
    (max, x) => Math.max(max, x.watchdog?.integrityAgeMs ?? 0),
    0,
  );
  const integrityTotals = snapshots.reduce(
    (acc, snapshot) => {
      const counters = snapshot.integrity;
      if (!counters) return acc;
      acc.orphan_messages += counters.orphan_messages ?? 0;
      acc.duplicate_root_messages += counters.duplicate_root_messages ?? 0;
      acc.missing_thread_config += counters.missing_thread_config ?? 0;
      acc.invalid_reply_targets += counters.invalid_reply_targets ?? 0;
      acc.missing_identity_fields += counters.missing_identity_fields ?? 0;
      return acc;
    },
    {
      orphan_messages: 0,
      duplicate_root_messages: 0,
      missing_thread_config: 0,
      invalid_reply_targets: 0,
      missing_identity_fields: 0,
    },
  );
  const integrityChatsWithViolations = snapshots.filter((snapshot) => {
    const counters = snapshot.integrity;
    if (!counters) return false;
    return (
      (counters.orphan_messages ?? 0) > 0 ||
      (counters.duplicate_root_messages ?? 0) > 0 ||
      (counters.missing_thread_config ?? 0) > 0 ||
      (counters.invalid_reply_targets ?? 0) > 0 ||
      (counters.missing_identity_fields ?? 0) > 0
    );
  }).length;
  const topWritersByEvents = [...snapshots]
    .sort((a, b) => b.events - a.events)
    .slice(0, top)
    .map((x) => ({
      chatKey: x.chatKey,
      path: x.path,
      messageDate: x.messageDate,
      events: x.events,
      finished: x.finished,
      disposeScheduled: x.disposeScheduled,
      threadIds: x.threadIds,
      integrity: x.integrity,
      watchdog: x.watchdog,
      timeTravel: x.timeTravel,
    }));
  return {
    writersByChatKey: chatWritersByChatKey.size,
    writersByThreadId: chatWritersByThreadId.size,
    activeWriters,
    finishedWriters,
    disposeScheduled,
    syncdbErrors,
    totalBufferedEvents,
    timeTravelActiveRecorders,
    timeTravelDisposePending,
    timeTravelPendingOps,
    timeTravelSyncDocs,
    timeTravelInflightLoads,
    watchdogSnapshotDurationMsTotal,
    watchdogSnapshotDurationMsMax,
    integrityDirtyWriters,
    integrityRecomputedWriters,
    integrityDurationMsMax,
    integrityAgeMsMax,
    integrityChatsWithViolations,
    integrityTotals: {
      "chat.integrity.orphan_messages": integrityTotals.orphan_messages,
      "chat.integrity.duplicate_root_messages":
        integrityTotals.duplicate_root_messages,
      "chat.integrity.missing_thread_config":
        integrityTotals.missing_thread_config,
      "chat.integrity.invalid_reply_targets":
        integrityTotals.invalid_reply_targets,
      "chat.integrity.missing_identity_fields":
        integrityTotals.missing_identity_fields,
      "chat.acp.finalize_mismatch": acpFinalizeMismatchCount,
      "chat.acp.finalize_recovered_after_retry":
        acpFinalizeRecoveredAfterRetryCount,
      "chat.acp.lookup_message_id_scans": acpLookupByMessageIdScans,
      "chat.acp.lookup_message_id_hits": acpLookupByMessageIdHits,
      "chat.acp.lookup_message_id_misses": acpLookupByMessageIdMisses,
      "chat.acp.lookup_message_id_index_hits": acpLookupByMessageIdIndexHits,
      "chat.acp.lookup_message_id_index_misses":
        acpLookupByMessageIdIndexMisses,
      "chat.acp.lookup_message_id_rows_scanned":
        acpLookupByMessageIdRowsScanned,
      "chat.acp.lookup_message_id_rows_scanned_max":
        acpLookupByMessageIdRowsScannedMax,
      "chat.acp.lookup_message_id_large_scan_warnings":
        acpLookupByMessageIdLargeScanWarnings,
    },
    topWritersByEvents,
  };
}

function logWriterCounts(
  reason: string,
  extra?: Record<string, unknown>,
): void {
  logger.debug("chat writers map size", {
    reason,
    byChatKey: chatWritersByChatKey.size,
    byThreadId: chatWritersByThreadId.size,
    ...extra,
  });
}

function syncdbVersionCount(syncdb: unknown): number | undefined {
  const versions = (syncdb as any)?.versions;
  if (typeof versions !== "function") return undefined;
  try {
    const value = versions.call(syncdb);
    return Array.isArray(value) ? value.length : undefined;
  } catch {
    return undefined;
  }
}

function logSyncdbPatchflowDelta({
  syncdb,
  before,
  phase,
  extra,
}: {
  syncdb: unknown;
  before?: number;
  phase: string;
  extra?: Record<string, unknown>;
}): void {
  const after = syncdbVersionCount(syncdb);
  if (after == null) return;
  const payload = {
    phase,
    versions: after,
    delta: before == null ? undefined : after - before,
    ...extra,
  };
  if (before != null && after - before > ACP_PATCHFLOW_COMMIT_CEILING) {
    logger.warn("acp chat patchflow delta exceeded ceiling", payload);
  } else {
    logger.debug("acp chat patchflow delta", payload);
  }
}

function chatKey(metadata: AcpChatContext): string {
  return `${metadata.project_id}:${metadata.path}:${metadata.message_date}`;
}

type ThrottledNoArgs = (() => void) & {
  cancel: () => void;
  flush: () => void;
};

function throttleNoArgsWithUnref(
  fn: () => void,
  wait: number,
): ThrottledNoArgs {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending = false;
  let lastInvokeAt = 0;

  const clear = () => {
    if (timer != null) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const invoke = () => {
    lastInvokeAt = Date.now();
    pending = false;
    fn();
  };

  const wrapped = (() => {
    const now = Date.now();
    if (lastInvokeAt === 0 || now - lastInvokeAt >= wait) {
      clear();
      invoke();
      return;
    }
    pending = true;
    if (timer != null) return;
    timer = setTimeout(
      () => {
        timer = undefined;
        if (pending) {
          invoke();
        }
      },
      Math.max(0, wait - (now - lastInvokeAt)),
    );
    (timer as any)?.unref?.();
  }) as ThrottledNoArgs;

  wrapped.cancel = () => {
    clear();
    pending = false;
  };

  wrapped.flush = () => {
    const shouldInvoke = pending;
    clear();
    if (shouldInvoke) {
      invoke();
    }
  };

  return wrapped;
}

function findChatWriter({
  threadId,
  chat,
}: {
  threadId?: string;
  chat?: AcpChatContext;
}): ChatStreamWriter | undefined {
  if (chat != null) {
    const writer = chatWritersByChatKey.get(chatKey(chat));
    if (writer != null) {
      return writer;
    }
    if (threadId) {
      const writer = chatWritersByThreadId.get(
        projectThreadKey(chat.project_id, threadId),
      );
      if (writer != null) {
        return writer;
      }
    }
  }
  return undefined;
}

function projectThreadKey(projectId: string, threadId: string): string {
  return JSON.stringify([projectId, threadId]);
}

type StashedLimitNotice = {
  client: ConatClient;
  project_id: string;
  paused: Parameters<typeof publishCodexTurnNotice>[0]["notice"];
  ended: Parameters<typeof publishCodexTurnNotice>[0]["notice"];
  timer?: ReturnType<typeof setTimeout>;
};
/** A limit notice waits here until the hold is decided. */
const stashedLimitNotices = new Map<string, StashedLimitNotice>();
/** Never decided by then (its worker died): dropped, never guessed. */
const LIMIT_NOTICE_FORGET_MS = 6 * 60 * 60_000;

function stashLimitNotice(message_id: string, notice: StashedLimitNotice) {
  const previous = stashedLimitNotices.get(message_id);
  if (previous?.timer) clearTimeout(previous.timer);
  // Decided only by the hold itself (paused, or not held); a hold may take
  // a while, so this timer only forgets a stash nothing will claim.
  notice.timer = setTimeout(
    () => stashedLimitNotices.delete(message_id),
    LIMIT_NOTICE_FORGET_MS,
  );
  notice.timer.unref?.();
  stashedLimitNotices.set(message_id, notice);
}

/**
 * Publish the limit notice for this turn once its hold is decided: the
 * shared "paused" notice only if a continuation was queued, else the turn's
 * ordinary error notice (it will not resume on its own).
 */
/** An Auto turn that moved to another subscription is not paused: drop its
 * limit notice. */
function dropLimitNotice(message_id: string | undefined): void {
  if (!message_id) return;
  const stashed = stashedLimitNotices.get(message_id);
  if (!stashed) return;
  stashedLimitNotices.delete(message_id);
  if (stashed.timer) clearTimeout(stashed.timer);
}

async function publishLimitNoticeAfterHold(
  message_id: string | undefined,
  held: boolean,
): Promise<void> {
  if (!message_id) return;
  const stashed = stashedLimitNotices.get(message_id);
  if (!stashed) return;
  stashedLimitNotices.delete(message_id);
  if (stashed.timer) clearTimeout(stashed.timer);
  try {
    await publishCodexTurnNotice({
      client: stashed.client,
      project_id: stashed.project_id,
      notice: held ? stashed.paused : stashed.ended,
    });
  } catch (err) {
    logger.warn("failed to publish an agent limit notice", { err });
  }
}

export class ChatStreamWriter {
  assertSteerPrincipal(accountId: string): void {
    assertSameTurnPrincipal(this.approverAccountId, accountId);
  }
  public syncdbError?: unknown;
  private syncdb?: SyncDB;
  private syncdbPromise: Promise<SyncDB>;
  private usePool: boolean;
  // True once acquireChatSyncDB() gave this writer a pooled SyncDB, and so a
  // pool reference that dispose() must release.
  private pooledSyncdbAcquired = false;
  private pooledSyncdbReleased = false;
  private initializationFailed = false;
  private metadata: AcpChatContext;
  private readonly chatKey: string;
  private readonly workspaceRoot?: string;
  private workingDirectory?: string;
  private lastCommittedWorkingDirectory?: string;
  private readonly hostWorkspaceRoot?: string;
  private readonly hostProjectRoot?: string;
  private inlineCodeLinksCache?: {
    content: string;
    links: InlineCodeLink[];
  };
  private threadKeys = new Set<string>();
  private resolvedChatKey?: { date: string; sender_id: string };
  private prevHistory: MessageHistory[] = [];
  private ready: Promise<void>;
  private closed = false;
  private events: AcpStreamMessage[] = [];
  private usage: AcpStreamUsage | null = null;
  private content = "";
  private lastCommittedThreadId: string | null = null;
  private lastCommittedStartedAtMs: number | null = null;
  private lastCommittedUsageJson = "null";
  private lastCommittedInterrupted = false;
  private lastCommittedGenerating: boolean | undefined;
  private lastErrorText: string | null = null;
  // The typed failure the error carried, if any (turn-outcome.ts).
  private lastFailure: TurnFailure | undefined;
  private threadId: string | null = null;
  private seq = 0;
  private finished = false;
  private finishedBy?: "summary" | "error" | "interrupt";
  private completionNoticePublished = false;
  private approverAccountId: string;
  private runtimeKind: "codex" | "acp";
  private agentLabel: string;
  private interruptedMessage?: string;
  private contentBeforeInterrupt?: string;
  private interruptNotified = false;
  private disposeTimer?: NodeJS.Timeout;
  private disposePromise?: Promise<void>;
  private saveChain: Promise<void> = Promise.resolve();
  private sessionKey?: string;
  // The thread's context generation this turn runs in; see contextGeneration.
  private contextGeneration?: string;
  private logStore?: AKV<AcpStreamMessage[]>;
  private ownsLogStore = false;
  private logStoreName: string;
  private logKey: string;
  private logSubject: string;
  private logPersistChain: Promise<void> = Promise.resolve();
  private lastLogSaveEndedAt?: number;
  private lastLogSaveDurationMs = 0;
  private lastLogSaveFailed = false;
  private logSaveTimer?: NodeJS.Timeout;
  // The events the last successful save wrote (events is never mutated).
  private savedEvents?: AcpStreamMessage[];
  private liveLogDrops = 0;
  private logBytes = 0;
  private savedLogBytes = 0;
  private logEventCount = 0;
  private savedLogEventCount = 0;
  // logEventCount at the last event that could not be queued.
  private lastUnqueuedLogEvent = 0;
  private liveLogMessages = 0;
  private savedLiveLogMessages = 0;
  private pendingLogCheckpoint = false;
  private liveLogStream?: AStream<AcpStreamMessage | AcpStreamMessage[]>;
  private liveLogStreamName: string;
  private liveLogInitPromise?: Promise<
    AStream<AcpStreamMessage | AcpStreamMessage[]>
  >;
  private liveLogBatcher!: AdaptiveAsyncBatcher<AcpStreamMessage>;
  private livePreviewStream?: AStream<AcpStreamMessage | AcpStreamMessage[]>;
  private livePreviewStreamName: string;
  private livePreviewInitPromise?: Promise<
    AStream<AcpStreamMessage | AcpStreamMessage[]>
  >;
  private livePreviewBatcher!: AdaptiveAsyncBatcher<AcpStreamMessage>;
  private livePreviewText = "";
  private livePreviewMessageBoundary = false;
  private turnPhase = new TurnPhaseTracker();
  private client: ConatClient;
  private timeTravel?: AgentTimeTravelRecorder;
  private integritySnapshot: ChatIntegritySnapshot = {
    computedAtMs: 0,
    durationMs: 0,
    rowCount: 0,
    dirty: true,
    dirtySinceMs: Date.now(),
    recomputeCount: 0,
  };
  private readonly timeTravelOps = new Set<Promise<void>>();
  private timeTravelDisposePromise?: Promise<void>;
  private leaseFinalized = false;
  private summarySessionSave?: Promise<void>;
  private leaseHeartbeatTimer?: NodeJS.Timeout;
  private lastActivityAt = Date.now();
  private terminalStorageTimeoutMs = ACP_TERMINAL_STORAGE_TIMEOUT_MS;
  private patchflowVersionBaseline?: number;
  private patchflowVersionLatest?: number;
  private patchflowVersionPeak?: number;
  private heartbeatLease = throttleNoArgsWithUnref(() => {
    this.touchLease();
  }, LEASE_HEARTBEAT_INTERVAL);
  // Read a field from a syncdb record that may be either an Immutable.js map
  // (legacy) or a plain JS object (immer). This keeps the ACP hub compatible
  // with both modes while we migrate fully to immer.
  private recordField<T = unknown>(record: any, key: string): T | undefined {
    if (record == null) return undefined;
    if (typeof record.get === "function") return record.get(key) as T;
    return (record as any)[key] as T;
  }

  private toPlainRecord(record: any): Record<string, unknown> {
    if (record == null) return {};
    if (typeof record.toJS === "function") {
      try {
        return record.toJS();
      } catch {
        return {};
      }
    }
    if (typeof record === "object") {
      return { ...(record as Record<string, unknown>) };
    }
    return {};
  }

  private setResolvedChatKey(record: any): void {
    const date = normalizeIsoDateString(syncdbField(record, "date"));
    const sender_id = syncdbField<string>(record, "sender_id");
    if (!date || !sender_id) return;
    this.resolvedChatKey = { date, sender_id };
  }

  private findChatRow(): any {
    if (!this.syncdb) return undefined;
    if (!this.metadata.message_id) {
      return undefined;
    }
    const byMessageId = findChatRowByMessageId(
      this.syncdb,
      this.metadata.message_id,
    );
    if (byMessageId != null) {
      const rowSender = syncdbField<string>(byMessageId, "sender_id");
      if (
        typeof rowSender === "string" &&
        rowSender.trim().length > 0 &&
        rowSender !== this.metadata.sender_id
      ) {
        // ACP allocates a distinct assistant message_id for each backend-owned
        // reply row, so a sender mismatch here is typically stale lease metadata
        // or a sender migration. Refusing the update would fork the same
        // assistant turn into a second row instead of finishing the existing one.
        logger.warn("acp writer row-sender mismatch; using message_id row", {
          chatKey: this.chatKey,
          message_id: this.metadata.message_id,
          expected_sender: this.metadata.sender_id,
          actual_sender: rowSender,
        });
      }
      this.setResolvedChatKey(byMessageId);
      return byMessageId;
    }
    return undefined;
  }

  private resolvedThreadId(): string | undefined {
    const threadId = `${this.metadata.thread_id ?? ""}`.trim();
    return threadId || undefined;
  }

  // The context generation this turn runs in (undefined until ready).
  turnContextGeneration(): string | undefined {
    return this.contextGeneration;
  }

  // True unless this hub sees the thread in the same context generation as
  // this turn: after a clear, and also before this hub has synced the clear
  // a turn's sender saw.
  contextClearedSinceStart(): boolean {
    const threadId = this.resolvedThreadId();
    if (!threadId || !this.syncdb || this.contextGeneration == null)
      return false;
    try {
      return (
        hubThreadContext(this.syncdb, threadId).generation !==
        this.contextGeneration
      );
    } catch {
      return true;
    }
  }

  private markIntegrityDirty(reason: string): void {
    this.integritySnapshot.dirty = true;
    this.integritySnapshot.dirtySinceMs = Date.now();
    this.integritySnapshot.lastReason = reason;
  }

  private refreshIntegritySnapshot(reason: string): boolean {
    const snapshot = this.integritySnapshot;
    if (
      this.syncdb == null ||
      typeof (this.syncdb as any).get !== "function" ||
      !snapshot.dirty
    ) {
      return false;
    }
    const nowMs = Date.now();
    if (
      snapshot.computedAtMs > 0 &&
      nowMs - snapshot.computedAtMs < ACP_CHAT_INTEGRITY_RECOMPUTE_MIN_MS
    ) {
      return false;
    }
    const started = performance.now();
    try {
      const rows = (this.syncdb as any).get();
      const rowCount = Array.isArray(rows) ? rows.length : 0;
      snapshot.counters =
        rowCount > 0 ? computeChatIntegrityReport(rows).counters : undefined;
      snapshot.rowCount = rowCount;
      snapshot.computedAtMs = nowMs;
      snapshot.durationMs = performance.now() - started;
      snapshot.dirty = false;
      snapshot.recomputeCount += 1;
      snapshot.lastReason = reason;
      snapshot.lastError = undefined;
      if (snapshot.durationMs >= ACP_CHAT_INTEGRITY_SLOW_MS) {
        logger.warn("chat integrity snapshot slow", {
          chatKey: this.chatKey,
          path: this.metadata.path,
          reason,
          events: this.events.length,
          rowCount,
          durationMs: roundMs(snapshot.durationMs),
        });
      }
      return true;
    } catch (err) {
      snapshot.computedAtMs = nowMs;
      snapshot.durationMs = performance.now() - started;
      snapshot.lastError =
        err instanceof Error ? err.message : `${err ?? "unknown error"}`;
      logger.debug("failed to compute chat integrity snapshot", {
        chatKey: this.chatKey,
        path: this.metadata.path,
        reason,
        durationMs: roundMs(snapshot.durationMs),
        err,
      });
      return false;
    }
  }

  private setThreadState(
    state: "idle" | "queued" | "running" | "interrupted" | "error" | "complete",
  ): void {
    if (this.closed || this.syncdbError || !this.syncdb) return;
    const threadId = this.resolvedThreadId();
    if (!threadId) {
      logger.warn("skip chat thread-state update: missing thread_id", {
        chatKey: this.chatKey,
        message_id: this.metadata.message_id,
        state,
      });
      return;
    }
    try {
      const current = preferredThreadStateRow(this.syncdb, threadId);
      if (
        current != null &&
        this.recordField<string>(current, "state") === state &&
        (this.recordField<string>(current, "active_message_id") ?? null) ===
          (this.metadata.message_id ?? null)
      ) {
        return;
      }
      replaceThreadScopedRow(
        this.syncdb,
        THREAD_STATE_EVENT,
        threadId,
        buildThreadStateRecord({
          thread_id: threadId,
          state,
          active_message_id: this.metadata.message_id,
          updated_at: new Date().toISOString(),
          schema_version: THREAD_STATE_SCHEMA_VERSION,
        }),
      );
      this.syncdb.commit();
      this.markIntegrityDirty(`thread-state:${state}`);
      this.observePatchflowVersions(`thread-state:${state}`);
    } catch (err) {
      logger.debug("failed to update chat thread state", {
        chatKey: this.chatKey,
        state,
        err,
      });
      this.noteProjectStorageFailure(err, `thread-state:${state}`);
    }
  }

  private leaseKey() {
    return {
      project_id: this.metadata.project_id,
      path: this.metadata.path,
      message_date: this.metadata.message_date,
    };
  }

  private startLease(): void {
    try {
      startAcpTurnLease({
        context: this.metadata,
        approver_account_id: this.approverAccountId,
        owner_instance_id: ACP_INSTANCE_ID,
        pid: process.pid,
        session_id: this.sessionKey ?? undefined,
      });
      this.leaseHeartbeatTimer = setInterval(
        () => this.heartbeatLease(),
        LEASE_HEARTBEAT_INTERVAL,
      );
      this.leaseHeartbeatTimer.unref?.();
      this.upsertSessionRegistry("running", {
        started_at: Date.now(),
        last_heartbeat_at: Date.now(),
      });
    } catch (err) {
      logger.warn("failed to start acp turn lease", {
        chatKey: this.chatKey,
        err,
      });
    }
  }

  private touchLease(): void {
    if (this.leaseFinalized) return;
    try {
      heartbeatAcpTurnLease({
        key: this.leaseKey(),
        owner_instance_id: ACP_INSTANCE_ID,
        pid: process.pid,
        session_id: this.threadId ?? this.sessionKey ?? undefined,
      });
      heartbeatAcpSession({
        session_id: this.threadId ?? this.sessionKey,
        op_id: this.metadata.message_id,
        project_id: this.metadata.project_id,
        path: this.metadata.path,
        message_id: this.metadata.message_id,
      });
    } catch (err) {
      logger.debug("failed to heartbeat acp turn lease", {
        chatKey: this.chatKey,
        err,
      });
    }
  }

  private finalizeLease(
    state: "completed" | "error" | "aborted",
    reason?: string,
  ): void {
    if (this.leaseFinalized) return;
    this.leaseFinalized = true;
    if (this.leaseHeartbeatTimer != null) {
      clearInterval(this.leaseHeartbeatTimer);
      this.leaseHeartbeatTimer = undefined;
    }
    try {
      this.heartbeatLease.flush();
    } catch {
      // ignore
    }
    this.heartbeatLease.cancel();
    try {
      // Publish worker progress before removing the live lease. Otherwise the
      // host watchdog can observe stale backlog with no lease while this turn
      // is still unwinding through terminal finalization.
      noteDetachedWorkerExecutionSettled(this.metadata.message_id);
      finalizeAcpTurnLease({
        key: this.leaseKey(),
        state,
        reason,
        owner_instance_id: ACP_INSTANCE_ID,
      });
      this.upsertSessionRegistry(
        state === "completed"
          ? this.finishedBy === "interrupt"
            ? "interrupted"
            : "completed"
          : "failed",
        {
          finished_at: Date.now(),
          error: reason,
        },
      );
    } catch (err) {
      logger.warn("failed to finalize acp turn lease", {
        chatKey: this.chatKey,
        state,
        reason,
        err,
      });
    }
  }

  private noteProjectStorageFailure(
    err: unknown,
    phase: string,
    { chatStore = true }: { chatStore?: boolean } = {},
  ): boolean {
    if (!isProjectAcpStorageError(err)) {
      return false;
    }
    // syncdbError stops all further chat document writes, so only failures of
    // the chat document itself may set it.
    if (chatStore) {
      this.syncdbError ??= err;
    }
    logger.warn("ACP turn project storage failure", {
      chatKey: this.chatKey,
      project_id: this.metadata.project_id,
      path: this.metadata.path,
      message_id: this.metadata.message_id,
      thread_id: this.metadata.thread_id,
      phase,
      code: acpStorageFailureCode(err),
      err,
    });
    return true;
  }

  private async markTerminalStorageFailure(
    err: unknown,
    phase: string,
  ): Promise<void> {
    const recoverableSummaryQueued = this.hasQueuedSummaryPayload();
    if (
      shouldCompleteAcpTurnAfterTerminalStorageFailure({
        err,
        phase,
        finishedBy: this.finishedBy,
        terminalRowAlreadyPersisted: this.terminalRowAlreadyPersisted(),
        recoverableSummaryQueued,
      })
    ) {
      logger.warn(
        "ACP terminal storage timed out after summary was retained; completing turn and scheduling durable replay",
        {
          chatKey: this.chatKey,
          project_id: this.metadata.project_id,
          path: this.metadata.path,
          message_id: this.metadata.message_id,
          thread_id: this.metadata.thread_id,
          phase,
          code: acpStorageFailureCode(err),
          recoverable_summary_queued: recoverableSummaryQueued,
        },
      );
      // The local ACP payload queue is the write-ahead record for terminal
      // output. Once Codex emitted a summary, never rerun or relabel that turn
      // because project persistence was temporarily disconnected.
      await this.finalizeFinishedTurn();
      scheduleCompletedAcpRepairRetry({
        client: this.client,
        turn: {
          ...this.metadata,
          account_id: this.approverAccountId,
          session_id: this.threadId ?? this.sessionKey,
        },
      });
      // Record the storage failure after finalization so cleanup will not block
      // on the same stuck save chain.
      this.noteProjectStorageFailure(err, phase);
      return;
    }
    this.noteProjectStorageFailure(err, phase);
    this.finished = true;
    this.finishedBy = "error";
    this.lastErrorText = projectStorageFailureMessage(err, this.runtimeKind);
    await this.finalizeFinishedTurn();
  }

  private hasQueuedSummaryPayload(): boolean {
    try {
      return listAcpPayloads(this.metadata).some(
        (payload) => payload.type === "summary",
      );
    } catch (err) {
      logger.warn("failed to inspect queued ACP summary payload", {
        chatKey: this.chatKey,
        project_id: this.metadata.project_id,
        path: this.metadata.path,
        message_id: this.metadata.message_id,
        err,
      });
      return false;
    }
  }

  private throwProjectStorageFailureIfPresent(phase: string): void {
    if (
      this.syncdbError != null &&
      isProjectAcpStorageError(this.syncdbError)
    ) {
      logger.warn("ACP terminal persistence stopped after storage failure", {
        chatKey: this.chatKey,
        project_id: this.metadata.project_id,
        path: this.metadata.path,
        message_id: this.metadata.message_id,
        thread_id: this.metadata.thread_id,
        phase,
        code: acpStorageFailureCode(this.syncdbError),
      });
      throw this.syncdbError;
    }
  }

  private async runTerminalPersistence(
    source: "summary" | "error",
  ): Promise<void> {
    await withTimeout({
      phase: `terminal-${source}`,
      timeoutMs: this.terminalStorageTimeoutMs,
      promise: (async () => {
        await this.waitForLiveLogFlush();
        await this.waitForLivePreviewFlush();
        let activityLogDurable = true;
        try {
          await this.persistLog();
        } catch (err) {
          // The activity log is a separate store from the chat document.  If
          // it cannot be saved, still save the reply and complete the turn;
          // the queued payloads below let a replay rebuild the log later.
          if (source !== "summary" || !isProjectAcpStorageError(err)) {
            throw err;
          }
          activityLogDurable = false;
          logger.warn(
            "ACP activity log not saved; completing turn and scheduling replay",
            {
              chatKey: this.chatKey,
              project_id: this.metadata.project_id,
              path: this.metadata.path,
              message_id: this.metadata.message_id,
              thread_id: this.metadata.thread_id,
              code: acpStorageFailureCode(err),
            },
          );
        }
        // Live turn output is rendered from the ACP log/DKV path. Reserve
        // durable .chat writes for terminal state so patchflow history stays
        // bounded regardless of streamed word count.
        await this.ensureTerminalChatCommitApplied(source);
        await this.waitForScheduledSyncdbSaves({
          throwOnProjectStorageFailure: true,
        });
        this.throwProjectStorageFailureIfPresent(`terminal-${source}:complete`);
        if (!activityLogDurable) {
          scheduleCompletedAcpRepairRetry({
            client: this.client,
            turn: {
              ...this.metadata,
              account_id: this.approverAccountId,
              session_id: this.threadId ?? this.sessionKey,
            },
          });
          return;
        }
        // Keep the queue until both the activity log and terminal chat row are
        // durable. Recovery can reconstruct either side after a worker or
        // connectivity failure as long as these payloads remain available.
        clearAcpPayloads(this.metadata);
      })(),
    });
  }

  private upsertSessionRegistry(
    state: AcpSessionState,
    extra: {
      started_at?: number | null;
      last_heartbeat_at?: number | null;
      finished_at?: number | null;
      error?: string | null;
    } = {},
  ): void {
    upsertAcpSession({
      session_id: this.threadId ?? this.sessionKey,
      op_id: this.metadata.message_id,
      project_id: this.metadata.project_id,
      account_id: this.approverAccountId,
      approver_account_id: this.approverAccountId,
      path: this.metadata.path,
      thread_id: this.metadata.thread_id,
      message_id: this.metadata.message_id,
      parent_message_id: this.metadata.parent_message_id,
      state,
      payment_source_kind: "unknown",
      model: undefined,
      agent_kind: this.runtimeKind,
      run_kind: "interactive",
      title: this.metadata.thread_title,
      prompt_snippet: this.metadata.user_message_content,
      metadata: {
        send_mode: this.metadata.send_mode,
      },
      ...extra,
    });
  }

  private async finalizeFinishedTurn(): Promise<void> {
    if (!this.finished || this.leaseFinalized) return;
    switch (this.finishedBy) {
      case "error":
        this.setThreadState("error");
        this.finalizeLease("error", this.lastErrorText ?? undefined);
        await this.publishTurnErrorNoticeBestEffort();
        break;
      case "interrupt":
        this.setThreadState("interrupted");
        this.finalizeLease("completed");
        break;
      case "summary":
        // A finished turn is not a notification: the sidebar shows unseen
        // results. Only failures, which need someone, notify.
        this.setThreadState("complete");
        // The completed turn's fork point, bounded like the terminal save.
        if (this.summarySessionSave)
          await withTimeout({
            phase: "terminal-session",
            timeoutMs: this.terminalStorageTimeoutMs,
            promise: this.summarySessionSave,
          }).catch((err) => logger.debug("summary session save", err));
        this.finalizeLease("completed");
        break;
      default:
        return;
    }
    await this.saveChatFileToDisk(`terminal-${this.finishedBy}`);
  }

  // Write the live chat document to its .chat file (#1694). Never fails the
  // turn: see saveChatFileToDiskBestEffort.
  private async saveChatFileToDisk(
    reason: string,
    { onlyIfUnsaved = false }: { onlyIfUnsaved?: boolean } = {},
  ): Promise<void> {
    if (
      this.syncdbError != null &&
      isProjectAcpStorageError(this.syncdbError)
    ) {
      return;
    }
    await saveChatFileToDiskBestEffort({
      syncdb: this.syncdb as any,
      reason,
      project_id: this.metadata.project_id,
      path: this.metadata.path,
      onlyIfUnsaved,
    });
  }

  private async publishTurnErrorNoticeBestEffort(): Promise<void> {
    if (
      this.completionNoticePublished ||
      process.env.COCALC_CODEX_COMPLETION_NOTIFICATIONS === "0"
    ) {
      return;
    }
    try {
      const threadId = this.resolvedThreadId();
      if (!threadId || !this.syncdb) {
        return;
      }
      const threadConfig = preferredThreadConfigRow(this.syncdb, threadId);
      const threadLabel =
        this.recordField<string>(threadConfig, "name") ?? undefined;
      const messageDateMs = Date.parse(`${this.metadata.message_date ?? ""}`);
      const failure = this.lastFailure;
      const errorNotice = () =>
        buildCodexTurnNoticeOptions({
          account_id: this.approverAccountId,
          source_project_id: this.metadata.project_id,
          source_path: this.metadata.path,
          source_fragment_id: Number.isFinite(messageDateMs)
            ? `chat=${Math.floor(messageDateMs)}`
            : undefined,
          thread_id: threadId,
          thread_label: threadLabel,
          stable_source_id:
            `${this.metadata.message_id ?? this.metadata.message_date ?? ""}`.trim() ||
            undefined,
          terminal_state: "error",
          error_text: this.lastErrorText,
          agent_label: this.agentLabel,
        });
      // A usage limit pauses the turn, if it can be held: one shared notice
      // for every agent it paused, published once the hold is queued (see
      // publishLimitNoticeAfterHold); otherwise this turn's error notice.
      if (failure?.kind === "limit" && this.metadata.message_id) {
        stashLimitNotice(`${this.metadata.message_id}`, {
          client: this.client,
          project_id: this.metadata.project_id,
          paused: buildAgentLimitNoticeOptions({
            account_id: this.approverAccountId,
            source_project_id: this.metadata.project_id,
            source_path: this.metadata.path,
            source_fragment_id: Number.isFinite(messageDateMs)
              ? `chat=${Math.floor(messageDateMs)}`
              : undefined,
            thread_id: threadId,
            thread_label: threadLabel,
            failure,
            agent_label: this.agentLabel,
          }),
          ended: errorNotice(),
        });
        this.completionNoticePublished = true;
        return;
      }
      const notice = errorNotice();
      await publishCodexTurnNotice({
        client: this.client,
        project_id: this.metadata.project_id,
        notice,
      });
      this.completionNoticePublished = true;
    } catch (err) {
      logger.warn("failed to publish an agent turn error notice", {
        chatKey: this.chatKey,
        project_id: this.metadata.project_id,
        path: this.metadata.path,
        thread_id: this.metadata.thread_id,
        message_id: this.metadata.message_id,
        err,
      });
    }
  }

  constructor({
    metadata,
    client,
    approverAccountId,
    sessionKey,
    workspaceRoot,
    hostWorkspaceRoot,
    hostProjectRoot,
    syncdbOverride,
    logStoreFactory,
    liveLogStreamFactory,
    livePreviewStreamFactory,
    runtimeKind = "codex",
    agentLabel,
  }: {
    metadata: AcpChatContext;
    runtimeKind?: "codex" | "acp";
    // Names the agent in turn notifications ("Claude"); see buildCodexTurnNoticeOptions.
    agentLabel?: string;
    client: ConatClient;
    approverAccountId: string;
    sessionKey?: string;
    workspaceRoot?: string;
    hostWorkspaceRoot?: string;
    hostProjectRoot?: string;
    syncdbOverride?: any;
    logStoreFactory?: () => AKV<AcpStreamMessage[]>;
    liveLogStreamFactory?: () => AStream<AcpStreamMessage | AcpStreamMessage[]>;
    livePreviewStreamFactory?: () => AStream<
      AcpStreamMessage | AcpStreamMessage[]
    >;
  }) {
    if (`${metadata.message_id ?? ""}`.trim().length === 0) {
      throw new Error("acp chat metadata is missing required message_id");
    }
    if (`${metadata.thread_id ?? ""}`.trim().length === 0) {
      throw new Error("acp chat metadata is missing required thread_id");
    }
    this.metadata = metadata;
    this.runtimeKind = runtimeKind;
    this.agentLabel =
      agentLabel ?? (runtimeKind === "codex" ? "Codex" : "Agent");
    this.approverAccountId = approverAccountId;
    this.client = client;
    this.chatKey = chatKey(metadata);
    this.workspaceRoot = workspaceRoot;
    this.workingDirectory = workspaceRoot;
    this.hostWorkspaceRoot = hostWorkspaceRoot ?? workspaceRoot;
    this.hostProjectRoot = hostProjectRoot;
    this.usePool = syncdbOverride == null;
    this.syncdbPromise =
      syncdbOverride != null
        ? Promise.resolve(syncdbOverride)
        : acquireChatSyncDB({
            client,
            project_id: metadata.project_id,
            path: metadata.path,
            readyTimeoutMs: ACP_TURN_SYNCDB_READY_TIMEOUT_MS,
          });
    if (syncdbOverride != null) {
      this.syncdb = syncdbOverride as any;
    }
    // Ensure rejections are observed, and clean up on failure.
    this.syncdbPromise.then(
      () => {
        if (this.usePool) this.pooledSyncdbAcquired = true;
      },
      (err) => {
        logger.warn("chat syncdb failed to initialize", err);
        this.failInitialization(err);
      },
    );
    const existing = chatWritersByChatKey.get(this.chatKey);
    if (existing != null && existing !== this) {
      logger.warn("duplicate chat writer detected; replacing existing writer", {
        chatKey: this.chatKey,
        existingClosed: existing.isClosed(),
        existingThreadIds: existing.getKnownThreadIds(),
        replacingSessionKey: sessionKey,
      });
      existing.dispose(true);
    }
    chatWritersByChatKey.set(this.chatKey, this);
    logWriterCounts("create", { chatKey: this.chatKey });
    this.sessionKey = sessionKey;
    this.startLease();
    if (sessionKey) {
      this.registerThreadKey(sessionKey);
    }
    const thread_id = `${metadata.thread_id ?? ""}`.trim();
    const message_id = `${metadata.message_id ?? ""}`.trim();
    const refs = deriveAcpLogRefs({
      project_id: metadata.project_id,
      path: metadata.path,
      thread_id,
      message_id,
    });
    this.logStoreName = refs.store;
    this.logKey = refs.key;
    this.logSubject = refs.subject;
    this.liveLogStreamName = refs.liveStream;
    this.livePreviewStreamName = refs.previewStream;
    this.liveLogBatcher = this.createLiveLogBatcher();
    this.livePreviewBatcher = this.createLivePreviewBatcher();
    // ensure initialization rejections are observed immediately
    this.ready = this.initialize();
    this.waitUntilReady();
    if (logStoreFactory) {
      this.logStore = logStoreFactory();
    }
    if (liveLogStreamFactory) {
      this.liveLogStream = liveLogStreamFactory();
    }
    if (livePreviewStreamFactory) {
      this.livePreviewStream = livePreviewStreamFactory();
    }
    if (workspaceRoot && ACP_TIME_TRAVEL_ENABLED) {
      this.timeTravel = new AgentTimeTravelRecorder({
        project_id: metadata.project_id,
        chat_path: metadata.path,
        chat_thread_id: thread_id,
        chat_message_id: message_id,
        log_store: refs.store,
        log_key: refs.key,
        log_subject: refs.subject,
        client,
        workspaceRoot,
        sessionId: sessionKey,
      });
      logger.debug("agent-tt enabled", {
        chatKey: this.chatKey,
        project_id: metadata.project_id,
        chat_path: metadata.path,
        workspaceRoot,
      });
    } else if (workspaceRoot) {
      logger.debug("agent-tt disabled (COCALC_ACP_TIME_TRAVEL_ENABLED=0)", {
        chatKey: this.chatKey,
        project_id: metadata.project_id,
        chat_path: metadata.path,
        workspaceRoot,
      });
    } else {
      logger.debug("agent-tt disabled (no workspaceRoot)", {
        chatKey: this.chatKey,
        project_id: metadata.project_id,
        chat_path: metadata.path,
      });
    }
  }

  waitUntilReady = async () => {
    try {
      await this.ready;
    } catch (err) {
      logger.warn("chat stream writer failed to initialize", err);
      this.failInitialization(err);
    }
  };

  // The writer could not open its chat (a SyncDB timeout, a backoff, a
  // storage error). The constructor already started a running turn lease,
  // its heartbeat and a session entry, and registered the writer; dispose()
  // does nothing for a closed writer. So end all of that here, once: a fresh
  // heartbeat from a writer that never ran would keep recovery away from the
  // turn, and the registry entries would outlive it.
  private failInitialization(err: unknown): void {
    this.syncdbError ??= err;
    this.closed = true;
    if (this.initializationFailed) return;
    this.initializationFailed = true;
    this.cancelLogSaveTimer();
    if (this.disposeTimer) {
      clearTimeout(this.disposeTimer);
      this.disposeTimer = undefined;
    }
    this.heartbeatLease.cancel();
    if (!this.leaseFinalized) {
      this.finalizeLease(
        "error",
        `failed to initialize chat writer -- ${err instanceof Error ? err.message : `${err}`}`,
      );
    }
    if (chatWritersByChatKey.get(this.chatKey) === this) {
      chatWritersByChatKey.delete(this.chatKey);
      logWriterCounts("init-failed", { chatKey: this.chatKey });
    }
    for (const key of this.threadKeys) {
      const scopedKey = projectThreadKey(this.metadata.project_id, key);
      if (chatWritersByThreadId.get(scopedKey) === this) {
        chatWritersByThreadId.delete(scopedKey);
      }
    }
    this.threadKeys.clear();
    void this.liveLogBatcher?.close().catch(() => {});
    void this.livePreviewBatcher?.close().catch(() => {});
    // The acquire may have succeeded and a later step of initialization
    // failed: the pool reference is then this writer's to release, since
    // dispose() does nothing for a closed writer.
    void this.releasePooledSyncdb();
  }

  // Releases this writer's pool reference, at most once, and only if it has
  // one.
  private async releasePooledSyncdb(): Promise<void> {
    if (!this.pooledSyncdbAcquired || this.pooledSyncdbReleased) return;
    this.pooledSyncdbReleased = true;
    try {
      await releaseChatSyncDB(this.metadata.project_id, this.metadata.path);
    } catch (err) {
      logger.warn("failed to release chat syncdb", err);
    }
  }

  isClosed = () => this.closed;

  lastActivityAgeMs(now = Date.now()): number {
    return Math.max(0, now - this.lastActivityAt);
  }

  private async initialize(): Promise<void> {
    this.lastActivityAt = Date.now();
    const db = await this.syncdbPromise;
    this.syncdb = db;
    if (!db.isReady()) {
      try {
        await once(db, "ready");
      } catch (err) {
        logger.warn("chat syncdb failed to become ready", err);
        throw err;
      }
    }
    this.observePatchflowVersions("init:ready");
    const stamped = this.metadata.context_generation;
    this.contextGeneration =
      typeof stamped === "string"
        ? stamped
        : hubThreadContext(db, `${this.metadata.thread_id}`).generation;
    let current = this.findChatRow();
    if (current == null) {
      // Create a placeholder chat row so backend-owned updates don’t race with a missing record.
      const placeholder = buildChatMessage({
        sender_id: this.metadata.sender_id,
        date: this.metadata.message_date,
        prevHistory: [],
        content: ":robot: Thinking...",
        generating: true,
        acp_working_directory: this.workingDirectory,
        acp_account_id: this.approverAccountId,
        acp_runtime_kind: this.runtimeKind,
        acp_started_at_ms:
          Number(this.metadata.started_at_ms) > 0
            ? Number(this.metadata.started_at_ms)
            : undefined,
        acp_log_store: this.logStoreName,
        acp_log_key: this.logKey,
        acp_log_subject: this.logSubject,
        acp_live_log_stream: this.liveLogStreamName,
        acp_live_preview_stream: this.livePreviewStreamName,
        message_id: this.metadata.message_id,
        thread_id: this.metadata.thread_id,
        parent_message_id: (this.metadata as any).parent_message_id,
        acp_recovery_parent_op_id: (this.metadata as any).recovery_parent_op_id,
        acp_recovery_reason: (this.metadata as any).recovery_reason,
        acp_recovery_count:
          Number((this.metadata as any).recovery_count) > 0
            ? Number((this.metadata as any).recovery_count)
            : undefined,
      } as any);
      if ((this.metadata as any).parent_message_id) {
        (placeholder as any).parent_message_id = (
          this.metadata as any
        ).parent_message_id;
      }
      db.set(placeholder);
      db.commit();
      this.markIntegrityDirty("init-placeholder");
      this.observePatchflowVersions("init:placeholder");
      current = this.findChatRow();
    }
    this.workingDirectory =
      this.recordField<string>(current, "acp_working_directory") ??
      this.workingDirectory;
    const history = this.recordField(current, "history");
    const arr = this.historyToArray(history);
    if (arr.length > 0) {
      this.prevHistory = arr.slice(1);
    }
    this.primeCommittedStateFromRow(current);
    const queued = listAcpPayloads(this.metadata);
    for (const payload of queued) {
      this.processPayload(payload, { persist: false });
    }
    if (this.finished) {
      try {
        await this.runTerminalPersistence(
          this.finishedBy === "error" ? "error" : "summary",
        );
        await this.finalizeFinishedTurn();
      } catch (err) {
        await this.markTerminalStorageFailure(err, "init-terminal-replay");
      }
    } else {
      this.setThreadState("running");
    }
    try {
      await db.save();
      this.observePatchflowVersions("init:save");
    } catch (err) {
      logger.warn("chat syncdb save failed during init", err);
      this.noteProjectStorageFailure(err, "init-save");
    }
  }

  private historyToArray(value: any): MessageHistory[] {
    if (value == null) return [];
    if (Array.isArray(value)) return value;
    if (typeof value.toJS === "function") {
      return value.toJS();
    }
    return [];
  }

  async handle(payload?: AcpStreamPayload | null): Promise<void> {
    await this.ready;
    if (this.closed) {
      if (payload?.type === "event" && payload.event.type === "goal")
        throw Error("Chat closed before goal state could be saved");
      return;
    }
    this.lastActivityAt = Date.now();
    if (payload == null) {
      this.dispose();
      return;
    }
    if (
      this.runtimeKind === "acp" &&
      payload.type === "event" &&
      payload.event.type === "harness" &&
      payload.event.kind === "controls"
    ) {
      await this.patchThreadConfig({
        agent_runtime_controls: payload.event.data,
      });
    }
    if (payload.type === "event" && payload.event.type === "goal") {
      const { snapshot, ack } = payload.event;
      await this.patchThreadConfig(
        {
          ...(snapshot ? { acp_goal: snapshot } : {}),
          ...(ack ? { acp_goal_ack: ack } : {}),
        },
        true,
      );
    }
    const message: AcpStreamMessage = {
      ...(payload as AcpStreamMessage),
      seq: this.seq++,
      time: (payload as any).time ?? Date.now(),
    };
    const shouldAutoRotate =
      message.type === "summary" || message.type === "error";
    this.processPayload(message, { persist: true });
    this.scheduleLogCheckpoint(message);
    const isLastMessage =
      message.type === "summary" || message.type === "error" || this.finished;
    if (isLastMessage) {
      let terminalPersistenceFailed = false;
      try {
        await this.runTerminalPersistence(
          message.type === "error" ? "error" : "summary",
        );
      } catch (err) {
        terminalPersistenceFailed = true;
        await this.markTerminalStorageFailure(
          err,
          message.type === "error" ? "terminal-error" : "terminal-summary",
        );
      }
      if (!terminalPersistenceFailed) {
        await this.finalizeFinishedTurn();
        if (shouldAutoRotate) {
          try {
            await maybeAutoRotateChatStore({
              client: this.client,
              chatPath: this.resolveChatFilePath(),
              chatKey: this.chatKey,
              projectId: this.metadata.project_id,
              chatPathKey: this.metadata.path,
            });
          } catch (err) {
            logger.warn("chat autorotate failed after terminal ACP turn", {
              chatKey: this.chatKey,
              project_id: this.metadata.project_id,
              path: this.metadata.path,
              err,
            });
          }
        }
      }
    }
  }

  private processPayload(
    payload: AcpStreamMessage,
    { persist }: { persist: boolean },
  ): void {
    if (this.closed) return;
    this.lastActivityAt = Date.now();
    this.heartbeatLease();
    if ((payload.seq ?? -1) >= this.seq) {
      this.seq = (payload.seq ?? -1) + 1;
    }
    const bytes = jsonBytes(payload);
    this.logBytes += bytes;
    this.logEventCount += 1;
    if (persist) {
      try {
        enqueueAcpPayload(this.metadata, payload);
      } catch (err) {
        this.lastUnqueuedLogEvent = this.logEventCount;
        logger.warn("failed to enqueue acp payload", err);
      }
    }
    if (payload.type === "status") {
      if (payload.threadId != null) {
        const liveThreadId = normalizeCodexSessionId(payload.threadId);
        if (liveThreadId) {
          this.threadId = liveThreadId;
          this.registerThreadKey(liveThreadId);
          void this.persistSessionId(liveThreadId).catch((err) => {
            logger.debug("persistSessionId(status) failed", err);
          });
          this.upsertSessionRegistry("running", {
            last_heartbeat_at: Date.now(),
          });
        }
      }
      // Preserve status updates in the visible ACP log so the frontend can
      // distinguish "turn acknowledged and running" from "still waiting for
      // the first text event".
      this.events = appendStreamMessage(this.events, payload);
      this.publishLiveLog(payload, bytes);
      this.publishLivePreview(payload);
      this.commitNow(true);
      return;
    }
    if ((payload as any).type === "usage") {
      // Live usage updates from Codex; stash for commit and don't treat as a user-visible event.
      this.usage = (payload as any).usage ?? null;
      this.commitNow(true);
      return;
    }
    this.events = appendStreamMessage(this.events, payload);
    this.publishLiveLog(payload, bytes);
    this.publishLivePreview(payload);
    if (payload.type === "event") {
      const { event } = payload;
      if (
        this.runtimeKind === "acp" &&
        event.type === "harness" &&
        event.kind === "stop" &&
        event.data.stopReason === "cancelled"
      ) {
        this.notifyInterrupted(INTERRUPT_STATUS_TEXT);
        this.finished = true;
        this.trackTimeTravelOperation("finalize", this.metadata.path, () =>
          this.timeTravel?.finalizeTurn(this.metadata.message_date),
        );
        return;
      }
      if (event.type === "config") {
        if (event.workingDirectory) {
          this.workingDirectory = event.workingDirectory;
        }
        const paymentSource = paymentSourceFromAuthSource({
          authSource: event.authSource,
          accountId: this.approverAccountId,
          projectId: this.metadata.project_id,
        });
        if (paymentSource) {
          upsertAcpSession({
            session_id: this.threadId ?? this.sessionKey,
            op_id: this.metadata.message_id,
            project_id: this.metadata.project_id,
            account_id: this.approverAccountId,
            approver_account_id: this.approverAccountId,
            path: this.metadata.path,
            thread_id: this.metadata.thread_id,
            message_id: this.metadata.message_id,
            parent_message_id: this.metadata.parent_message_id,
            state: "running",
            payment_source_kind: paymentSource.kind,
            payment_source_id: paymentSource.id,
            payment_source_label: paymentSource.label,
            payment_source_owner_account_id: paymentSource.owner_account_id,
            site_funded_reservation_id: event.siteFundedReservationId,
            model: event.model,
            agent_kind: "codex",
            run_kind: "interactive",
            title: this.metadata.thread_title,
            prompt_snippet: this.metadata.user_message_content,
            last_heartbeat_at: Date.now(),
            metadata: {
              send_mode: this.metadata.send_mode,
              auth_source: event.authSource,
              reasoning: event.reasoning,
              service_tier: event.serviceTier,
              app_server_service_tier: event.appServerServiceTier,
              session_mode: event.sessionMode,
              sandbox: event.sandbox,
              working_directory: event.workingDirectory,
            },
          });
        }
      }
      this.handleAgentEvent(event);
      if (this.finished) {
        // Late text events can arrive after the authoritative summary, e.g.
        // from a steer acknowledgement racing with turn completion. Keep the
        // event in the ACP log, but don't rewrite the durable chat response.
        this.commitNow(true);
        return;
      }
      if (this.interruptNotified) {
        // Preserve interruption state in chat even if late stream payloads arrive.
        return;
      }
      const text = extractEventText(payload.event);
      if (text) {
        const last = this.events[this.events.length - 1];
        const mergedText =
          last?.type === "event" ? extractEventText(last.event) : undefined;
        // Use the merged text so we preserve the full streamed body.
        this.content = mergedText ?? text;
      }
      this.commitNow(true);
      return;
    }
    if (payload.type === "summary") {
      if (this.interruptNotified) {
        const liveResponse = getLiveResponseMarkdown(this.events);
        const latestSummary = getLatestSummaryText(this.events);
        const hasSummary =
          typeof latestSummary === "string" && latestSummary.trim().length > 0;
        const summaryText =
          (hasSummary ? latestSummary : undefined) ??
          (typeof payload.finalResponse === "string" &&
          payload.finalResponse.trim().length > 0
            ? payload.finalResponse
            : undefined);
        const latestMessage = getLatestMessageText(this.events);
        const latestNonInterruptMessage =
          typeof latestMessage === "string" &&
          latestMessage.trim().length > 0 &&
          latestMessage !== this.interruptedMessage
            ? latestMessage
            : undefined;
        const preservedContent =
          typeof this.contentBeforeInterrupt === "string" &&
          this.contentBeforeInterrupt.trim().length > 0
            ? this.contentBeforeInterrupt
            : undefined;
        const liveNonInterruptContent =
          typeof liveResponse === "string" &&
          liveResponse.trim().length > 0 &&
          liveResponse !== this.interruptedMessage
            ? liveResponse
            : undefined;
        const currentNonInterruptContent =
          typeof this.content === "string" &&
          this.content.trim().length > 0 &&
          this.content !== this.interruptedMessage
            ? this.content
            : undefined;
        const candidate =
          summaryText ??
          liveNonInterruptContent ??
          latestNonInterruptMessage ??
          currentNonInterruptContent ??
          preservedContent ??
          this.interruptedMessage;
        if (candidate) {
          const interruptedContent =
            appendInterruptedNoticeToContent(
              candidate,
              this.interruptedMessage,
            ) ?? candidate;
          this.content =
            appendGeneratedImageMarkdown(interruptedContent, this.events) ??
            interruptedContent;
        }
        this.finishedBy = "interrupt";
      } else {
        const finishedFromError = this.finishedBy === "error";
        const latestSummary = getLatestSummaryText(this.events);
        const hasSummary =
          typeof latestSummary === "string" && latestSummary.trim().length > 0;
        const latestMessage = getLatestMessageText(this.events);
        const hasStreamedMessage =
          typeof latestMessage === "string" && latestMessage.trim().length > 0;
        const summaryText =
          (hasSummary ? latestSummary : undefined) ??
          (typeof payload.finalResponse === "string" &&
          payload.finalResponse.trim().length > 0
            ? payload.finalResponse
            : undefined);
        const candidate =
          summaryText ??
          (hasStreamedMessage ? latestMessage : undefined) ??
          this.interruptedMessage ??
          this.content;
        const shouldApplySummary =
          !finishedFromError ||
          (hasStreamedMessage &&
            typeof candidate === "string" &&
            candidate.trim().length > 0 &&
            !looksLikeErrorEcho(candidate, this.lastErrorText));
        if (candidate != null && shouldApplySummary) {
          this.content =
            appendGeneratedImageMarkdown(candidate, this.events) ?? candidate;
          this.finishedBy = "summary";
        }
      }
      if (payload.usage) {
        this.usage = payload.usage;
      }
      if (payload.threadId != null) {
        const liveThreadId = normalizeCodexSessionId(payload.threadId);
        if (liveThreadId) {
          this.threadId = liveThreadId;
          this.registerThreadKey(liveThreadId);
          this.timeTravel?.setThreadId(liveThreadId);
          // A completed turn's last message is where a copy made during a
          // later turn ends.
          const forkMessageId =
            this.finishedBy === "summary" &&
            typeof payload.lastMessageId === "string" &&
            payload.lastMessageId.trim()
              ? payload.lastMessageId.trim()
              : undefined;
          // Saved before the turn's lease is released (finalizeFinishedTurn),
          // so the next turn never runs before its point is readable.
          this.summarySessionSave = this.persistSessionId(
            liveThreadId,
            forkMessageId,
          ).catch((err) => {
            logger.debug("persistSessionId(summary) failed", err);
          });
        }
      }
      this.finished = true;
      this.trackTimeTravelOperation("finalize", this.metadata.path, () =>
        this.timeTravel?.finalizeTurn(this.metadata.message_date),
      );
      return;
    }
    if (payload.type === "error") {
      const errorContent = formatUserFacingAcpError(payload.error);
      const streamedContent = getLiveResponseMarkdown(this.events);
      this.content = appendTerminalErrorToStreamedContent(
        streamedContent,
        errorContent,
      );
      this.lastErrorText = stripKnownAcpErrorNoise(payload.error);
      this.lastFailure = payload.failure;
      this.finished = true;
      this.finishedBy = "error";
      this.trackTimeTravelOperation("finalize", this.metadata.path, () =>
        this.timeTravel?.finalizeTurn(this.metadata.message_date),
      );
    }
  }

  private buildChatUpdate(generating: boolean): Record<string, unknown> {
    const rowDate = this.resolvedChatKey?.date ?? this.metadata.message_date;
    const rowSender =
      this.resolvedChatKey?.sender_id ?? this.metadata.sender_id;
    const message = buildChatMessage({
      sender_id: rowSender,
      date: rowDate,
      prevHistory: this.prevHistory,
      content: this.content,
      generating,
      acp_working_directory: this.workingDirectory,
      acp_log_store: this.logStoreName,
      acp_log_key: this.logKey,
      acp_log_subject: this.logSubject,
      // Cleared fields must be null, not undefined: undefined is dropped from
      // the JSON patch, so other clients would keep the old value.
      acp_live_log_stream: generating ? this.liveLogStreamName : null,
      acp_live_preview_stream: generating ? this.livePreviewStreamName : null,
      acp_thread_id: this.threadId,
      acp_started_at_ms:
        Number(this.metadata.started_at_ms) > 0
          ? Number(this.metadata.started_at_ms)
          : undefined,
      acp_usage: this.usage,
      acp_account_id: this.approverAccountId,
      acp_runtime_kind: this.runtimeKind,
      acp_recovery_parent_op_id: (this.metadata as any).recovery_parent_op_id,
      acp_recovery_reason: (this.metadata as any).recovery_reason,
      acp_recovery_count:
        Number((this.metadata as any).recovery_count) > 0
          ? Number((this.metadata as any).recovery_count)
          : undefined,
      message_id: this.metadata.message_id,
      thread_id: this.metadata.thread_id,
      parent_message_id: (this.metadata as any).parent_message_id,
      inline_code_links: generating
        ? null
        : (this.resolveInlineCodeLinks() ?? null),
    } as any);
    if ((this.metadata as any).parent_message_id) {
      (message as any).parent_message_id = (
        this.metadata as any
      ).parent_message_id;
    }
    const update: any = { ...message };
    if (this.interruptNotified) {
      update.acp_interrupted = true;
      update.acp_interrupted_reason = "interrupt";
      update.acp_interrupted_text =
        this.interruptedMessage ?? INTERRUPT_STATUS_TEXT;
    }
    return update;
  }

  private buildChatMetadataUpdate(
    generating: boolean,
  ): Record<string, unknown> {
    const rowDate = this.resolvedChatKey?.date ?? this.metadata.message_date;
    const rowSender =
      this.resolvedChatKey?.sender_id ?? this.metadata.sender_id;
    const update: Record<string, unknown> = {
      event: "chat",
      sender_id: rowSender,
      date: rowDate,
      generating,
      acp_working_directory: this.workingDirectory,
      acp_log_store: this.logStoreName,
      acp_log_key: this.logKey,
      acp_log_subject: this.logSubject,
      // Cleared fields must be null, not undefined: undefined is dropped from
      // the JSON patch, so other clients would keep the old value.
      acp_live_log_stream: generating ? this.liveLogStreamName : null,
      acp_live_preview_stream: generating ? this.livePreviewStreamName : null,
      acp_thread_id: this.threadId,
      acp_started_at_ms:
        Number(this.metadata.started_at_ms) > 0
          ? Number(this.metadata.started_at_ms)
          : undefined,
      acp_usage: this.usage,
      acp_account_id: this.approverAccountId,
      acp_runtime_kind: this.runtimeKind,
      acp_recovery_parent_op_id: (this.metadata as any).recovery_parent_op_id,
      acp_recovery_reason: (this.metadata as any).recovery_reason,
      acp_recovery_count:
        Number((this.metadata as any).recovery_count) > 0
          ? Number((this.metadata as any).recovery_count)
          : undefined,
      message_id: this.metadata.message_id,
      thread_id: this.metadata.thread_id,
      parent_message_id: (this.metadata as any).parent_message_id,
    };
    if (this.interruptNotified) {
      (update as any).acp_interrupted = true;
      (update as any).acp_interrupted_reason = "interrupt";
      (update as any).acp_interrupted_text =
        this.interruptedMessage ?? INTERRUPT_STATUS_TEXT;
    }
    return update;
  }

  private usageFingerprint(): string {
    try {
      return JSON.stringify(this.usage ?? null);
    } catch {
      return "null";
    }
  }

  private normalizeStartedAtMs(value: unknown): number | null {
    const num =
      typeof value === "number"
        ? value
        : typeof value === "string"
          ? Number(value)
          : NaN;
    return Number.isFinite(num) && num > 0 ? num : null;
  }

  private observePatchflowVersions(
    phase: string,
    extra?: Record<string, unknown>,
  ): number | undefined {
    const count = syncdbVersionCount(this.syncdb);
    if (count == null) return undefined;
    if (this.patchflowVersionBaseline == null) {
      this.patchflowVersionBaseline = count;
    }
    this.patchflowVersionLatest = count;
    this.patchflowVersionPeak = Math.max(
      this.patchflowVersionPeak ?? count,
      count,
    );
    const delta = count - this.patchflowVersionBaseline;
    const payload = {
      chatKey: this.chatKey,
      path: this.metadata.path,
      message_id: this.metadata.message_id,
      phase,
      versions: count,
      delta,
      target: ACP_PATCHFLOW_COMMIT_TARGET,
      ceiling: ACP_PATCHFLOW_COMMIT_CEILING,
      ...extra,
    };
    if (delta > ACP_PATCHFLOW_COMMIT_CEILING) {
      logger.warn("acp chat patchflow budget exceeded", payload);
    } else {
      logger.debug("acp chat patchflow versions", payload);
    }
    return count;
  }

  private patchflowBudgetSnapshot() {
    if (this.patchflowVersionBaseline == null) return undefined;
    const latest = this.patchflowVersionLatest ?? this.patchflowVersionBaseline;
    const peak = this.patchflowVersionPeak ?? latest;
    return {
      baselineVersions: this.patchflowVersionBaseline,
      latestVersions: latest,
      peakVersions: peak,
      deltaVersions: latest - this.patchflowVersionBaseline,
      peakDeltaVersions: peak - this.patchflowVersionBaseline,
      target: ACP_PATCHFLOW_COMMIT_TARGET,
      ceiling: ACP_PATCHFLOW_COMMIT_CEILING,
    };
  }

  private primeCommittedStateFromRow(row: any): void {
    if (row == null) return;
    this.lastCommittedWorkingDirectory = this.recordField<string>(
      row,
      "acp_working_directory",
    );
    this.lastCommittedThreadId =
      this.recordField<string>(row, "acp_thread_id") ?? null;
    this.lastCommittedStartedAtMs = this.normalizeStartedAtMs(
      this.recordField<number | string>(row, "acp_started_at_ms"),
    );
    try {
      this.lastCommittedUsageJson = JSON.stringify(
        this.recordField<any>(row, "acp_usage") ?? null,
      );
    } catch {
      this.lastCommittedUsageJson = "null";
    }
    this.lastCommittedInterrupted =
      this.recordField<boolean>(row, "acp_interrupted") === true;
    this.lastCommittedGenerating = this.recordField<boolean>(row, "generating");
  }

  private hasMetadataDelta(generating: boolean): boolean {
    const usageChanged =
      this.lastCommittedUsageJson !== this.usageFingerprint();
    const startedAtMs = this.normalizeStartedAtMs(this.metadata.started_at_ms);
    return (
      this.lastCommittedThreadId !== this.threadId ||
      this.lastCommittedWorkingDirectory !== this.workingDirectory ||
      this.lastCommittedStartedAtMs !== startedAtMs ||
      this.lastCommittedInterrupted !== this.interruptNotified ||
      this.lastCommittedGenerating !== generating ||
      // During active runs we keep row churn minimal and stream live detail
      // from AKV/pubsub. Persist usage changes at terminal commit.
      (!generating && usageChanged)
    );
  }

  private shouldFullContentCommit({
    generating,
  }: {
    generating: boolean;
  }): boolean {
    // During active runs we render from AKV/pubsub and avoid chat-row churn.
    // Persist full message content only for terminal generating=false commits.
    return generating !== true;
  }

  private markCommitted(generating: boolean): void {
    this.lastCommittedWorkingDirectory = this.workingDirectory;
    this.lastCommittedThreadId = this.threadId;
    this.lastCommittedStartedAtMs = this.normalizeStartedAtMs(
      this.metadata.started_at_ms,
    );
    this.lastCommittedUsageJson = this.usageFingerprint();
    this.lastCommittedInterrupted = this.interruptNotified;
    this.lastCommittedGenerating = generating;
  }

  private terminalRowAlreadyPersisted(): boolean {
    try {
      if (!this.syncdb) return false;
      const current = this.findChatRow();
      if (current == null) return false;
      const generating = this.recordField<boolean>(current, "generating");
      if (generating !== false) return false;
      const history = this.historyToArray(this.recordField(current, "history"));
      const currentContent = history[0]?.content ?? "";
      const currentThreadId =
        this.recordField<string>(current, "acp_thread_id") ?? null;
      const currentStartedAtMs = this.normalizeStartedAtMs(
        this.recordField<number | string>(current, "acp_started_at_ms"),
      );
      const currentInterrupted =
        this.recordField<boolean>(current, "acp_interrupted") === true;
      let currentUsageJson = "null";
      try {
        currentUsageJson = JSON.stringify(
          this.recordField<any>(current, "acp_usage") ?? null,
        );
      } catch {
        currentUsageJson = "null";
      }
      return (
        currentContent === (this.content ?? "") &&
        this.recordField<string>(current, "acp_working_directory") ===
          this.workingDirectory &&
        currentThreadId === this.threadId &&
        currentStartedAtMs ===
          this.normalizeStartedAtMs(this.metadata.started_at_ms) &&
        currentInterrupted === this.interruptNotified &&
        currentUsageJson === this.usageFingerprint()
      );
    } catch (err) {
      logger.warn("failed to verify terminal chat row", {
        chatKey: this.chatKey,
        path: this.metadata.path,
        message_id: this.metadata.message_id,
        err,
      });
      return false;
    }
  }

  private resolveInlineCodeLinks(): InlineCodeLink[] | undefined {
    const content = this.content ?? "";
    if (!content.trim()) return undefined;
    if (this.inlineCodeLinksCache?.content === content) {
      return this.inlineCodeLinksCache.links.length
        ? this.inlineCodeLinksCache.links
        : undefined;
    }
    const links = resolveInlineCodeLinks({
      markdown: content,
      workspaceRoot: this.workspaceRoot,
      hostWorkspaceRoot: this.hostWorkspaceRoot,
    });
    this.inlineCodeLinksCache = { content, links };
    return links.length ? links : undefined;
  }

  private resolveChatFilePath(): string | undefined {
    const chatPath = `${this.metadata.path ?? ""}`.trim();
    if (!chatPath) return;
    if (path.isAbsolute(chatPath)) {
      const absolute = path.resolve(chatPath);
      const runtimeRelative = projectRuntimeHomeRelativePath(absolute);
      if (runtimeRelative != null && this.hostProjectRoot) {
        const projectRoot = path.resolve(this.hostProjectRoot);
        const resolved = path.resolve(projectRoot, runtimeRelative);
        if (
          resolved !== projectRoot &&
          !resolved.startsWith(`${projectRoot}${path.sep}`)
        ) {
          throw new Error(`chat path escapes project root: ${chatPath}`);
        }
        return resolved;
      }
      const workspaceRoot = this.workspaceRoot;
      const hostRoot = this.hostWorkspaceRoot;
      if (
        workspaceRoot &&
        hostRoot &&
        path.isAbsolute(workspaceRoot) &&
        path.isAbsolute(hostRoot) &&
        workspaceRoot !== hostRoot
      ) {
        const rel = path.relative(workspaceRoot, absolute);
        if (!rel.startsWith("..")) {
          return path.resolve(hostRoot, rel);
        }
      }
      return absolute;
    }
    const root = this.hostWorkspaceRoot ?? this.workspaceRoot;
    if (!root || !path.isAbsolute(root)) return;
    return path.resolve(root, chatPath);
  }

  private scheduleSyncdbSave({
    reason,
    generating,
    fullContent,
  }: {
    reason: "throttled" | "terminal-verify" | "dispose";
    generating: boolean;
    fullContent: boolean;
  }): Promise<void> {
    const saveTask = this.saveChain
      .catch(() => {})
      .then(async () => {
        if (this.syncdb == null) return;
        const saveStarted = performance.now();
        try {
          await this.syncdb.save();
          this.observePatchflowVersions("chat-save", {
            reason,
            generating,
            fullContent,
          });
          const saveDurationMs = performance.now() - saveStarted;
          if (saveDurationMs >= ACP_SYNCDB_SAVE_SLOW_MS) {
            logger.warn("chat syncdb save slow", {
              chatKey: this.chatKey,
              path: this.metadata.path,
              reason,
              generating,
              fullContent,
              events: this.events.length,
              durationMs: roundMs(saveDurationMs),
            });
          }
        } catch (err) {
          logger.warn("chat syncdb save failed", {
            chatKey: this.chatKey,
            reason,
            generating,
            fullContent,
            durationMs: roundMs(performance.now() - saveStarted),
            err,
          });
          if (this.noteProjectStorageFailure(err, `syncdb-save:${reason}`)) {
            throw err;
          }
        }
      });
    this.saveChain = saveTask;
    return saveTask;
  }

  private async waitForScheduledSyncdbSaves({
    throwOnProjectStorageFailure = false,
  }: {
    throwOnProjectStorageFailure?: boolean;
  } = {}): Promise<void> {
    if (
      this.syncdbError != null &&
      isProjectAcpStorageError(this.syncdbError)
    ) {
      if (throwOnProjectStorageFailure) {
        throw this.syncdbError;
      }
      return;
    }
    try {
      // Detached ACP workers can drain immediately after a turn finishes. If we
      // return before queued save() calls settle, the final generating=false
      // assistant row can be lost even though the thread-state row reached
      // "complete" in memory.
      await this.saveChain;
    } catch (err) {
      // Individual save failures are already logged in scheduleSyncdbSave.
      if (
        throwOnProjectStorageFailure &&
        (this.noteProjectStorageFailure(err, "syncdb-save-wait") ||
          isProjectAcpStorageError(err))
      ) {
        throw err;
      }
    }
  }

  private commitNow(
    generating: boolean,
    reason: "throttled" | "terminal-verify" | "dispose" = "throttled",
  ): boolean {
    if (this.closed || this.syncdbError) return false;
    if (!this.syncdb) {
      logger.warn("chat stream writer commit skipped: syncdb not ready", {
        chatKey: this.chatKey,
        reason,
      });
      return false;
    }
    const fullContent = this.shouldFullContentCommit({
      generating,
    });
    const metadataDelta = this.hasMetadataDelta(generating);
    if (!fullContent && !metadataDelta) {
      return true;
    }
    const started = performance.now();
    try {
      this.syncdb.set(
        fullContent
          ? this.buildChatUpdate(generating)
          : this.buildChatMetadataUpdate(generating),
      );
      this.syncdb.commit();
      this.markCommitted(generating);
      this.markIntegrityDirty(
        `chat-commit:${reason}:${fullContent ? "full" : "meta"}`,
      );
      this.observePatchflowVersions("chat-commit", {
        reason,
        generating,
        fullContent,
      });
    } catch (err) {
      logger.warn("chat syncdb commit failed", {
        chatKey: this.chatKey,
        reason,
        generating,
        fullContent,
        err,
      });
      this.noteProjectStorageFailure(err, `syncdb-commit:${reason}`);
      return false;
    }
    const syncDurationMs = performance.now() - started;
    if (syncDurationMs >= ACP_COMMIT_SLOW_MS) {
      logger.warn("chat syncdb commit slow", {
        chatKey: this.chatKey,
        path: this.metadata.path,
        reason,
        generating,
        fullContent,
        metadataDelta,
        events: this.events.length,
        contentLength: this.content.length,
        durationMs: roundMs(syncDurationMs),
      });
    }
    void this.scheduleSyncdbSave({
      reason,
      generating,
      fullContent,
    });
    return true;
  }

  private async ensureTerminalChatCommitApplied(
    source: "summary" | "error",
  ): Promise<void> {
    if (this.closed || this.syncdbError || !this.syncdb) return;
    let lastGenerating: boolean | undefined;
    for (let i = 0; i < TERMINAL_CHAT_VERIFY_DELAYS_MS.length; i++) {
      const delayMs = TERMINAL_CHAT_VERIFY_DELAYS_MS[i];
      if (delayMs > 0) {
        await sleep(delayMs);
      }
      if (this.closed || this.syncdbError || !this.syncdb) return;
      try {
        const current = this.findChatRow();
        lastGenerating = this.recordField<boolean>(current, "generating");
      } catch (err) {
        logger.warn(
          "chat syncdb readback failed during terminal verification",
          {
            chatKey: this.chatKey,
            source,
            attempt: i + 1,
            err,
          },
        );
      }
      if (lastGenerating === false) {
        if (i > 0) {
          acpFinalizeRecoveredAfterRetryCount += 1;
          logger.warn(
            "chat terminal state recovered after verification retry",
            {
              chatKey: this.chatKey,
              source,
              attempts: i + 1,
            },
          );
        }
        return;
      }
      this.commitNow(false, "terminal-verify");
    }
    acpFinalizeMismatchCount += 1;
    logger.warn("chat terminal verification failed; chat remains generating", {
      chatKey: this.chatKey,
      source,
      events: this.events.length,
      finishedBy: this.finishedBy,
      lastGenerating,
      retries: TERMINAL_CHAT_VERIFY_DELAYS_MS.length,
    });
  }

  private commit = throttle((generating: boolean): void => {
    this.lastActivityAt = Date.now();
    this.heartbeatLease();
    const content = this.content ?? "";
    logger.debug("commit", {
      generating,
      closed: this.closed,
      contentLength: content.length,
      contentPreview: content.slice(0, 160),
      events: this.events.length,
      metadata: redactChatForLog(this.metadata),
    });
    this.commitNow(generating, "throttled");
  }, COMMIT_INTERVAL);

  dispose(forceImmediate: boolean = false): void {
    if (this.closed) return;

    // If we've already finished the turn, delay dispose slightly to let
    // the final generating=false write propagate unless explicitly forced.
    // This works around a known race in @cocalc/sync (src/packages/sync)
    // where very fast true→false toggles can be dropped; the delay gives
    // the final state a chance to land. Remove once the sync bug is fixed.
    if (!forceImmediate && this.finished) {
      if (this.disposeTimer) return;
      this.disposeTimer = setTimeout(() => this.dispose(true), 1500);
      return;
    }

    if (this.disposeTimer) {
      clearTimeout(this.disposeTimer);
      this.disposeTimer = undefined;
    }

    // Finalize paths cancel the lease heartbeat, but dispose should not rely
    // on that side effect. A writer can reach dispose after terminal handling
    // and still have a trailing throttle timer pending.
    this.heartbeatLease.cancel();
    if (this.leaseHeartbeatTimer != null) {
      clearInterval(this.leaseHeartbeatTimer);
      this.leaseHeartbeatTimer = undefined;
    }

    if (!this.leaseFinalized) {
      const reason = this.finished
        ? "disposed after finished turn"
        : this.interruptNotified
          ? INTERRUPT_STATUS_TEXT
          : "writer disposed before terminal payload";
      if (!this.finished) {
        this.setThreadState(this.interruptNotified ? "interrupted" : "error");
      }
      this.finalizeLease("aborted", reason);
    }

    if (!this.finished || !this.terminalRowAlreadyPersisted()) {
      this.commitNow(false, "dispose");
    }
    this.commit.flush();
    this.closed = true;
    this.cancelLogSaveTimer();
    this.startTimeTravelDispose();
    chatWritersByChatKey.delete(this.chatKey);
    logWriterCounts("dispose", { chatKey: this.chatKey });
    for (const key of this.threadKeys) {
      const scopedKey = projectThreadKey(this.metadata.project_id, key);
      const writer = chatWritersByThreadId.get(scopedKey);
      if (writer === this) {
        chatWritersByThreadId.delete(scopedKey);
        logWriterCounts("dispose-thread", { threadId: key });
      }
    }
    this.threadKeys.clear();
    this.disposePromise = (async () => {
      try {
        await this.liveLogBatcher.close();
      } catch {
        // ignore
      }
      try {
        await this.livePreviewBatcher.close();
      } catch {
        // ignore
      }
      try {
        await this.persistLog();
      } catch {
        // ignore
      }
      if (this.ownsLogStore) {
        // akv() takes a reference on a cached persist stream client; release
        // it, or that client lives as long as this worker process.
        try {
          this.logStore?.close();
        } catch (err) {
          logger.warn("failed to close acp log store", err);
        }
      }
      try {
        this.liveLogStream?.close();
      } catch (err) {
        logger.warn("failed to close live acp log stream", err);
      }
      try {
        this.livePreviewStream?.close();
      } catch (err) {
        logger.warn("failed to close live acp preview stream", err);
      }
      try {
        await this.waitForScheduledSyncdbSaves();
        await this.syncdbPromise;
        if (
          !(
            this.syncdbError != null &&
            isProjectAcpStorageError(this.syncdbError)
          )
        ) {
          await this.syncdb!.save();
          await this.saveChatFileToDisk("dispose", { onlyIfUnsaved: true });
        }
      } catch (err) {
        logger.warn("failed to save chat syncdb", err);
      }
      try {
        if (this.usePool) {
          // Only a writer that got a pooled SyncDB holds a reference; an
          // early dispose before a failed acquire must not release another
          // caller's.
          await this.releasePooledSyncdb();
        } else {
          await this.syncdb!.close();
        }
      } catch (err) {
        logger.warn("failed to close chat syncdb", err);
      }
    })();
  }

  async waitUntilDisposed(): Promise<void> {
    while (this.disposeTimer != null && !this.closed) {
      await sleep(25);
    }
    try {
      await this.disposePromise;
    } catch {
      // Disposal failures are logged at the source.
    }
  }

  addLocalEvent(event: AcpStreamEvent): void {
    if (this.closed) return;
    void (async () => {
      await this.ready;
      if (this.closed || this.syncdbError) return;
      const message: AcpStreamMessage = {
        type: "event",
        event,
        seq: this.seq++,
        time: Date.now(),
      };
      this.processPayload(message, { persist: true });
      this.scheduleLogCheckpoint(message);
    })();
  }

  private handleAgentEvent(event: AcpStreamEvent): void {
    if (!this.timeTravel) return;
    const turnId = this.metadata.message_date;
    if (event.type === "file") {
      if (event.operation === "read") {
        this.trackTimeTravelOperation("read", event.path, () =>
          this.timeTravel?.recordRead(event.path, turnId),
        );
      } else {
        this.trackTimeTravelOperation("write", event.path, () =>
          this.timeTravel?.recordWrite(event.path, turnId),
        );
      }
      return;
    }
    if (event.type === "diff") {
      this.trackTimeTravelOperation("write", event.path, () =>
        this.timeTravel?.recordWrite(event.path, turnId),
      );
    }
  }

  private trackTimeTravelOperation(
    operation: "read" | "write" | "finalize",
    path: string,
    action: () => Promise<void> | undefined,
  ): void {
    if (!this.timeTravel) return;
    const op = (async () => {
      try {
        await action();
      } catch (err) {
        logger.warn("agent-tt operation failed", {
          chatKey: this.chatKey,
          operation,
          path,
          err,
        });
      }
    })();
    this.timeTravelOps.add(op);
    void op.finally(() => {
      this.timeTravelOps.delete(op);
    });
  }

  private startTimeTravelDispose(): void {
    if (!this.timeTravel || this.timeTravelDisposePromise != null) return;
    const pending = [...this.timeTravelOps];
    if (pending.length > 0) {
      logger.debug("chat writer dispose waiting for agent-tt operations", {
        chatKey: this.chatKey,
        pendingOps: pending.length,
      });
    }
    const timeTravel = this.timeTravel;
    this.timeTravelDisposePromise = (async () => {
      if (pending.length > 0) {
        await Promise.allSettled(pending);
      }
      await timeTravel.dispose();
    })()
      .catch((err) => {
        logger.warn("failed to dispose agent-tt recorder", {
          chatKey: this.chatKey,
          err,
        });
      })
      .finally(() => {
        this.timeTravelOps.clear();
        this.timeTravelDisposePromise = undefined;
      });
  }

  notifyInterruptRequested(text: string): void {
    // ACP session/cancel is a notification, not a confirmation. Wait for the
    // cancelled stop reason; a timeout/process loss must retain its uncertainty.
    if (this.runtimeKind !== "acp") this.notifyInterrupted(text);
  }

  notifyInterrupted(text: string): void {
    if (this.interruptNotified) return;
    this.interruptNotified = true;
    if (
      this.contentBeforeInterrupt == null &&
      typeof this.content === "string" &&
      this.content.trim().length > 0
    ) {
      this.contentBeforeInterrupt = this.content;
    }
    this.interruptedMessage = text;
    if (!this.content || this.content.trim().length === 0) {
      this.content = text;
    }
    this.content =
      appendInterruptedNoticeToContent(
        getInterruptedResponseMarkdown(this.events, text) ?? this.content,
        text,
      ) ?? text;
    this.finishedBy = "interrupt";
    this.setThreadState("interrupted");
    this.commitNow(false, "throttled");
  }

  getKnownThreadIds(): string[] {
    const ids: string[] = [];
    if (this.threadId) ids.push(this.threadId);
    if (this.sessionKey) ids.push(this.sessionKey);
    return Array.from(new Set(ids));
  }

  memoryCounts() {
    return {
      finished: this.finished,
      events: this.events.length,
      logBytes: this.logBytes,
    };
  }

  watchdogSnapshot() {
    const started = performance.now();
    const timeTravelStats = this.timeTravel?.debugStats();
    const integrityRecomputed = this.refreshIntegritySnapshot("watchdog");
    const integrity = this.integritySnapshot.counters;
    const nowMs = Date.now();
    const integrityAgeMs =
      this.integritySnapshot.computedAtMs > 0
        ? Math.max(0, nowMs - this.integritySnapshot.computedAtMs)
        : undefined;
    const watchdogDurationMs = performance.now() - started;
    if (watchdogDurationMs >= ACP_WATCHDOG_SNAPSHOT_SLOW_MS) {
      logger.warn("chat watchdog snapshot slow", {
        chatKey: this.chatKey,
        path: this.metadata.path,
        events: this.events.length,
        finished: this.finished,
        durationMs: roundMs(watchdogDurationMs),
        integrityRecomputed,
        integrityDurationMs: roundMs(this.integritySnapshot.durationMs),
        integrityRowCount: this.integritySnapshot.rowCount,
        integrityDirty: this.integritySnapshot.dirty,
        integrityAgeMs,
      });
    }
    return {
      chatKey: this.chatKey,
      path: this.metadata.path,
      messageDate: this.metadata.message_date,
      events: this.events.length,
      finished: this.finished,
      closed: this.closed,
      disposeScheduled: this.disposeTimer != null,
      hasSyncdbError: this.syncdbError != null,
      threadIds: this.getKnownThreadIds(),
      integrity,
      watchdog: {
        durationMs: roundMs(watchdogDurationMs),
        integrityRecomputed,
        integrityDirty: this.integritySnapshot.dirty,
        integrityAgeMs,
        integrityDurationMs: roundMs(this.integritySnapshot.durationMs),
        integrityRowCount: this.integritySnapshot.rowCount,
        integrityRecomputeCount: this.integritySnapshot.recomputeCount,
        integrityLastReason: this.integritySnapshot.lastReason,
      },
      timeTravel:
        timeTravelStats == null
          ? undefined
          : {
              ...timeTravelStats,
              pendingOps: this.timeTravelOps.size,
              disposePending: this.timeTravelDisposePromise != null,
            },
      patchflow: this.patchflowBudgetSnapshot(),
    };
  }

  private registerThreadKey(key: string): void {
    if (!key) return;
    this.lastActivityAt = Date.now();
    this.threadKeys.add(key);
    chatWritersByThreadId.set(
      projectThreadKey(this.metadata.project_id, key),
      this,
    );
    logWriterCounts("register-thread", { threadId: key });
    try {
      updateAcpTurnLeaseSessionId({
        key: this.leaseKey(),
        session_id: key,
      });
    } catch (err) {
      logger.debug("failed to persist acp turn session id", {
        chatKey: this.chatKey,
        key,
        err,
      });
    }
    this.heartbeatLease();
  }

  private getLogStore(): AKV<AcpStreamMessage[]> {
    if (this.logStore) return this.logStore;
    this.ownsLogStore = true;
    this.logStore = akv<AcpStreamMessage[]>({
      project_id: this.metadata.project_id,
      name: this.logStoreName,
      client: this.client,
    });
    return this.logStore;
  }

  private async getLiveLogStream(): Promise<
    AStream<AcpStreamMessage | AcpStreamMessage[]>
  > {
    if (this.liveLogStream) return this.liveLogStream;
    if (this.liveLogInitPromise) return await this.liveLogInitPromise;
    this.liveLogInitPromise = (async () => {
      const stream = astream<AcpStreamMessage>({
        project_id: this.metadata.project_id,
        name: this.liveLogStreamName,
        client: this.client,
        ephemeral: true,
      });
      await stream.config({
        max_bytes: ACP_LIVE_LOG_MAX_BYTES,
        max_msgs: ACP_LIVE_LOG_MAX_MSGS,
        discard_policy: "old",
      });
      this.liveLogStream = stream;
      return stream;
    })();
    try {
      return await this.liveLogInitPromise;
    } finally {
      this.liveLogInitPromise = undefined;
    }
  }

  private async getLivePreviewStream(): Promise<
    AStream<AcpStreamMessage | AcpStreamMessage[]>
  > {
    if (this.livePreviewStream) return this.livePreviewStream;
    if (this.livePreviewInitPromise) return await this.livePreviewInitPromise;
    this.livePreviewInitPromise = (async () => {
      const stream = astream<AcpStreamMessage>({
        project_id: this.metadata.project_id,
        name: this.livePreviewStreamName,
        client: this.client,
        ephemeral: true,
      });
      await stream.config({
        max_bytes: ACP_LIVE_LOG_MAX_BYTES,
        max_msgs: ACP_LIVE_LOG_MAX_MSGS,
        discard_policy: "old",
      });
      this.livePreviewStream = stream;
      return stream;
    })();
    try {
      return await this.livePreviewInitPromise;
    } finally {
      this.livePreviewInitPromise = undefined;
    }
  }

  private createLiveLogBatcher(): AdaptiveAsyncBatcher<AcpStreamMessage> {
    return createAdaptiveAsyncBatcher<AcpStreamMessage>({
      minDelayMs: ACP_LIVE_LOG_BATCH_MIN_MS,
      maxDelayMs: ACP_LIVE_LOG_BATCH_MAX_MS,
      ewmaAlpha: ACP_LIVE_LOG_BATCH_EWMA_ALPHA,
      latencyMultiplier: ACP_LIVE_LOG_BATCH_LATENCY_MULTIPLIER,
      maxItems: ACP_LIVE_LOG_BATCH_MAX_EVENTS,
      // The stream would drop older messages than these anyway.  They are in
      // the saved log.
      maxWaitingBatches: ACP_LIVE_LOG_MAX_MSGS,
      maxWaitingBytes: ACP_LIVE_LOG_MAX_BYTES,
      onDropWaiting: (dropped) => {
        this.liveLogDrops += 1;
        if (this.liveLogDrops % 100 === 1) {
          logger.warn("acp live log publish too slow; dropped the oldest", {
            chatKey: this.chatKey,
            path: this.metadata.path,
            drops: this.liveLogDrops,
            ...dropped,
          });
        }
      },
      flush: async (batch) => {
        this.liveLogMessages += 1;
        if (
          this.liveLogMessages - this.savedLiveLogMessages >=
          ACP_LOG_SAVE_LIMITS.maxUnsavedMessages
        ) {
          // Messages are counted here, which can be long after their events
          // arrived, and maybe no more events come to plan the save.
          this.planLogSave();
        }
        try {
          const stream = await this.getLiveLogStream();
          await stream.publish(batch.length === 1 ? batch[0] : batch);
        } catch (err) {
          logger.debug("failed to publish live acp log event", {
            chatKey: this.chatKey,
            path: this.metadata.path,
            seqStart: batch[0]?.seq,
            seqEnd: batch.at(-1)?.seq,
            batchSize: batch.length,
            err,
          });
        }
      },
      onFlushComplete: ({
        batchSize,
        durationMs,
        nextDelayMs,
        estimatedLatencyMs,
      }) => {
        if (durationMs < ACP_LIVE_LOG_PUBLISH_SLOW_MS) {
          return;
        }
        logger.warn("acp live log publish slow", {
          chatKey: this.chatKey,
          path: this.metadata.path,
          events: this.events.length,
          batchSize,
          durationMs: roundMs(durationMs),
          nextDelayMs,
          estimatedLatencyMs:
            estimatedLatencyMs == null
              ? undefined
              : roundMs(estimatedLatencyMs),
        });
      },
    });
  }

  private createLivePreviewBatcher(): AdaptiveAsyncBatcher<AcpStreamMessage> {
    return createAdaptiveAsyncBatcher<AcpStreamMessage>({
      minDelayMs: ACP_LIVE_LOG_BATCH_MIN_MS,
      // Preview snapshots are the user-visible transcript. Unlike the full
      // activity log, they are cumulative and compacted to the latest value,
      // so persistence latency must not make the final token wait for the
      // activity stream's much larger adaptive batching window.
      maxDelayMs: ACP_LIVE_PREVIEW_BATCH_MAX_MS,
      ewmaAlpha: ACP_LIVE_LOG_BATCH_EWMA_ALPHA,
      latencyMultiplier: ACP_LIVE_LOG_BATCH_LATENCY_MULTIPLIER,
      maxItems: ACP_LIVE_LOG_BATCH_MAX_EVENTS,
      compact: (items) =>
        compactLivePreviewBatch(items, ACP_LIVE_PREVIEW_MAX_WAITING),
      flush: async (batch) => {
        await this.publishLivePreviewBatch(batch);
      },
      onFlushComplete: ({
        batchSize,
        durationMs,
        nextDelayMs,
        estimatedLatencyMs,
      }) => {
        if (durationMs < ACP_LIVE_LOG_PUBLISH_SLOW_MS) {
          return;
        }
        logger.warn("acp live preview publish slow", {
          chatKey: this.chatKey,
          path: this.metadata.path,
          events: this.events.length,
          batchSize,
          durationMs: roundMs(durationMs),
          nextDelayMs,
          estimatedLatencyMs:
            estimatedLatencyMs == null
              ? undefined
              : roundMs(estimatedLatencyMs),
        });
      },
    });
  }

  private async publishLivePreviewBatch(
    batch: AcpStreamMessage[],
  ): Promise<void> {
    let attempt = 0;
    while (true) {
      try {
        const stream = await this.getLivePreviewStream();
        await stream.publish(batch.length === 1 ? batch[0] : batch);
        if (attempt > 0) {
          logger.info("live acp preview publish recovered", {
            chatKey: this.chatKey,
            path: this.metadata.path,
            seqStart: batch[0]?.seq,
            seqEnd: batch.at(-1)?.seq,
            batchSize: batch.length,
            attempts: attempt + 1,
          });
        }
        return;
      } catch (err) {
        attempt += 1;
        // Recreate the producer after a transport failure instead of keeping a
        // stale AStream handle. The ordered batcher holds later snapshots until
        // this cumulative preview snapshot has been published successfully.
        try {
          this.livePreviewStream?.close();
        } catch {
          // ignore
        }
        this.livePreviewStream = undefined;
        this.livePreviewInitPromise = undefined;
        const retryMs = Math.min(
          ACP_LIVE_PREVIEW_RETRY_MAX_MS,
          ACP_LIVE_PREVIEW_RETRY_MIN_MS * 2 ** Math.min(attempt - 1, 8),
        );
        const details = {
          chatKey: this.chatKey,
          path: this.metadata.path,
          seqStart: batch[0]?.seq,
          seqEnd: batch.at(-1)?.seq,
          batchSize: batch.length,
          attempt,
          retryMs,
          err,
        };
        if (attempt === 1 || attempt % 5 === 0) {
          logger.warn("failed to publish live acp preview; retrying", details);
        } else {
          logger.debug("failed to publish live acp preview; retrying", details);
        }
        // The live preview is ephemeral. Once the turn is terminal, the
        // durable chat row must take priority over retrying a failed preview
        // transport; otherwise this flush can consume the entire terminal
        // storage budget and leave the message marked as generating.
        if (this.closed || this.finished) return;
        await sleep(retryMs);
      }
    }
  }

  private publishLiveLog(event: AcpStreamMessage, bytes: number): void {
    if (this.closed) return;
    const shouldFlushNow =
      event.type === "status" ||
      event.type === "summary" ||
      event.type === "error";
    this.liveLogBatcher.add(event, {
      flush: shouldFlushNow,
      size: bytes,
    });
  }

  private publishLivePreview(event: AcpStreamMessage): void {
    if (this.closed) return;
    if (event.type === "summary" || event.type === "error") {
      this.livePreviewBatcher.add(event, { flush: true });
      return;
    }
    if (event.type === "status") {
      if (this.livePreviewText) {
        this.livePreviewMessageBoundary = true;
        // Status is transport/control-plane information. Once manager text has
        // started, publishing every repeated "running" status turns each Codex
        // agent-message item into a separate inline activity block. Keep the
        // paragraph boundary in the cumulative text, but leave raw statuses in
        // the full activity stream only. Flush trailing manager text before
        // the status can become visible in the full activity stream.
        this.livePreviewBatcher.startFlush();
        return;
      }
      this.livePreviewBatcher.add(event, { flush: true });
      return;
    }
    // The preview stream is the small, authoritative source for inline chat
    // rendering. Keep the full log as raw ACP events, but publish preview
    // messages as cumulative agent-text snapshots so the frontend never has to
    // infer paragraph boundaries from raw transport chunk boundaries.
    const phase = this.turnPhase.observe(event);
    if (phase)
      this.livePreviewBatcher.add(phase.message, { flush: phase.changed });
    if (event.type === "event" && event.event.type === "message") {
      const preview = this.buildLivePreviewMessage(event);
      if (preview) {
        this.livePreviewBatcher.add(preview, {
          flush: event.event.delta !== true,
        });
      }
      return;
    }
    if (event.type === "event" && event.event.type === "thinking") {
      // The agent's reasoning is shown inline (muted, collapsed); a reply
      // can be entirely in it. The client places it between messages.
      this.livePreviewBatcher.add(event);
      return;
    }
    if (event.type === "event" && event.event.type === "subagent") {
      // Subagent lifecycle is small but user-visible cost state. Keep it in
      // the lightweight projection without exposing raw tools or commands.
      this.livePreviewBatcher.add(event, { flush: true });
      return;
    }
    if (event.type === "event" && event.event.type === "peerMessage") {
      this.livePreviewBatcher.add(event, { flush: true });
      return;
    }
    if (event.type === "event" && event.event.type === "usage_warning") {
      // The turn's notice that the account is near its included-AI limit is
      // shown under the status chip while the turn runs, from this stream.
      this.livePreviewBatcher.add(event, { flush: true });
      return;
    }
    if (event.type === "event" && this.livePreviewText) {
      // The complete activity stream can publish tool and reasoning events
      // independently. Flush text queued before that activity so the inline
      // transcript does not visibly trail the activity drawer.
      this.livePreviewBatcher.startFlush();
    }
  }

  private buildLivePreviewMessage(
    event: AcpStreamMessage,
  ): AcpStreamMessage | undefined {
    if (event.type !== "event" || event.event.type !== "message") {
      return undefined;
    }
    const text = event.event.text;
    if (typeof text !== "string" || text.length === 0) return undefined;
    if (event.event.delta === true) {
      const startsNewParagraph =
        this.livePreviewMessageBoundary && this.livePreviewText.length > 0;
      this.livePreviewText += startsNewParagraph
        ? `\n\n${text.replace(/^\s+/, "")}`
        : text;
    } else {
      if (
        this.livePreviewMessageBoundary &&
        this.livePreviewText &&
        !text.startsWith(this.livePreviewText)
      ) {
        this.livePreviewText = `${this.livePreviewText}\n\n${text.replace(/^\s+/, "")}`;
      } else {
        const progressive = mergeProgressiveMessageText(
          this.livePreviewText,
          text,
          {
            previousHasDelta: false,
            nextIsDelta: false,
          },
        );
        this.livePreviewText =
          progressive ??
          (this.livePreviewText ? `${this.livePreviewText}\n\n${text}` : text);
      }
    }
    this.livePreviewMessageBoundary = false;
    return {
      ...event,
      event: {
        ...event.event,
        text: this.livePreviewText,
        delta: false,
      },
    };
  }

  private async waitForLiveLogFlush(): Promise<void> {
    await this.liveLogBatcher.flush();
  }

  private async waitForLivePreviewFlush(): Promise<void> {
    await this.livePreviewBatcher.flush();
  }

  private async persistLog(): Promise<void> {
    if (this.events.length === 0) return;
    const persist = this.logPersistChain
      .catch(() => {
        // Earlier best-effort checkpoints must not prevent the terminal persist.
      })
      .then(() => this.persistLogNow());
    this.logPersistChain = persist;
    return await persist;
  }

  private scheduleLogCheckpoint(message: AcpStreamMessage): void {
    if (message.type === "summary" || message.type === "error") return;
    this.planLogSave();
  }

  private cancelLogSaveTimer(): void {
    if (this.logSaveTimer == null) return;
    clearTimeout(this.logSaveTimer);
    this.logSaveTimer = undefined;
  }

  // Saves the log if that is due, or else sets a timer for when it is, so that
  // what arrived is also saved if nothing more arrives. Called for each event,
  // when a save ends and when many live stream messages are unsaved. The turn's
  // end saves the log on its own.
  private planLogSave(): void {
    if (
      this.finished ||
      this.closed ||
      this.events.length === 0 ||
      this.pendingLogCheckpoint
    ) {
      return;
    }
    this.cancelLogSaveTimer();
    const delayMs = logSaveDelayMs(
      {
        now: Date.now(),
        lastSaveEndedAt: this.lastLogSaveEndedAt,
        lastSaveDurationMs: this.lastLogSaveDurationMs,
        lastSaveFailed: this.lastLogSaveFailed,
        logBytes: this.logBytes,
        unsavedBytes: this.logBytes - this.savedLogBytes,
        unsavedEvents: this.logEventCount - this.savedLogEventCount,
        unsavedMessages: this.liveLogMessages - this.savedLiveLogMessages,
        unsavedOnlyInMemory:
          this.lastUnqueuedLogEvent > this.savedLogEventCount,
      },
      ACP_LOG_SAVE_LIMITS,
    );
    if (delayMs == null) return;
    if (delayMs > 0) {
      this.logSaveTimer = setTimeout(() => {
        this.logSaveTimer = undefined;
        this.planLogSave();
      }, delayMs);
      this.logSaveTimer.unref?.();
      return;
    }
    this.pendingLogCheckpoint = true;
    const persist = this.logPersistChain
      .catch(() => {
        // Keep checkpoint failures isolated and let later persists proceed.
      })
      .then(() => this.persistLogNow())
      .catch((err) => {
        logger.warn("failed to checkpoint acp log", {
          chatKey: this.chatKey,
          path: this.metadata.path,
          logKey: this.logKey,
          events: this.events.length,
          err,
        });
      })
      .finally(() => {
        this.pendingLogCheckpoint = false;
        this.planLogSave();
      });
    this.logPersistChain = persist;
  }

  private async persistLogNow(): Promise<void> {
    if (this.events.length === 0) return;
    if (this.savedEvents === this.events) {
      // Only events that the log does not show arrived, e.g. usage.
      this.noteLogSaved(this.logSaveSnapshot());
      return;
    }
    const saveStarted = Date.now();
    this.lastLogSaveFailed = true;
    try {
      await this.writeLog();
      this.lastLogSaveFailed = false;
    } finally {
      // A failed save also waits before the next one.
      this.lastLogSaveEndedAt = Date.now();
      this.lastLogSaveDurationMs = this.lastLogSaveEndedAt - saveStarted;
    }
  }

  private logSaveSnapshot() {
    const { events, logBytes, logEventCount, liveLogMessages } = this;
    return { events, logBytes, logEventCount, liveLogMessages };
  }

  private noteLogSaved(
    saved: ReturnType<ChatStreamWriter["logSaveSnapshot"]>,
  ): void {
    this.savedEvents = saved.events;
    this.savedLogBytes = saved.logBytes;
    this.savedLogEventCount = saved.logEventCount;
    this.savedLiveLogMessages = saved.liveLogMessages;
  }

  private async writeLog(): Promise<void> {
    const store = this.getLogStore();
    let lastError: unknown;
    for (
      let attempt = 0;
      attempt < ACP_LOG_PERSIST_RETRY_DELAYS_MS.length;
      attempt++
    ) {
      const delayMs = ACP_LOG_PERSIST_RETRY_DELAYS_MS[attempt];
      if (delayMs > 0) {
        await sleep(delayMs);
      }
      try {
        const started = performance.now();
        // Events can arrive while this waits: note what is being saved.
        const saving = this.logSaveSnapshot();
        await store.set(this.logKey, saving.events);
        this.noteLogSaved(saving);
        const durationMs = performance.now() - started;
        if (durationMs >= ACP_LOG_PERSIST_SLOW_MS) {
          logger.warn("acp final log persist slow", {
            chatKey: this.chatKey,
            path: this.metadata.path,
            events: this.events.length,
            durationMs: roundMs(durationMs),
          });
        }
        return;
      } catch (err) {
        lastError = err;
        logger.warn("failed to persist acp log", {
          chatKey: this.chatKey,
          path: this.metadata.path,
          logKey: this.logKey,
          events: this.events.length,
          attempt: attempt + 1,
          attempts: ACP_LOG_PERSIST_RETRY_DELAYS_MS.length,
          err,
        });
        this.noteProjectStorageFailure(err, "activity-log-persist", {
          chatStore: false,
        });
      }
    }
    throw lastError ?? new Error("failed to persist ACP activity log");
  }

  // Persist fields in the dedicated thread-config record so finalize/recovery
  // never mutates chat message rows.
  private async patchThreadConfig(
    patch: Record<string, unknown>,
    required = false,
    // Checked synchronously with the write; false skips it.
    stillValid?: () => boolean,
  ): Promise<void> {
    await this.ready;
    if (this.closed || !this.syncdb) {
      if (required)
        throw Error("Chat closed before goal change could be saved");
      return;
    }
    try {
      const threadId = this.resolvedThreadId();
      if (!threadId) {
        logger.warn("patchThreadConfig skipped: missing thread_id", {
          chatKey: this.chatKey,
          message_id: this.metadata.message_id,
        });
        if (required)
          throw Error("Missing chat thread identity for goal change");
        return;
      }
      if (stillValid && !stillValid()) return;
      const threadCfgCurrent = preferredThreadConfigRow(this.syncdb, threadId);
      const base = this.toPlainRecord(threadCfgCurrent);
      replaceThreadScopedRow(this.syncdb, THREAD_CONFIG_EVENT, threadId, {
        ...base,
        ...threadConfigMetadataPatch({
          thread_id: threadId,
          updated_at: new Date().toISOString(),
          updated_by: this.approverAccountId,
        }),
        ...patch,
      });
      this.syncdb.commit();
      this.markIntegrityDirty("thread-config");
      this.observePatchflowVersions("thread-config");
      await this.syncdb.save();
      this.observePatchflowVersions("thread-config:save");
    } catch (err) {
      logger.debug("patchThreadConfig failed", err);
      if (required) throw err;
    }
  }

  public async persistSessionId(
    sessionId: string,
    forkMessageId?: string,
  ): Promise<void> {
    await this.ready;
    if (this.closed || !this.syncdb) return;
    const threadId = this.resolvedThreadId();
    if (!threadId) return;
    // Once the context was cleared after this turn started, its session
    // belongs to the old context: saving it would make the next turn resume it.
    const sameContext = () => !this.contextClearedSinceStart();
    const currentRow = preferredThreadConfigRow(this.syncdb, threadId);
    if (this.runtimeKind === "acp") {
      const forkPoint: any = this.toPlainRecord(
        this.recordField(currentRow, "agent_session_fork_point"),
      );
      const newForkPoint =
        forkMessageId &&
        (forkPoint?.session_id !== sessionId ||
          forkPoint?.message_id !== forkMessageId);
      if (
        this.recordField(currentRow, "agent_session_id") !== sessionId ||
        newForkPoint
      )
        await this.patchThreadConfig(
          {
            agent_session_id: sessionId,
            agent_session_generation: this.contextGeneration,
            ...(newForkPoint
              ? {
                  agent_session_fork_point: {
                    session_id: sessionId,
                    message_id: forkMessageId,
                  },
                }
              : {}),
          },
          false,
          sameContext,
        );
      return;
    }
    const currentConfig = this.recordField<any>(currentRow, "acp_config");
    const currentConfigObj =
      currentConfig && typeof currentConfig.toJS === "function"
        ? currentConfig.toJS()
        : (currentConfig ?? {});
    if (currentConfigObj?.sessionId === sessionId) return;
    await this.patchThreadConfig(
      {
        acp_config: {
          ...(currentConfigObj as Record<string, unknown>),
          sessionId,
        },
        // A clear can merge with this save on another branch; the tag keeps
        // the old session from counting in the new context.
        agent_session_generation: this.contextGeneration,
      },
      false,
      sameContext,
    );
  }

  public readPendingGoal = (): CodexGoalCommand | undefined => {
    if (this.closed || !this.syncdb) return;
    const threadId = this.resolvedThreadId();
    if (!threadId) return;
    const row = preferredThreadConfigRow(this.syncdb, threadId);
    const command = this.toPlainRecord(
      this.recordField(row, "acp_goal_request"),
    ) as unknown as CodexGoalCommand;
    const ack = this.toPlainRecord(this.recordField(row, "acp_goal_ack"));
    if (!command?.id || command.id === ack?.id) return;
    return command;
  };

  public getLatestSummaryText(): string | undefined {
    const latest = getLatestSummaryText(this.events);
    if (typeof latest !== "string") return undefined;
    const trimmed = latest.trim();
    return trimmed.length ? trimmed : undefined;
  }

  public wasInterrupted(): boolean {
    return this.interruptNotified === true;
  }

  public getTerminalState(): "completed" | "error" | "interrupted" | undefined {
    switch (this.finishedBy) {
      case "error":
        return "error";
      case "interrupt":
        return "interrupted";
      case "summary":
        return "completed";
      default:
        return undefined;
    }
  }

  public getTerminalErrorText(): string | undefined {
    return this.lastErrorText ?? undefined;
  }
}

function normalizeSummaryText(text: string | null | undefined): string {
  if (typeof text !== "string") return "";
  return replaceAngleTags(text, " ").replace(/\s+/g, " ").trim().toLowerCase();
}

function looksLikeErrorEcho(
  summaryText: string,
  errorText: string | null | undefined,
): boolean {
  const summary = normalizeSummaryText(summaryText);
  const error = normalizeSummaryText(errorText);
  if (!summary || !error) return false;
  if (summary === error) return true;
  return summary.includes(error) || error.includes(summary);
}

function stripKnownAcpErrorNoise(text: string): string {
  return text
    .replace(/\u001b\[[0-9;]*m/g, "")
    .replace(
      /\s*time="[^"]+"\s+level=warning\s+msg="(?:The cgroupv2 manager is set to systemd but there is no systemd user session available|For using systemd, you may need to log in using a user session|Alternatively, you can enable lingering with: [^"]+|Falling back to --cgroup-manager=cgroupfs)"/g,
      "",
    )
    .replace(/\s+/g, " ")
    .trim();
}

function isUsageLimitError(text: string): boolean {
  const normalized = text.toLowerCase();
  return (
    normalized.includes("llm usage limit") ||
    normalized.includes("usage limit") ||
    normalized.includes("upgrade your membership")
  );
}

function formatUserFacingAcpError(error: string): string {
  const cleaned = stripKnownAcpErrorNoise(`${error ?? ""}`);
  if (!cleaned) {
    return "\n\n<span style='color:#b71c1c'>Unknown ACP error.</span>\n\n";
  }
  if (!isUsageLimitError(cleaned)) {
    return `\n\n<span style='color:#b71c1c'>${cleaned}</span>\n\n`;
  }
  return [
    "**AI usage limit reached**",
    "",
    cleaned,
    "",
    "Try one of these:",
    "- [Upgrade your membership](/settings/membership)",
    "- [Open AI settings](/settings/ai) to connect a ChatGPT Plan or your own OpenAI API key",
  ].join("\n");
}

function appendTerminalErrorToStreamedContent(
  streamedContent: string | undefined,
  errorContent: string,
): string {
  const streamed = `${streamedContent ?? ""}`.trim();
  if (!streamed) return errorContent;
  const error = errorContent.trim();
  if (!error || looksLikeErrorEcho(streamed, error)) return streamed;
  return `${streamed}\n\n${error}\n\n`;
}

function syncdbField<T = unknown>(record: any, key: string): T | undefined {
  if (record == null) return undefined;
  if (typeof record.get === "function") return record.get(key) as T;
  return (record as any)[key] as T;
}

function normalizeIsoDateString(value: unknown): string | undefined {
  if (value == null) return undefined;
  if (value instanceof Date) {
    if (Number.isNaN(value.valueOf())) return undefined;
    return value.toISOString();
  }
  if (typeof value === "string") {
    const d = new Date(value);
    if (Number.isNaN(d.valueOf())) return value;
    return d.toISOString();
  }
  return undefined;
}

function syncdbRows(syncdb: any, where: Record<string, unknown>): any[] {
  if (syncdb == null || typeof syncdb.get !== "function") return [];
  const rows = syncdb.get(where);
  if (rows == null) return [];
  if (Array.isArray(rows)) return rows;
  if (typeof rows.toJS === "function") return rows.toJS();
  return [];
}

function findChatRowByMessageId(syncdb: any, message_id?: string): any {
  if (!message_id) return undefined;
  try {
    const row = syncdb?.get_one?.({
      event: "chat",
      message_id,
    });
    if (row != null) {
      acpLookupByMessageIdIndexHits += 1;
      return row;
    }
    acpLookupByMessageIdIndexMisses += 1;
    if (!ENABLE_MESSAGE_ID_LINEAR_SCAN_FALLBACK) {
      acpLookupByMessageIdMisses += 1;
      return undefined;
    }
  } catch (err) {
    logger.warn("chat message_id indexed lookup failed; checking fallback", {
      project_id: syncdb?.metadata?.project_id,
      path: syncdb?.metadata?.path,
      err,
    });
    if (!ENABLE_MESSAGE_ID_LINEAR_SCAN_FALLBACK) {
      acpLookupByMessageIdMisses += 1;
      return undefined;
    }
  }

  // WARNING: O(n) fallback path for pre-index deployments. This is off by
  // default and exists only for emergency legacy recovery.
  acpLookupByMessageIdScans += 1;
  const rows = syncdbRows(syncdb, { event: "chat" });
  const rowCount = rows.length;
  acpLookupByMessageIdRowsScanned += rowCount;
  acpLookupByMessageIdRowsScannedMax = Math.max(
    acpLookupByMessageIdRowsScannedMax,
    rowCount,
  );
  if (
    rowCount >= MESSAGE_ID_LOOKUP_WARN_ROWS &&
    (acpLookupByMessageIdScans <= 3 ||
      acpLookupByMessageIdScans % MESSAGE_ID_LOOKUP_WARN_EVERY === 0)
  ) {
    acpLookupByMessageIdLargeScanWarnings += 1;
    logger.warn("chat message_id fallback using O(n) scan (legacy mode)", {
      rowCount,
      scans: acpLookupByMessageIdScans,
      project_id: syncdb?.metadata?.project_id,
      path: syncdb?.metadata?.path,
      message_id_prefix: `${message_id}`.slice(0, 12),
      flag: "ENABLE_MESSAGE_ID_LINEAR_SCAN_FALLBACK",
    });
  }
  for (const row of rows) {
    if (syncdbField<string>(row, "message_id") === message_id) {
      acpLookupByMessageIdHits += 1;
      return row;
    }
  }
  acpLookupByMessageIdMisses += 1;
  return undefined;
}

function findRecoverableChatRow(
  syncdb: any,
  context: {
    message_date: string;
    sender_id: string;
    message_id?: string;
  },
): any {
  if (!context.message_id) {
    return undefined;
  }
  return findChatRowByMessageId(syncdb, context.message_id);
}

function historyToArray(value: any): MessageHistory[] {
  if (value == null) return [];
  if (Array.isArray(value)) return value as MessageHistory[];
  if (typeof value.toJS === "function") return value.toJS() as MessageHistory[];
  return [];
}

function appendRestartNotice(historyValue: any): MessageHistory[] {
  const history = historyToArray(historyValue);
  if (history.length === 0) {
    return [];
  }
  const first = history[0] as MessageHistory;
  const content =
    typeof first?.content === "string"
      ? first.content
      : `${(first as any)?.content ?? ""}`;
  if (/conversation interrupted/i.test(content)) {
    return history;
  }
  const sep = content.trim().length > 0 ? "\n\n" : "";
  return [
    {
      ...first,
      content: `${content}${sep}${RESTART_INTERRUPTED_NOTICE}`,
    },
    ...history.slice(1),
  ];
}

function findLatestGeneratingChatRow(
  syncdb: SyncDB,
  threadId: string,
): Record<string, unknown> | undefined {
  const rows = syncdbRowsMatching(syncdb, {
    event: "chat",
    thread_id: threadId,
  }).filter((row) => syncdbField<boolean>(row, "generating") === true);
  if (rows.length === 0) return undefined;
  return rows.slice().sort((a, b) => {
    const aDate = Date.parse(`${syncdbField<string>(a, "date") ?? ""}`);
    const bDate = Date.parse(`${syncdbField<string>(b, "date") ?? ""}`);
    return (
      (Number.isFinite(bDate) ? bDate : 0) -
      (Number.isFinite(aDate) ? aDate : 0)
    );
  })[0];
}

export async function disposeAllChatWritersForTests(): Promise<void> {
  const writers = Array.from(chatWritersByChatKey.values());
  for (const writer of writers) {
    try {
      writer.dispose(true);
    } catch {
      // Ignore best-effort test cleanup errors.
    }
  }
  await Promise.all(
    writers.map(async (writer) => {
      try {
        await writer.waitUntilDisposed();
      } catch {
        // Ignore best-effort test cleanup errors.
      }
    }),
  );
}

function findChatWriterForTurn(turn: {
  project_id: string;
  path: string;
  message_date: string;
  thread_id?: string | null;
  session_id?: string | null;
}): ChatStreamWriter | undefined {
  const writer = chatWritersByChatKey.get(
    chatKey({
      project_id: turn.project_id,
      path: turn.path,
      message_date: turn.message_date,
      sender_id: "",
    }),
  );
  if (writer != null) {
    return writer;
  }
  const ids = new Set<string>();
  const threadId = `${turn.thread_id ?? ""}`.trim();
  const sessionId = `${turn.session_id ?? ""}`.trim();
  if (threadId) ids.add(threadId);
  if (sessionId) ids.add(sessionId);
  for (const id of ids) {
    const writer = chatWritersByThreadId.get(
      projectThreadKey(turn.project_id, id),
    );
    if (writer != null) {
      return writer;
    }
  }
  return undefined;
}

function hasRecentChatWriterForTurn(
  turn: {
    project_id: string;
    path: string;
    message_date: string;
    thread_id?: string | null;
    session_id?: string | null;
  },
  opts: { staleMs: number; recoveryReason: string },
): boolean {
  const writer = findChatWriterForTurn(turn);
  if (writer == null) return false;
  const ageMs = writer.lastActivityAgeMs();
  if (ageMs < opts.staleMs) {
    return true;
  }
  logger.warn("disposing stale ACP chat writer during recovery", {
    project_id: turn.project_id,
    path: turn.path,
    message_date: turn.message_date,
    thread_id: turn.thread_id,
    session_id: turn.session_id,
    age_ms: ageMs,
    stale_ms: opts.staleMs,
    recovery_reason: opts.recoveryReason,
  });
  writer.dispose(true);
  return false;
}

function liveAgentRunningForTurn(turn: {
  project_id: string;
  thread_id?: string | null;
  session_id?: string | null;
}): boolean | undefined {
  const ids = new Set<string>();
  const threadId = `${turn.thread_id ?? ""}`.trim();
  const sessionId = `${turn.session_id ?? ""}`.trim();
  if (threadId) ids.add(threadId);
  if (sessionId) ids.add(sessionId);
  if (ids.size === 0) {
    return undefined;
  }
  let inspected = false;
  for (const agent of agentsForProject(turn.project_id)) {
    if (typeof agent.hasRunningTurn !== "function") {
      continue;
    }
    inspected = true;
    for (const id of ids) {
      if (agent.hasRunningTurn(id)) {
        return true;
      }
    }
  }
  return inspected ? false : undefined;
}

function runningTurnMatchesTarget(
  row: {
    project_id: string;
    path: string;
    message_date?: string | null;
    message_id?: string | null;
    thread_id?: string | null;
  },
  target: {
    project_id: string;
    path: string;
    message_date?: string | null;
    message_id?: string | null;
    thread_id?: string | null;
  },
): boolean {
  if (row.project_id !== target.project_id || row.path !== target.path) {
    return false;
  }
  const targetMessageId = `${target.message_id ?? ""}`.trim();
  if (targetMessageId && `${row.message_id ?? ""}`.trim() === targetMessageId) {
    return true;
  }
  const targetMessageDate = `${target.message_date ?? ""}`.trim();
  if (
    targetMessageDate &&
    `${row.message_date ?? ""}`.trim() === targetMessageDate
  ) {
    return true;
  }
  const targetThreadId = `${target.thread_id ?? ""}`.trim();
  if (targetThreadId && `${row.thread_id ?? ""}`.trim() === targetThreadId) {
    return true;
  }
  return false;
}

type InterruptedAcpTurnTarget = {
  project_id: string;
  path: string;
  message_date?: string | null;
  sender_id?: string | null;
  message_id?: string | null;
  thread_id?: string | null;
  account_id?: string | null;
  owner_instance_id?: string | null;
};

function acpJobTurnTarget(job: AcpJobRow): InterruptedAcpTurnTarget {
  return {
    project_id: job.project_id,
    path: job.path,
    message_date: job.assistant_message_date,
    message_id: job.assistant_message_id,
    thread_id: job.thread_id,
    account_id: job.account_id,
    owner_instance_id: job.worker_id,
  };
}

function resolveInterruptedAcpTurnTarget(
  turn: InterruptedAcpTurnTarget,
): InterruptedAcpTurnTarget {
  const target = {
    project_id: `${turn.project_id ?? ""}`.trim(),
    path: `${turn.path ?? ""}`.trim(),
    message_date: `${turn.message_date ?? ""}`.trim() || undefined,
    message_id: `${turn.message_id ?? ""}`.trim() || undefined,
    thread_id: `${turn.thread_id ?? ""}`.trim() || undefined,
  };
  if (!target.project_id || !target.path) return turn;
  const lease = listRunningAcpTurnLeases().find((row) =>
    runningTurnMatchesTarget(row, target),
  );
  const job = listRunningAcpJobs().find((row) =>
    runningTurnMatchesTarget(acpJobTurnTarget(row), target),
  );
  return {
    ...turn,
    message_date:
      target.message_date ?? lease?.message_date ?? job?.assistant_message_date,
    sender_id:
      `${turn.sender_id ?? ""}`.trim() || lease?.sender_id || undefined,
    message_id:
      target.message_id ?? lease?.message_id ?? job?.assistant_message_id,
    thread_id: target.thread_id ?? lease?.thread_id ?? job?.thread_id,
    account_id:
      `${turn.account_id ?? ""}`.trim() || job?.account_id || undefined,
    owner_instance_id:
      `${turn.owner_instance_id ?? ""}`.trim() ||
      lease?.owner_instance_id ||
      job?.worker_id ||
      undefined,
  };
}

export function finalizeInterruptedAcpBackendState({
  turn,
  recoveryReason = INTERRUPT_STATUS_TEXT,
  exactMessageId = false,
  outcomeUnknown = false,
}: {
  turn: InterruptedAcpTurnTarget;
  recoveryReason?: string;
  exactMessageId?: boolean;
  outcomeUnknown?: boolean;
}): boolean {
  const project_id = `${turn.project_id ?? ""}`.trim();
  const path = `${turn.path ?? ""}`.trim();
  if (!project_id || !path) return false;
  const target = {
    project_id,
    path,
    message_date: `${turn.message_date ?? ""}`.trim() || undefined,
    message_id: `${turn.message_id ?? ""}`.trim() || undefined,
    thread_id: `${turn.thread_id ?? ""}`.trim() || undefined,
  };
  let finalized = false;

  const matches = (row: {
    project_id: string;
    path: string;
    message_date?: string | null;
    message_id?: string | null;
    thread_id?: string | null;
  }) =>
    exactMessageId
      ? !!target.message_id &&
        row.project_id === project_id &&
        row.path === path &&
        row.message_id === target.message_id
      : runningTurnMatchesTarget(row, target);

  try {
    for (const row of listRunningAcpJobs()) {
      if (matches(row)) {
        setAcpJobState({
          op_id: row.op_id,
          state: outcomeUnknown ? "error" : "interrupted",
          error: recoveryReason,
          worker_id: row.worker_id ?? turn.owner_instance_id ?? undefined,
        });
        finalized = true;
      }
    }
  } catch (err) {
    logger.warn("failed to finalize interrupted ACP jobs", {
      project_id,
      path,
      target,
      err,
    });
  }

  try {
    for (const row of listRunningAcpTurnLeases()) {
      if (matches(row)) {
        finalizeAcpTurnLease({
          key: {
            project_id: row.project_id,
            path: row.path,
            message_date: row.message_date,
          },
          state: outcomeUnknown ? "error" : "aborted",
          reason: recoveryReason,
          owner_instance_id: turn.owner_instance_id ?? row.owner_instance_id,
        });
        finalized = true;
      }
    }
  } catch (err) {
    logger.warn("failed to finalize interrupted ACP turn leases", {
      project_id,
      path,
      target,
      err,
    });
  }

  if (finalized) {
    logger.warn("finalized interrupted ACP backend state", {
      project_id,
      path,
      message_date: target.message_date,
      message_id: target.message_id,
      thread_id: target.thread_id,
      recoveryReason,
    });
  }
  return finalized;
}

/** A turn whose worker is gone, as it was found: to be ended by one worker,
 * while others may be ending it too. Its thread can meanwhile be running
 * something else, e.g. its continuation. */
type OrphanedAcpTurn = {
  lease: AcpTurnLeaseRow;
  /** The turn's own job, if that was still running. */
  job?: AcpJobRow;
  /** This process ended it; only its chat may still have to show that. */
  ended?: boolean;
  /** This process also ended its job, so it is the one to continue it. */
  endedJob?: boolean;
  /** Its job is to be continued, unless a person stops it before that. */
  toContinue?: boolean;
};

function runningJobOfTurn(turn: AcpTurnLeaseRow): AcpJobRow | undefined {
  return listRunningAcpJobs().find(
    (job) =>
      job.project_id === turn.project_id &&
      job.path === turn.path &&
      (turn.message_id
        ? job.assistant_message_id === turn.message_id
        : job.assistant_message_date === turn.message_date),
  );
}

/** Whether nobody else has ended the turn, or taken it, since it was found. */
function isStillOrphaned({ lease, job, ended }: OrphanedAcpTurn): boolean {
  if (ended) return true;
  const turn = getAcpTurnLease(lease);
  if (
    turn != null &&
    (turn.state !== "running" ||
      turn.owner_instance_id !== lease.owner_instance_id ||
      turn.started_at !== lease.started_at)
  ) {
    return false;
  }
  if (!job) return true;
  const current = getAcpJobByOpId(job.op_id);
  return current?.state === "running" && current.worker_id === job.worker_id;
}

/** Ends the turn and its own job, nothing else of its thread. False if
 * somebody else was first, e.g. a person who stopped it. */
function endOrphanedAcpTurn(
  orphan: OrphanedAcpTurn,
  { reason, outcomeUnknown }: { reason: string; outcomeUnknown: boolean },
): boolean {
  if (orphan.ended) return true;
  if (!isStillOrphaned(orphan)) return false;
  const { lease, job } = orphan;
  if (job) {
    orphan.endedJob = setAcpJobState({
      op_id: job.op_id,
      state: outcomeUnknown ? "error" : "interrupted",
      error: reason,
      recovery_code: orphan.toContinue ? ACP_LOST_WORKER_INTENT : undefined,
      worker_id: job.worker_id ?? lease.owner_instance_id,
      onlyIfRunning: true,
    });
    if (!orphan.endedJob) return false;
  }
  orphan.ended = true;
  try {
    finalizeAcpTurnLease({
      key: lease,
      state: outcomeUnknown ? "error" : "aborted",
      reason,
      owner_instance_id: lease.owner_instance_id,
    });
  } catch (err) {
    // (still listed as running, so the next poll ends it)
    logger.warn("failed to finalize orphaned acp lease", { lease, err });
  }
  logger.warn("ended orphaned ACP turn", {
    project_id: lease.project_id,
    path: lease.path,
    message_id: lease.message_id,
    thread_id: lease.thread_id,
    owner_instance_id: lease.owner_instance_id,
    op_id: job?.op_id,
    reason,
  });
  return true;
}

type QueuedAcpPayloadPersistence = {
  payloads: AcpStreamMessage[];
  durable: boolean;
};

async function persistQueuedAcpPayloadsAsActivityLog({
  client,
  turn,
}: {
  client: ConatClient;
  turn: InterruptedAcpTurnTarget;
}): Promise<QueuedAcpPayloadPersistence> {
  const project_id = `${turn.project_id ?? ""}`.trim();
  const path = `${turn.path ?? ""}`.trim();
  const message_date = `${turn.message_date ?? ""}`.trim();
  const thread_id = `${turn.thread_id ?? ""}`.trim();
  const message_id = `${turn.message_id ?? ""}`.trim();
  if (!project_id || !path || !message_date || !thread_id || !message_id) {
    return { payloads: [], durable: false };
  }
  let payloads: AcpStreamMessage[] = [];
  try {
    payloads = listAcpPayloads({
      project_id,
      path,
      message_date,
      sender_id: `${turn.sender_id ?? "openai-codex-agent"}`.trim(),
      message_id,
      thread_id,
    } as any);
  } catch (err) {
    logger.debug("failed listing queued acp payloads during repair", {
      project_id,
      path,
      message_date,
      message_id,
      thread_id,
      err,
    });
    return { payloads: [], durable: false };
  }
  if (payloads.length === 0) {
    return { payloads: [], durable: true };
  }
  try {
    const refs = deriveAcpLogRefs({
      project_id,
      path,
      thread_id,
      message_id,
    });
    const store = akv<AcpStreamMessage[]>({
      project_id,
      name: refs.store,
      client,
    });
    try {
      await store.set(refs.key, payloads);
    } finally {
      try {
        store.close();
      } catch (err) {
        logger.debug("failed to close recovery activity log store", err);
      }
    }
    logger.warn("persisted queued acp payloads as recovery activity log", {
      project_id,
      path,
      message_date,
      message_id,
      thread_id,
      events: payloads.length,
    });
    return { payloads, durable: true };
  } catch (err) {
    logger.warn("failed to persist queued acp activity during repair", {
      project_id,
      path,
      message_date,
      message_id,
      thread_id,
      events: payloads.length,
      err,
    });
    return { payloads, durable: false };
  }
}

type CompletedAcpTurnTarget = InterruptedAcpTurnTarget & {
  parent_message_id?: string | null;
  started_at_ms?: number | null;
  session_id?: string | null;
  recovery_parent_op_id?: string | null;
  recovery_reason?: string | null;
  recovery_count?: number | null;
};

type RepairCompletedAcpTurnOptions = {
  client: ConatClient;
  turn: CompletedAcpTurnTarget;
};

type CompletedAcpRepairResult = {
  repaired: boolean;
  durable: boolean;
};

function completedPayloadContent(
  payloads: AcpStreamMessage[],
): string | undefined {
  const summary = getLatestSummaryText(payloads);
  const message = getLatestMessageText(payloads);
  const content = summary?.trim() ? summary : message;
  return content == null
    ? undefined
    : appendGeneratedImageMarkdown(content, payloads);
}

function latestCompletedPayloadMetadata(payloads: AcpStreamMessage[]): {
  sessionId?: string;
  usage?: AcpStreamUsage;
} {
  let sessionId: string | undefined;
  let usage: AcpStreamUsage | undefined;
  for (const payload of payloads) {
    if (
      "threadId" in payload &&
      typeof payload.threadId === "string" &&
      payload.threadId.trim()
    ) {
      sessionId = normalizeCodexSessionId(payload.threadId) ?? sessionId;
    }
    if (payload.type === "summary" && payload.usage != null) {
      usage = payload.usage;
    }
  }
  return { sessionId, usage };
}

function hasQueuedCompletedAcpPayloads(turn: CompletedAcpTurnTarget): boolean {
  try {
    return listAcpPayloads(turn as AcpChatContext).some(
      (payload) => payload.type === "summary",
    );
  } catch (err) {
    logger.debug("failed listing queued completed ACP payloads", {
      project_id: turn.project_id,
      path: turn.path,
      message_id: turn.message_id,
      err,
    });
    return false;
  }
}

async function repairCompletedAcpTurnOnce({
  client,
  turn,
}: RepairCompletedAcpTurnOptions): Promise<CompletedAcpRepairResult> {
  const project_id = `${turn.project_id ?? ""}`.trim();
  const path = `${turn.path ?? ""}`.trim();
  const message_date = `${turn.message_date ?? ""}`.trim();
  const sender_id = `${turn.sender_id ?? "openai-codex-agent"}`.trim();
  const message_id = `${turn.message_id ?? ""}`.trim();
  const thread_id = `${turn.thread_id ?? ""}`.trim();
  if (!project_id || !path || !message_date || !message_id || !thread_id) {
    return { repaired: false, durable: false };
  }

  const queuedPersistence = await persistQueuedAcpPayloadsAsActivityLog({
    client,
    turn: {
      ...turn,
      project_id,
      path,
      message_date,
      sender_id,
      message_id,
      thread_id,
    },
  });
  const payloads = queuedPersistence.payloads;
  if (!payloads.some((payload) => payload.type === "summary")) {
    // Another retry may already have committed and cleared this queue.
    return { repaired: false, durable: payloads.length === 0 };
  }
  const content = completedPayloadContent(payloads);
  if (content == null) {
    return { repaired: false, durable: false };
  }
  const payloadMetadata = latestCompletedPayloadMetadata(payloads);

  let chatDurable = false;
  try {
    await withChatSyncDB({
      client,
      project_id,
      path,
      readyTimeoutMs: ACP_RECOVERY_SYNCDB_READY_TIMEOUT_MS,
      fn: async (syncdb) => {
        const current = findRecoverableChatRow(syncdb as any, {
          message_date,
          sender_id,
          message_id,
        });
        const rowDate =
          normalizeIsoDateString(syncdbField<string>(current, "date")) ??
          normalizeIsoDateString(message_date) ??
          message_date;
        const rowSender =
          syncdbField<string>(current, "sender_id") ?? sender_id;
        const currentHistory = historyToArray(syncdbField(current, "history"));
        const refs = deriveAcpLogRefs({
          project_id,
          path,
          thread_id,
          message_id,
        });
        const update: Record<string, unknown> = {
          event: "chat",
          date: rowDate,
          sender_id: rowSender,
          generating: false,
          history: [
            {
              ...(currentHistory[0] ?? {}),
              author_id: rowSender,
              content,
              date: rowDate,
            },
            ...currentHistory.slice(1),
          ],
          message_id,
          thread_id,
          parent_message_id:
            syncdbField<string>(current, "parent_message_id") ??
            turn.parent_message_id ??
            undefined,
          acp_log_store: refs.store,
          acp_log_key: refs.key,
          acp_log_subject: refs.subject,
          acp_live_log_stream: null,
          acp_live_preview_stream: null,
          acp_thread_id:
            payloadMetadata.sessionId ?? turn.session_id ?? undefined,
          acp_started_at_ms:
            Number(turn.started_at_ms) > 0
              ? Number(turn.started_at_ms)
              : undefined,
          acp_usage: payloadMetadata.usage,
          acp_account_id: turn.account_id ?? undefined,
          acp_recovery_parent_op_id: turn.recovery_parent_op_id ?? undefined,
          acp_recovery_reason: turn.recovery_reason ?? undefined,
          acp_recovery_count:
            Number(turn.recovery_count) > 0
              ? Number(turn.recovery_count)
              : undefined,
          acp_interrupted: false,
          acp_interrupted_reason: null,
          acp_interrupted_text: null,
        };
        syncdb.set(update);
        const currentThreadState = preferredThreadStateRow(syncdb, thread_id);
        const activeMessageId = syncdbField<string>(
          currentThreadState,
          "active_message_id",
        );
        const threadState = syncdbField<string>(currentThreadState, "state");
        const newerTurnIsActive =
          !!activeMessageId &&
          activeMessageId !== message_id &&
          (threadState === "running" || threadState === "queued");
        if (!newerTurnIsActive) {
          replaceThreadScopedRow(
            syncdb,
            THREAD_STATE_EVENT,
            thread_id,
            buildThreadStateRecord({
              thread_id,
              state: "complete",
              active_message_id: message_id,
              updated_at: new Date().toISOString(),
              schema_version: THREAD_STATE_SCHEMA_VERSION,
            }),
          );
        }
        syncdb.commit();
        await syncdb.save();
        await saveChatFileToDiskBestEffort({
          syncdb,
          reason: "repair-completed",
          project_id,
          path,
        });
        chatDurable = true;
      },
    });
  } catch (err) {
    logger.warn("failed to replay completed ACP chat row", {
      project_id,
      path,
      message_date,
      message_id,
      thread_id,
      storage_error: isProjectAcpStorageError(err),
      err,
    });
  }

  const durable = queuedPersistence.durable && chatDurable;
  if (durable) {
    try {
      clearAcpPayloads({
        project_id,
        path,
        message_date,
        sender_id,
        message_id,
        thread_id,
      } as any);
    } catch (err) {
      logger.debug("failed clearing ACP queue after completed turn replay", {
        project_id,
        path,
        message_date,
        message_id,
        err,
      });
    }
    const job = getAcpJobByOpId(message_id);
    if (job?.state === "running") {
      setAcpJobState({
        op_id: message_id,
        state: "completed",
        worker_id: job.worker_id ?? undefined,
      });
      noteDetachedWorkerQueueProgress();
    }
  }
  return { repaired: chatDurable, durable };
}

const COMPLETED_REPAIR_RETRY_DELAYS_MS = [
  1_000, 5_000, 15_000, 60_000, 300_000,
];
const COMPLETED_REPAIR_RETRY_MAX_AGE_MS = 24 * 60 * 60_000;
const scheduledCompletedRepairs = new Map<
  string,
  { timer: NodeJS.Timeout; startedAt: number; attempt: number }
>();

function completedRepairKey(turn: CompletedAcpTurnTarget): string {
  return [turn.project_id, turn.path, turn.message_date, turn.message_id].join(
    "\0",
  );
}

function scheduleCompletedAcpRepairRetry(
  options: RepairCompletedAcpTurnOptions,
  attempt = 0,
  startedAt = Date.now(),
): void {
  if (process.env.NODE_ENV === "test") return;
  const key = completedRepairKey(options.turn);
  if (scheduledCompletedRepairs.has(key)) return;
  if (Date.now() - startedAt >= COMPLETED_REPAIR_RETRY_MAX_AGE_MS) {
    logger.warn(
      "stopped retrying completed ACP replay after retention window",
      {
        project_id: options.turn.project_id,
        path: options.turn.path,
        message_id: options.turn.message_id,
        attempts: attempt,
      },
    );
    return;
  }
  const delayMs =
    COMPLETED_REPAIR_RETRY_DELAYS_MS[
      Math.min(attempt, COMPLETED_REPAIR_RETRY_DELAYS_MS.length - 1)
    ];
  const timer = setTimeout(() => {
    scheduledCompletedRepairs.delete(key);
    void repairCompletedAcpTurnOnce(options)
      .then((result) => {
        if (result.durable) return;
        scheduleCompletedAcpRepairRetry(options, attempt + 1, startedAt);
      })
      .catch((err) => {
        logger.warn("completed ACP replay retry failed", {
          project_id: options.turn.project_id,
          path: options.turn.path,
          message_id: options.turn.message_id,
          attempt: attempt + 1,
          err,
        });
        scheduleCompletedAcpRepairRetry(options, attempt + 1, startedAt);
      });
  }, delayMs);
  timer.unref?.();
  scheduledCompletedRepairs.set(key, { timer, startedAt, attempt });
}

export async function repairCompletedAcpTurn(
  options: RepairCompletedAcpTurnOptions,
): Promise<boolean> {
  const result = await repairCompletedAcpTurnOnce(options);
  const key = completedRepairKey(options.turn);
  if (result.durable) {
    const pending = scheduledCompletedRepairs.get(key);
    if (pending) {
      clearTimeout(pending.timer);
      scheduledCompletedRepairs.delete(key);
    }
  } else {
    scheduleCompletedAcpRepairRetry(options);
  }
  return result.repaired;
}

type RepairInterruptedAcpTurnOptions = {
  client: ConatClient;
  turn: {
    project_id: string;
    path: string;
    message_date?: string | null;
    sender_id?: string | null;
    message_id?: string | null;
    thread_id?: string | null;
    account_id?: string | null;
    owner_instance_id?: string | null;
  };
  interruptedNotice?: string;
  interruptedReasonId?: string;
  recoveryReason?: string;
  exactMessageId?: boolean;
  /** Ends just this turn, if nobody else has. */
  orphan?: OrphanedAcpTurn;
  outcomeUnknown?: boolean;
};

type InterruptedAcpRepairResult = {
  repaired: boolean;
  durable: boolean;
};

async function repairInterruptedAcpTurnOnce({
  client,
  turn,
  interruptedNotice = INTERRUPT_STATUS_TEXT,
  interruptedReasonId = "interrupt",
  recoveryReason = INTERRUPT_STATUS_TEXT,
  exactMessageId = false,
  orphan,
  outcomeUnknown = false,
}: RepairInterruptedAcpTurnOptions): Promise<InterruptedAcpRepairResult> {
  const project_id = `${turn.project_id ?? ""}`.trim();
  const path = `${turn.path ?? ""}`.trim();
  if (!project_id || !path) return { repaired: false, durable: false };
  const message_date = `${turn.message_date ?? ""}`.trim();
  const sender_id = `${turn.sender_id ?? "openai-codex-agent"}`.trim();
  const message_id = `${turn.message_id ?? ""}`.trim();
  const thread_id = `${turn.thread_id ?? ""}`.trim();
  const queuedPersistence = await persistQueuedAcpPayloadsAsActivityLog({
    client,
    turn: {
      ...turn,
      project_id,
      path,
      message_date,
      sender_id,
      message_id,
      thread_id,
    },
  });
  const queuedPayloads = queuedPersistence.payloads;

  // (with an orphan's message known, the thread's latest one may be another's)
  const onlyThisMessage = exactMessageId || (orphan != null && !!message_id);

  let repairedChat = false;
  let chatDurable = false;
  let endedElsewhere = false;
  try {
    await withChatSyncDB({
      client,
      project_id,
      path,
      readyTimeoutMs: ACP_RECOVERY_SYNCDB_READY_TIMEOUT_MS,
      fn: async (syncdb) => {
        // The chat can take a while to open.
        if (orphan && !isStillOrphaned(orphan)) {
          endedElsewhere = true;
          return;
        }
        const current =
          findRecoverableChatRow(syncdb as any, {
            message_date,
            sender_id,
            message_id: message_id || undefined,
          }) ??
          (!onlyThisMessage && thread_id
            ? findLatestGeneratingChatRow(syncdb, thread_id)
            : undefined);
        const currentThreadId =
          `${syncdbField<string>(current, "thread_id") ?? thread_id}`.trim() ||
          undefined;
        const currentMessageId =
          `${syncdbField<string>(current, "message_id") ?? message_id}`.trim() ||
          undefined;
        const currentState = currentThreadId
          ? syncdbField<string>(
              preferredThreadStateRow(syncdb, currentThreadId),
              "state",
            )
          : undefined;
        const generating = syncdbField<boolean>(current, "generating") === true;
        const interrupted =
          syncdbField<boolean>(current, "acp_interrupted") === true;
        const recoveredContent =
          queuedPayloads.length > 0
            ? getInterruptedResponseMarkdown(queuedPayloads, interruptedNotice)
            : undefined;
        let touched = false;

        if (
          current != null &&
          (generating ||
            !interrupted ||
            currentState === "running" ||
            recoveredContent != null)
        ) {
          const history = appendRestartNotice(syncdbField(current, "history"));
          const patchedHistory =
            interruptedNotice === RESTART_INTERRUPTED_NOTICE
              ? history
              : (() => {
                  const currentHistory = historyToArray(
                    syncdbField(current, "history"),
                  );
                  if (currentHistory.length === 0) {
                    return [];
                  }
                  const first = currentHistory[0] as MessageHistory;
                  const content =
                    typeof first?.content === "string"
                      ? first.content
                      : `${(first as any)?.content ?? ""}`;
                  if (
                    content.includes(interruptedNotice) ||
                    (!outcomeUnknown &&
                      /conversation interrupted/i.test(content))
                  ) {
                    return currentHistory;
                  }
                  const sep = content.trim().length > 0 ? "\n\n" : "";
                  return [
                    {
                      ...first,
                      content: `${content}${sep}${interruptedNotice}`,
                    },
                    ...currentHistory.slice(1),
                  ];
                })();
          const rowDate =
            normalizeIsoDateString(syncdbField<string>(current, "date")) ??
            normalizeIsoDateString(message_date) ??
            message_date;
          const rowSender =
            syncdbField<string>(current, "sender_id") ?? sender_id;
          const update: any = {
            event: "chat",
            date: rowDate,
            sender_id: rowSender,
            generating: false,
            acp_interrupted: !outcomeUnknown,
            acp_interrupted_reason: interruptedReasonId,
            acp_interrupted_text: interruptedNotice,
          };
          if (currentMessageId) {
            update.message_id = currentMessageId;
          }
          if (currentThreadId) {
            update.thread_id = currentThreadId;
          }
          const logMessageId = currentMessageId || message_id;
          if (currentThreadId && logMessageId) {
            const refs = deriveAcpLogRefs({
              project_id,
              path,
              thread_id: currentThreadId,
              message_id: logMessageId,
            });
            update.acp_log_store = refs.store;
            update.acp_log_key = refs.key;
            update.acp_log_subject = refs.subject;
          }
          const parentMessageId = syncdbField<string>(
            current,
            "parent_message_id",
          );
          if (parentMessageId) {
            update.parent_message_id = parentMessageId;
          }
          const acpAccountId =
            syncdbField<string>(current, "acp_account_id") ??
            (`${turn.account_id ?? ""}`.trim() || undefined);
          if (acpAccountId) {
            update.acp_account_id = acpAccountId;
          }
          const startedAtMs = syncdbField<number>(current, "acp_started_at_ms");
          if (Number.isFinite(startedAtMs)) {
            update.acp_started_at_ms = startedAtMs;
          }
          if (recoveredContent) {
            const existingHistory = historyToArray(
              syncdbField(current, "history"),
            );
            update.history = [
              {
                ...(existingHistory[0] ?? {}),
                author_id: rowSender,
                content: recoveredContent,
                date: rowDate,
              },
              ...existingHistory.slice(1),
            ];
          } else if (patchedHistory.length > 0) {
            update.history = patchedHistory;
          } else if (outcomeUnknown) {
            update.history = [
              {
                author_id: rowSender,
                content: interruptedNotice,
                date: rowDate,
              },
            ];
          }
          syncdb.set(update);
          touched = true;
        }

        const stateActiveMessageId = currentThreadId
          ? syncdbField<string>(
              preferredThreadStateRow(syncdb, currentThreadId),
              "active_message_id",
            )
          : undefined;
        if (
          currentThreadId &&
          (!onlyThisMessage ||
            stateActiveMessageId === message_id ||
            (orphan != null && !stateActiveMessageId))
        ) {
          replaceThreadScopedRow(
            syncdb,
            THREAD_STATE_EVENT,
            currentThreadId,
            buildThreadStateRecord({
              thread_id: currentThreadId,
              state: outcomeUnknown ? "error" : "interrupted",
              active_message_id: currentMessageId,
              updated_at: new Date().toISOString(),
              schema_version: THREAD_STATE_SCHEMA_VERSION,
            }),
          );
          touched = true;
        }

        if (touched) {
          syncdb.commit();
          await withSaveDeadline(
            syncdb.save(),
            // (others wait for this one)
            orphan ? ACP_RECOVERY_SYNCDB_READY_TIMEOUT_MS : undefined,
            { project_id, path },
          );
          await saveChatFileToDiskBestEffort({
            syncdb,
            reason: "repair-interrupted",
            project_id,
            path,
          });
          repairedChat = true;
        }
        chatDurable = current != null || queuedPayloads.length === 0;
      },
    });
  } catch (err) {
    logger.warn("failed to repair interrupted ACP chat row", {
      project_id,
      path,
      message_date,
      message_id,
      thread_id,
      storage_error: isProjectAcpStorageError(err),
      err,
    });
  }

  if (endedElsewhere) return { repaired: false, durable: true };

  const repairedBackend = orphan
    ? endOrphanedAcpTurn(orphan, { reason: recoveryReason, outcomeUnknown })
    : finalizeInterruptedAcpBackendState({
        turn: {
          ...turn,
          project_id,
          path,
          message_date,
          sender_id,
          message_id,
          thread_id,
        },
        recoveryReason,
        exactMessageId,
        outcomeUnknown,
      });

  const durable = queuedPersistence.durable && chatDurable;
  if (durable && message_date) {
    try {
      clearAcpPayloads({
        project_id,
        path,
        message_date,
        sender_id,
        message_id: message_id || undefined,
        thread_id: thread_id || undefined,
      } as any);
    } catch (err) {
      logger.debug("failed clearing acp queue after durable turn repair", {
        project_id,
        path,
        message_date,
        err,
      });
    }
  }
  return { repaired: repairedChat || repairedBackend, durable };
}

const INTERRUPTED_REPAIR_RETRY_DELAYS_MS = [
  1_000, 5_000, 15_000, 60_000, 300_000,
];
const INTERRUPTED_REPAIR_RETRY_MAX_AGE_MS = 24 * 60 * 60_000;
const scheduledInterruptedRepairs = new Map<
  string,
  { timer: NodeJS.Timeout; startedAt: number; attempt: number }
>();

function interruptedRepairKey(
  turn: RepairInterruptedAcpTurnOptions["turn"],
): string {
  return [turn.project_id, turn.path, turn.message_date, turn.message_id].join(
    "\0",
  );
}

function cancelScheduledInterruptedRepair(
  turn: RepairInterruptedAcpTurnOptions["turn"],
): void {
  const key = interruptedRepairKey(turn);
  const pending = scheduledInterruptedRepairs.get(key);
  if (pending) {
    clearTimeout(pending.timer);
    scheduledInterruptedRepairs.delete(key);
  }
}

function scheduleInterruptedAcpRepairRetry(
  options: RepairInterruptedAcpTurnOptions,
  attempt = 0,
  startedAt = Date.now(),
): void {
  if (process.env.NODE_ENV === "test") return;
  const key = interruptedRepairKey(options.turn);
  if (scheduledInterruptedRepairs.has(key)) return;
  if (Date.now() - startedAt >= INTERRUPTED_REPAIR_RETRY_MAX_AGE_MS) {
    logger.warn(
      "stopped retrying interrupted ACP repair after retention window",
      {
        project_id: options.turn.project_id,
        path: options.turn.path,
        message_id: options.turn.message_id,
        attempts: attempt,
      },
    );
    return;
  }
  const delayMs =
    INTERRUPTED_REPAIR_RETRY_DELAYS_MS[
      Math.min(attempt, INTERRUPTED_REPAIR_RETRY_DELAYS_MS.length - 1)
    ];
  const timer = setTimeout(() => {
    scheduledInterruptedRepairs.delete(key);
    void repairInterruptedAcpTurnOnce(options)
      .then((result) => {
        if (result.durable) return;
        scheduleInterruptedAcpRepairRetry(options, attempt + 1, startedAt);
      })
      .catch((err) => {
        logger.warn("interrupted ACP repair retry failed", {
          project_id: options.turn.project_id,
          path: options.turn.path,
          message_id: options.turn.message_id,
          attempt: attempt + 1,
          err,
        });
        scheduleInterruptedAcpRepairRetry(options, attempt + 1, startedAt);
      });
  }, delayMs);
  timer.unref?.();
  scheduledInterruptedRepairs.set(key, { timer, startedAt, attempt });
}

export async function repairInterruptedAcpTurn(
  options: RepairInterruptedAcpTurnOptions,
): Promise<boolean> {
  const result = await repairInterruptedAcpTurnOnce(options);
  if (result.durable) {
    cancelScheduledInterruptedRepair(options.turn);
  } else {
    scheduleInterruptedAcpRepairRetry(options);
  }
  return result.repaired;
}

export async function turnNeedsInterruptedRepair({
  client,
  turn,
}: {
  client: ConatClient;
  turn: {
    project_id: string;
    path: string;
    message_date?: string | null;
    sender_id?: string | null;
    message_id?: string | null;
    thread_id?: string | null;
  };
}): Promise<boolean> {
  const resolvedTurn = resolveInterruptedAcpTurnTarget(turn);
  const project_id = `${resolvedTurn.project_id ?? ""}`.trim();
  const path = `${resolvedTurn.path ?? ""}`.trim();
  const thread_id = `${resolvedTurn.thread_id ?? ""}`.trim();
  const target = {
    project_id,
    path,
    message_date: `${resolvedTurn.message_date ?? ""}`.trim() || undefined,
    message_id: `${resolvedTurn.message_id ?? ""}`.trim() || undefined,
    thread_id: thread_id || undefined,
  };
  const matchingJobs = listRunningAcpJobs().filter((row) =>
    runningTurnMatchesTarget(acpJobTurnTarget(row), target),
  );
  const matchingLeases = listRunningAcpTurnLeases().filter((row) =>
    runningTurnMatchesTarget(row, target),
  );
  // Only a live owner protects a running row from repair. A dead worker leaves
  // the job and lease marked running, which is exactly the orphan state this
  // path must repair after a failed direct interrupt.
  if (
    matchingJobs.some((row) => jobStillLikelyOwnedByLiveWorker(row)) ||
    matchingLeases.some((row) => turnStillLikelyOwnedByLiveWorker(row))
  ) {
    return false;
  }
  if (!thread_id) {
    return false;
  }
  let needsRepair = false;
  await withChatSyncDB({
    client,
    project_id,
    path,
    readyTimeoutMs: ACP_RECOVERY_SYNCDB_READY_TIMEOUT_MS,
    fn: async (syncdb) => {
      const state = syncdbField<string>(
        preferredThreadStateRow(syncdb, thread_id),
        "state",
      );
      if (state === "running") {
        needsRepair = true;
        return;
      }
      const current =
        findRecoverableChatRow(syncdb as any, {
          message_date: `${resolvedTurn.message_date ?? ""}`.trim(),
          sender_id: `${resolvedTurn.sender_id ?? "openai-codex-agent"}`.trim(),
          message_id: `${resolvedTurn.message_id ?? ""}`.trim() || undefined,
        }) ?? findLatestGeneratingChatRow(syncdb, thread_id);
      needsRepair = syncdbField<boolean>(current, "generating") === true;
    },
  });
  return needsRepair;
}

export async function recoverOrphanedAcpTurns(
  client: ConatClient,
  opts: {
    liveOwnerIds?: Set<string>;
    interruptedNotice?: string;
    recoveryReason?: string;
    autoResume?: boolean;
    /** Once it is true, the turns that are left are for a later call. */
    isOver?: () => boolean;
    /** Turns that earlier calls are still busy with, e.g. since a chat hangs. */
    inProgress?: Set<string>;
  } = {},
): Promise<number> {
  let running;
  try {
    running = listRunningAcpTurnLeases();
  } catch (err) {
    logger.warn("failed to list running acp turn leases", err);
    return 0;
  }
  running = running.filter(
    (row) =>
      // (this worker's own turns: recoverCurrentWorkerStuckAcpTurns)
      row.owner_instance_id !== ACP_INSTANCE_ID &&
      !opts.liveOwnerIds?.has(row.owner_instance_id) &&
      !turnMayStillBeRunning(row),
  );
  if (!running.length) return 0;
  const interruptedNotice =
    opts.interruptedNotice ?? RESTART_INTERRUPTED_NOTICE;
  const recoveryReason = opts.recoveryReason ?? "server restart recovery";
  const autoResume = opts.autoResume === true;
  const interruptedReasonId =
    interruptedNotice === RESTART_INTERRUPTED_NOTICE
      ? "server_restart"
      : "worker_stopped";
  logger.warn("recovering orphaned acp turns", {
    instance: ACP_INSTANCE_ID,
    count: running.length,
    reason: recoveryReason,
  });
  let recovered = 0;
  const continueTurn = async ({
    job,
    endedJob,
    toContinue,
  }: OrphanedAcpTurn) => {
    if (!job || !endedJob || !toContinue) return;
    try {
      if (acpJobStopAsked(getAcpJobByOpId(job.op_id) ?? job)) {
        // A person's Stop came while it was still recorded as running.
        await stopDeadAgentResumes({
          project_id: job.project_id,
          path: job.path,
          thread_id: job.thread_id,
          message_id: job.assistant_message_id,
        });
        return;
      }
      const resumed = await enqueueRecoveryContinuationForJob({
        client,
        job,
        interruptedNotice,
        recoveryReason,
        requireParentFenceIntent: ACP_LOST_WORKER_INTENT,
      });
      if (resumed) {
        logger.warn("queued ACP recovery continuation", {
          interrupted_op_id: job.op_id,
          resumed_op_id: resumed.op_id,
          recovery_count: resumed.recovery_count,
          thread_id: resumed.thread_id,
        });
      }
    } catch (err) {
      logger.warn("failed to enqueue ACP recovery continuation", {
        op_id: job.op_id,
        err,
      });
    } finally {
      clearAcpJobRecoveryIntentIf(job.op_id, ACP_LOST_WORKER_INTENT);
    }
  };
  const recoverOne = async (found: AcpTurnLeaseRow): Promise<boolean> => {
    // (the turns before it may have taken a while)
    const turn = getAcpTurnLease(found) ?? found;
    const recoverySourceJob = runningJobOfTurn(turn);
    const orphan: OrphanedAcpTurn = { lease: found, job: recoverySourceJob };
    if (
      !isStillOrphaned(orphan) ||
      turnMayStillBeRunning(turn) ||
      // (another worker has just taken the job, and has yet to begin its turn)
      (recoverySourceJob && jobStillLikelyOwnedByLiveWorker(recoverySourceJob))
    ) {
      return false;
    }
    const request = recoverySourceJob
      ? decodeAcpJobRequest(recoverySourceJob)
      : undefined;
    const stopped = !!recoverySourceJob && acpJobStopAsked(recoverySourceJob);
    const autoResumeDecision =
      autoResume && recoverySourceJob && !stopped
        ? shouldAutoResumeRecoveredTurn({
            turn,
            job: recoverySourceJob,
          })
        : { ok: false as const };
    const shouldAutoResume = autoResumeDecision.ok;
    orphan.toContinue = shouldAutoResume || stopped;
    // A harness turn (Claude) that is resumed continues in its session with
    // a prompt to check what already completed, as for Codex. Only one that
    // is not resumed is left with an unknown outcome for the user to decide.
    const outcomeUnknown =
      !shouldAutoResume && !stopped && request?.runtime?.kind === "acp";
    const turnNotice = outcomeUnknown
      ? "ACP harness completion is unknown after worker loss; inspect the workspace before explicitly continuing. This turn was not automatically resent."
      : stopped
        ? INTERRUPT_STATUS_TEXT
        : interruptedNotice;
    const turnReason = outcomeUnknown || stopped ? turnNotice : recoveryReason;
    const turnReasonId = stopped ? "interrupt" : interruptedReasonId;
    if (autoResume && recoverySourceJob && !shouldAutoResume && !stopped) {
      logger.warn("skipping ACP recovery continuation", {
        interrupted_op_id: recoverySourceJob.op_id,
        reason: autoResumeDecision.reason,
        recovery_count: recoverySourceJob.recovery_count ?? 0,
        heartbeat_at: (turn as any).heartbeat_at ?? null,
        started_at: (turn as any).started_at ?? null,
      });
    }
    try {
      if (
        await repairInterruptedAcpTurn({
          client,
          turn: {
            ...turn,
            account_id:
              recoverySourceJob?.account_id ?? (turn as any).account_id,
          },
          interruptedNotice: turnNotice,
          interruptedReasonId: turnReasonId,
          recoveryReason: turnReason,
          orphan,
          outcomeUnknown,
        })
      ) {
        await continueTurn(orphan);
        return true;
      }
    } catch (err) {
      logger.warn("failed to repair orphaned acp turn via shared path", {
        turn,
        err,
      });
    }
    if (!isStillOrphaned(orphan)) return false;
    try {
      const syncdb = await acquireChatSyncDB({
        client,
        project_id: turn.project_id,
        path: turn.path,
        readyTimeoutMs: ACP_RECOVERY_SYNCDB_READY_TIMEOUT_MS,
      });
      try {
        if (!syncdb.isReady()) {
          await once(syncdb, "ready");
        }
        const senderId = turn.sender_id ?? "openai-codex-agent";
        const current = findRecoverableChatRow(syncdb, {
          message_date: turn.message_date,
          sender_id: senderId,
          message_id: turn.message_id ?? undefined,
        });
        const generating = syncdbField<boolean>(current, "generating");
        if (current != null && generating === true && isStillOrphaned(orphan)) {
          const history = appendRestartNotice(syncdbField(current, "history"));
          const patchedHistory =
            turnNotice === RESTART_INTERRUPTED_NOTICE
              ? history
              : (() => {
                  const currentHistory = historyToArray(
                    syncdbField(current, "history"),
                  );
                  if (currentHistory.length === 0) {
                    return [];
                  }
                  const first = currentHistory[0] as MessageHistory;
                  const content =
                    typeof first?.content === "string"
                      ? first.content
                      : `${(first as any)?.content ?? ""}`;
                  if (
                    content.includes(turnNotice) ||
                    (!outcomeUnknown &&
                      /conversation interrupted/i.test(content))
                  ) {
                    return currentHistory;
                  }
                  const sep = content.trim().length > 0 ? "\n\n" : "";
                  return [
                    {
                      ...first,
                      content: `${content}${sep}${turnNotice}`,
                    },
                    ...currentHistory.slice(1),
                  ];
                })();
          const rowDate =
            normalizeIsoDateString(syncdbField(current, "date")) ??
            normalizeIsoDateString(turn.message_date) ??
            turn.message_date;
          const rowSender =
            syncdbField<string>(current, "sender_id") ?? senderId;
          const update: any = {
            event: "chat",
            date: rowDate,
            sender_id: rowSender,
            generating: false,
            acp_interrupted: !outcomeUnknown,
            acp_interrupted_reason: turnReasonId,
            acp_interrupted_text: turnNotice,
          };
          if (turn.message_id) {
            update.message_id = turn.message_id;
          }
          if (turn.thread_id) {
            update.thread_id = turn.thread_id;
          }
          if ((turn as any).parent_message_id) {
            update.parent_message_id = (turn as any).parent_message_id;
          }
          if (patchedHistory.length > 0) {
            update.history = patchedHistory;
          } else if (outcomeUnknown) {
            update.history = [
              { author_id: rowSender, content: turnNotice, date: rowDate },
            ];
          }
          syncdb.set(update);
          const threadId =
            syncdbField<string>(current, "thread_id") ?? turn.thread_id;
          const activeMessageId = threadId
            ? syncdbField<string>(
                preferredThreadStateRow(syncdb, threadId),
                "active_message_id",
              )
            : undefined;
          if (
            threadId &&
            (!activeMessageId || activeMessageId === turn.message_id)
          ) {
            replaceThreadScopedRow(
              syncdb,
              THREAD_STATE_EVENT,
              threadId,
              buildThreadStateRecord({
                thread_id: threadId,
                state: outcomeUnknown ? "error" : "interrupted",
                active_message_id: syncdbField<string>(current, "message_id"),
                updated_at: new Date().toISOString(),
                schema_version: THREAD_STATE_SCHEMA_VERSION,
              }),
            );
          }
          syncdb.commit();
          await syncdb.save();
          await saveChatFileToDiskBestEffort({
            syncdb,
            reason: "recover-orphaned",
            project_id: turn.project_id,
            path: turn.path,
          });
        }
      } finally {
        await releaseChatSyncDB(turn.project_id, turn.path);
      }
    } catch (err) {
      logger.warn("failed to recover orphaned acp chat row", {
        turn,
        err,
      });
    }
    try {
      const reason = turnReason;
      if (!endOrphanedAcpTurn(orphan, { reason, outcomeUnknown })) return false;
      await continueTurn(orphan);
      return true;
    } catch (err) {
      logger.warn("failed to finalize orphaned acp lease", {
        turn,
        err,
      });
    }
    return false;
  };
  for (const found of running) {
    if (opts.isOver?.()) break;
    const key = acpTurnLeaseKey(found);
    if (opts.inProgress?.has(key)) continue;
    opts.inProgress?.add(key);
    try {
      if (await recoverOne(found)) recovered += 1;
    } finally {
      opts.inProgress?.delete(key);
    }
  }
  logger.warn("finished orphaned acp turn recovery", {
    instance: ACP_INSTANCE_ID,
    recovered,
    total: running.length,
  });
  return recovered;
}

function acpTurnLeaseKey({
  project_id,
  path,
  message_date,
}: {
  project_id: string;
  path: string;
  message_date: string;
}): string {
  return `${project_id}\u0000${path}\u0000${message_date}`;
}

function terminalAcpJobStateFromTurnLeaseState(
  state: "completed" | "error" | "aborted",
): "completed" | "error" | "interrupted" {
  switch (state) {
    case "completed":
      return "completed";
    case "error":
      return "error";
    case "aborted":
      return "interrupted";
  }
}

export async function recoverOrphanedRunningAcpJobsWithoutLease(
  opts: {
    client?: ConatClient;
    recoveryReason?: string;
    graceMs?: number;
    /** Once it is true, the jobs that are left are for a later call. */
    isOver?: () => boolean;
  } = {},
): Promise<number> {
  const recoveryReason =
    opts.recoveryReason ?? "ACP worker stopped before turn startup";
  const graceMs = opts.graceMs ?? ACP_JOB_WITHOUT_LEASE_RECOVERY_GRACE_MS;
  const now = Date.now();
  const runningLeaseKeys = new Set(
    listRunningAcpTurnLeases().map((row) =>
      acpTurnLeaseKey({
        project_id: row.project_id,
        path: row.path,
        message_date: row.message_date,
      }),
    ),
  );
  let recovered = 0;
  let terminalized = 0;
  let requeued = 0;
  for (const job of listRunningAcpJobs()) {
    if (opts.isOver?.()) break;
    const messageDate = `${job.assistant_message_date ?? ""}`.trim();
    if (!messageDate) continue;
    const terminalTurn = getAcpTurnLease({
      project_id: job.project_id,
      path: job.path,
      message_date: messageDate,
    });
    if (terminalTurn != null && terminalTurn.state !== "running") {
      setAcpJobState({
        op_id: job.op_id,
        state: terminalAcpJobStateFromTurnLeaseState(terminalTurn.state),
        error:
          terminalTurn.state === "completed"
            ? undefined
            : (terminalTurn.reason ?? recoveryReason),
        worker_id: job.worker_id ?? undefined,
      });
      noteDetachedWorkerQueueProgress();
      recovered += 1;
      terminalized += 1;
      continue;
    }
    if (
      runningLeaseKeys.has(
        acpTurnLeaseKey({
          project_id: job.project_id,
          path: job.path,
          message_date: messageDate,
        }),
      )
    ) {
      continue;
    }
    if (jobStillLikelyOwnedByLiveWorker(job)) {
      continue;
    }
    const startedAt = Number(job.started_at ?? 0);
    if (
      Number.isFinite(startedAt) &&
      startedAt > 0 &&
      now - startedAt < graceMs
    ) {
      continue;
    }
    const orphanedRequest = decodeAcpJobRequest(job);
    // (the jobs before it may have taken a while)
    if (acpJobStopAsked(getAcpJobByOpId(job.op_id) ?? job)) {
      // A person's Stop: it isn't run again.
      if (
        !setAcpJobState({
          op_id: job.op_id,
          state: "interrupted",
          error: INTERRUPT_STATUS_TEXT,
          worker_id: job.worker_id ?? undefined,
          outcome: { version: 1, state: "canceled", by: "person" },
          onlyIfRunning: true,
        })
      ) {
        continue;
      }
      noteDetachedWorkerQueueProgress();
      await settleTerminalizedOrphanedJob({
        client: opts.client,
        job,
        request: orphanedRequest,
      });
      recovered += 1;
      terminalized += 1;
      continue;
    }
    if (orphanedRequest.runtime !== undefined) {
      setAcpJobState({
        op_id: job.op_id,
        state: "error",
        error:
          "ACP harness completion is unknown after worker loss; explicit continuation is required",
        worker_id: job.worker_id ?? undefined,
      });
      noteDetachedWorkerQueueProgress();
      recovered += 1;
      terminalized += 1;
      continue;
    }
    const requeueResult = requeueRunningAcpJob({
      op_id: job.op_id,
      error: recoveryReason,
      // Only the claim this pass observed: a newer claim is left alone.
      observed: job,
    });
    if (requeueResult === "unchanged") continue;
    noteDetachedWorkerQueueProgress();
    if (requeueResult === "terminalized") {
      logger.warn("not requeuing an orphaned ACP job again", {
        op_id: job.op_id,
        project_id: job.project_id,
        path: job.path,
        thread_id: job.thread_id,
        requeue_count: job.requeue_count ?? 0,
        recovery_reason: recoveryReason,
      });
      await settleTerminalizedOrphanedJob({
        client: opts.client,
        job,
        request: orphanedRequest,
      });
      recovered += 1;
      terminalized += 1;
      continue;
    }
    const requeuedJob = getAcpJob({
      project_id: job.project_id,
      path: job.path,
      user_message_id: job.user_message_id,
    });
    if (requeuedJob?.state === "queued" && opts.client) {
      try {
        await persistQueuedUserMessageProjection({
          client: opts.client,
          project_id: job.project_id,
          path: job.path,
          thread_id: job.thread_id,
          user_message_id: job.user_message_id,
          queued: true,
        });
      } catch (err) {
        logger.warn("failed to persist requeued ACP job projection", {
          op_id: job.op_id,
          project_id: job.project_id,
          path: job.path,
          thread_id: job.thread_id,
          user_message_id: job.user_message_id,
          err,
        });
      }
    }
    recovered += 1;
    requeued += 1;
  }
  if (recovered > 0) {
    logger.warn("reconciled orphaned ACP jobs without running leases", {
      instance: ACP_INSTANCE_ID,
      recovered,
      terminalized,
      requeued,
      grace_ms: graceMs,
    });
  }
  return recovered;
}

export async function recoverCurrentWorkerStuckAcpTurns(
  client: ConatClient,
  opts: {
    recoveryReason?: string;
    interruptedNotice?: string;
    graceMs?: number;
    writerStaleMs?: number;
  } = {},
): Promise<number> {
  const recoveryReason = opts.recoveryReason ?? "backend lost live Codex turn";
  const interruptedNotice =
    opts.interruptedNotice ?? STALE_TURN_INTERRUPTED_NOTICE;
  const graceMs = opts.graceMs ?? ACP_CURRENT_WORKER_TURN_RECOVERY_GRACE_MS;
  const writerStaleMs =
    opts.writerStaleMs ?? ACP_CURRENT_WORKER_WRITER_STALE_MS;
  const now = Date.now();
  let recovered = 0;
  for (const turn of listRunningAcpTurnLeases()) {
    if (turn.owner_instance_id !== ACP_INSTANCE_ID) continue;
    const heartbeatAt = Number(turn.heartbeat_at ?? 0);
    const startedAt = Number(turn.started_at ?? 0);
    const referenceAt =
      Number.isFinite(heartbeatAt) && heartbeatAt > 0
        ? heartbeatAt
        : Number.isFinite(startedAt) && startedAt > 0
          ? startedAt
          : 0;
    if (referenceAt > 0 && now - referenceAt < graceMs) continue;
    if (
      hasRecentChatWriterForTurn(turn, {
        staleMs: writerStaleMs,
        recoveryReason,
      })
    ) {
      const liveAgentRunning = liveAgentRunningForTurn(turn);
      if (liveAgentRunning !== false) {
        continue;
      }
      logger.warn(
        "recovering current-worker ACP turn with recent writer but no live agent",
        {
          project_id: turn.project_id,
          path: turn.path,
          message_date: turn.message_date,
          message_id: turn.message_id,
          thread_id: turn.thread_id,
          session_id: turn.session_id,
          heartbeat_age_ms: referenceAt > 0 ? now - referenceAt : null,
          recoveryReason,
        },
      );
      findChatWriterForTurn(turn)?.dispose(true);
    }
    try {
      if (
        await repairInterruptedAcpTurn({
          client,
          turn,
          interruptedNotice,
          interruptedReasonId: "backend_error",
          recoveryReason,
        })
      ) {
        recovered += 1;
      }
    } catch (err) {
      logger.warn("failed recovering current-worker stuck acp turn", {
        turn,
        err,
      });
    }
  }
  if (recovered > 0) {
    logger.warn("recovered current-worker stuck acp turns", {
      instance: ACP_INSTANCE_ID,
      recovered,
      grace_ms: graceMs,
    });
  }
  return recovered;
}

export async function recoverTerminalStaleAcpTurns(
  client: ConatClient,
  opts: {
    recoveryReason?: string;
    interruptedNotice?: string;
    sinceMs?: number;
    limit?: number;
    periodicCandidatesOnly?: boolean;
  } = {},
): Promise<number> {
  const recoveryReason =
    opts.recoveryReason ?? "terminal ACP turn state recovery";
  let terminalTurns: AcpTurnLeaseRow[];
  try {
    terminalTurns = listRecentTerminalAcpTurnLeases({
      sinceMs: opts.sinceMs ?? ACP_TERMINAL_STALE_TURN_RECOVERY_MAX_AGE_MS,
      limit: opts.limit ?? ACP_TERMINAL_STALE_TURN_RECOVERY_LIMIT,
    });
  } catch (err) {
    logger.warn("failed to list terminal acp turn leases for stale recovery", {
      err,
    });
    return 0;
  }

  let recovered = 0;
  for (const turn of terminalTurns) {
    try {
      if (
        opts.periodicCandidatesOnly === true &&
        !terminalTurnNeedsPeriodicRepair(turn)
      ) {
        continue;
      }
      if (turn.state === "completed") {
        const job = turn.message_id
          ? getAcpJobByOpId(turn.message_id)
          : undefined;
        const request = job ? decodeAcpJobRequest(job) : undefined;
        const completedTurn: CompletedAcpTurnTarget = {
          ...turn,
          ...(request?.chat ?? {}),
          project_id: turn.project_id,
          path: turn.path,
          message_date: turn.message_date,
          sender_id: turn.sender_id,
          message_id: turn.message_id,
          thread_id: turn.thread_id,
          account_id: request?.account_id ?? job?.account_id,
          session_id: turn.session_id ?? request?.session_id,
        };
        if (hasQueuedCompletedAcpPayloads(completedTurn)) {
          if (
            await repairCompletedAcpTurn({
              client,
              turn: completedTurn,
            })
          ) {
            recovered += 1;
          }
          // A queued summary is authoritative completion intent. If storage is
          // still unavailable, the replay scheduler owns it; never downgrade
          // the successful turn to an interruption.
          continue;
        }
      }
      if (
        !(await turnNeedsInterruptedRepair({
          client,
          turn,
        }))
      ) {
        continue;
      }
      if (
        await repairInterruptedAcpTurn({
          client,
          turn,
          // Prefer the explanation recorded when the turn failed, e.g., which
          // storage problem stopped it, over a generic notice.
          interruptedNotice:
            opts.interruptedNotice ??
            storageFailureNoticeForReason(turn.reason) ??
            TERMINAL_STALE_TURN_INTERRUPTED_NOTICE,
          interruptedReasonId: "backend_error",
          recoveryReason: turn.reason ?? recoveryReason,
        })
      ) {
        recovered += 1;
      }
    } catch (err) {
      logger.warn("failed recovering stale terminal acp turn", {
        project_id: turn.project_id,
        path: turn.path,
        message_date: turn.message_date,
        message_id: turn.message_id,
        thread_id: turn.thread_id,
        state: turn.state,
        err,
      });
    }
  }
  if (recovered > 0) {
    logger.warn("recovered stale terminal acp turns", {
      instance: ACP_INSTANCE_ID,
      recovered,
      scanned: terminalTurns.length,
    });
  }
  return recovered;
}

function terminalTurnNeedsPeriodicRepair(turn: AcpTurnLeaseRow): boolean {
  if (turn.state === "completed") {
    return hasQueuedCompletedAcpPayloads(turn);
  }
  return isStorageFailureReason(turn.reason);
}

// Reasons recorded by projectStorageFailureMessage.
function isStorageFailureReason(reason: string | null | undefined): boolean {
  const text = `${reason ?? ""}`.toLowerCase();
  return (
    text.includes("ran out of storage") ||
    text.includes("storage became read-only") ||
    text.includes("synchronization database is damaged") ||
    text.includes("storage was temporarily unavailable")
  );
}

function storageFailureNoticeForReason(
  reason: string | null | undefined,
): string | undefined {
  if (!isStorageFailureReason(reason)) return undefined;
  return `**Conversation interrupted: ${`${reason}`.trim()}**`;
}

let acpTerminalRecoveryPollerStarted = false;
let acpTerminalRecoveryPollInFlight = false;
let acpTerminalRecoveryPollAgain = false;
let acpTerminalRecoveryPoll: (() => Promise<void>) | undefined;

/** Run the project-host recovery poll now, e.g. after a project start. */
function kickAcpTerminalRecoveryPoll(): void {
  void acpTerminalRecoveryPoll?.();
}

function startAcpTerminalRecoveryPoller(client: ConatClient): void {
  if (acpTerminalRecoveryPollerStarted) return;
  acpTerminalRecoveryPollerStarted = true;
  const poll = async () => {
    if (acpTerminalRecoveryPollInFlight) {
      acpTerminalRecoveryPollAgain = true;
      return;
    }
    acpTerminalRecoveryPollInFlight = true;
    try {
      do {
        acpTerminalRecoveryPollAgain = false;
        try {
          await recoverTerminalStaleAcpTurns(client, {
            recoveryReason: "terminal ACP storage recovery",
            periodicCandidatesOnly: true,
          });
        } catch (err) {
          logger.warn("ACP terminal recovery poll failed", err);
        }
        try {
          await processAcpProjectFenceIntents(client);
        } catch (err) {
          logger.warn("ACP project fence follow-up poll failed", err);
        }
        // Here too, not only in the worker (which exits once idle, perhaps
        // before a withdrawn message's chat could be updated).
        try {
          await retryWithdrawnProjections(100, (job) =>
            projectWithdrawnMessage(job, client),
          );
        } catch (err) {
          logger.warn("withdrawn messages' chat retry poll failed", err);
        }
      } while (acpTerminalRecoveryPollAgain);
    } finally {
      acpTerminalRecoveryPollInFlight = false;
    }
  };
  acpTerminalRecoveryPoll = poll;
  const timer = setInterval(
    () => void poll(),
    ACP_TERMINAL_STALE_TURN_RECOVERY_POLL_MS,
  );
  timer.unref?.();
  void poll();
}

export function shouldStopDetachedWorkerForIdle({
  hasWork,
  idleSince,
  idleExitMs,
  now = Date.now(),
}: {
  hasWork: boolean;
  idleSince: number;
  idleExitMs?: number | null;
  now?: number;
}): boolean {
  if (hasWork) return false;
  if (!idleSince) return false;
  if (idleExitMs == null || idleExitMs < 0) return false;
  return now - idleSince >= idleExitMs;
}

export function shouldStopDetachedWorkerForDrain({
  isDraining,
  runningJobs,
  runningTurnLeases,
  activeTurns = 0,
  backgroundTerminalProcesses = 0,
  exitRequestedAt,
  quiesceMs,
  now = Date.now(),
}: {
  isDraining: boolean;
  runningJobs: number;
  runningTurnLeases: number;
  activeTurns?: number;
  backgroundTerminalProcesses?: number;
  exitRequestedAt?: number | null;
  quiesceMs?: number | null;
  now?: number;
}): boolean {
  if (!isDraining) return false;
  if (
    runningJobs > 0 ||
    runningTurnLeases > 0 ||
    activeTurns > 0 ||
    backgroundTerminalProcesses > 0
  ) {
    return false;
  }
  if (quiesceMs == null || quiesceMs < 0) return true;
  if (!exitRequestedAt || !Number.isFinite(exitRequestedAt)) return false;
  return now - exitRequestedAt >= quiesceMs;
}

function acpStorageFailureCode(err: unknown): string | undefined {
  const code = `${(err as any)?.code ?? ""}`.toUpperCase();
  const errno = `${(err as any)?.errno ?? ""}`.toUpperCase();
  const message = `${(err as any)?.message ?? err ?? ""}`.toLowerCase();
  if (
    [
      "ENOSPC",
      "EIO",
      "SQLITE_FULL",
      "SQLITE_IOERR",
      "SQLITE_CORRUPT",
      "SQLITE_NOTADB",
      "SQLITE_READONLY",
      "ACP_TERMINAL_STORAGE_TIMEOUT",
    ].includes(code) ||
    ["ENOSPC", "EIO"].includes(errno)
  ) {
    return code || errno;
  }
  if (message.includes("no space left on device")) return "ENOSPC";
  if (message.includes("disk i/o error")) return "SQLITE_IOERR";
  if (message.includes("input/output error")) return "EIO";
  if (message.includes("database or disk is full")) return "SQLITE_FULL";
  if (message.includes("database disk image is malformed")) {
    return "SQLITE_CORRUPT";
  }
  if (
    message.includes("attempt to write a readonly database") ||
    message.includes("readonly database")
  ) {
    return "SQLITE_READONLY";
  }
  if (message.includes("terminal storage timed out")) {
    return "ACP_TERMINAL_STORAGE_TIMEOUT";
  }
  return undefined;
}

function projectStorageFailureMessage(
  err: unknown,
  runtimeKind: "codex" | "acp",
): string {
  const code = acpStorageFailureCode(err);
  if (runtimeKind === "acp") {
    const cause =
      code === "ENOSPC" || code === "SQLITE_FULL"
        ? "This project ran out of storage"
        : code === "SQLITE_READONLY"
          ? "Project storage became read-only"
          : code === "SQLITE_CORRUPT" || code === "SQLITE_NOTADB"
            ? "The project's synchronization database is damaged"
            : "Project storage was temporarily unavailable";
    return `${cause} while saving this ACP harness turn. Execution may already have changed files or performed external actions. Restore storage availability and inspect the workspace and saved activity before starting another turn. This error does not automatically resubmit the turn.`;
  }
  if (code === "ENOSPC" || code === "SQLITE_FULL") {
    return "This project ran out of storage while saving the Codex turn. Free project disk space and retry.";
  }
  if (code === "SQLITE_READONLY") {
    return "Project storage became read-only while saving this Codex turn. CoCalc retained local recovery data; restart the project and retry.";
  }
  if (code === "SQLITE_CORRUPT" || code === "SQLITE_NOTADB") {
    return "Project storage could not save this Codex turn because its synchronization database is damaged. CoCalc retained local recovery data; contact support if restarting the project does not repair it.";
  }
  return "Project storage was temporarily unavailable while saving this Codex turn. CoCalc retained local recovery data and will retry automatically.";
}

export function isProjectAcpStorageError(err: unknown): boolean {
  return acpStorageFailureCode(err) != null;
}

export function isFatalAcpWorkerStorageError(err: unknown): boolean {
  return isProjectAcpStorageError(err);
}

export function shouldCompleteAcpTurnAfterTerminalStorageFailure({
  err,
  phase,
  finishedBy,
  terminalRowAlreadyPersisted,
  recoverableSummaryQueued = false,
}: {
  err: unknown;
  phase: string;
  finishedBy?: "summary" | "error" | "interrupt";
  terminalRowAlreadyPersisted: boolean;
  recoverableSummaryQueued?: boolean;
}): boolean {
  return (
    phase === "terminal-summary" &&
    finishedBy === "summary" &&
    (terminalRowAlreadyPersisted || recoverableSummaryQueued) &&
    acpStorageFailureCode(err) === "ACP_TERMINAL_STORAGE_TIMEOUT"
  );
}

function makeTerminalStorageTimeoutError({
  phase,
  timeoutMs,
}: {
  phase: string;
  timeoutMs: number;
}): Error {
  return Object.assign(
    new Error(
      `ACP terminal storage timed out during ${phase} after ${timeoutMs}ms`,
    ),
    { code: "ACP_TERMINAL_STORAGE_TIMEOUT" },
  );
}

async function withTimeout<T>({
  promise,
  timeoutMs,
  phase,
}: {
  promise: Promise<T>;
  timeoutMs: number;
  phase: string;
}): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return await promise;
  }
  let timeout: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => {
          reject(makeTerminalStorageTimeoutError({ phase, timeoutMs }));
        }, timeoutMs);
        timeout.unref?.();
      }),
    ]);
  } finally {
    if (timeout != null) {
      clearTimeout(timeout);
    }
  }
}

export function shouldExitAcpWorkerAfterHeartbeatFailure({
  consecutiveFailures,
  failureExitThreshold,
  fatalStorageError,
}: {
  consecutiveFailures: number;
  failureExitThreshold: number;
  fatalStorageError: boolean;
}): boolean {
  if (fatalStorageError) return true;
  if (failureExitThreshold <= 0) return false;
  return consecutiveFailures >= failureExitThreshold;
}

export async function recoverDetachedWorkerStartupState(
  client: ConatClient,
  opts: {
    workerContext?: DetachedWorkerContext | null;
    restartReason?: string;
  } = {},
): Promise<void> {
  const workerContext = opts.workerContext ?? null;
  const restartReason = opts.restartReason ?? "worker restart";
  const recoveryReason =
    workerContext != null
      ? restartReason || "ACP worker stopped unexpectedly"
      : "ACP worker stopped before turn startup";
  if (workerContext) {
    await recoverOrphanedAcpTurns(client, {
      liveOwnerIds: liveWorkerOwnerIds(workerContext.host_id),
      interruptedNotice: interruptedNoticeForRecoveryReason(recoveryReason),
      recoveryReason,
      autoResume: true,
    });
  } else {
    // Local Lite detached workers do not have a host-managed worker registry.
    // On startup, rely on lease-based orphan recovery only. Blindly
    // interrupting every running job here turns benign worker start races into
    // visible failures: a replacement worker can start while another worker is
    // still claiming or beginning a turn, and marking all running jobs
    // interrupted will kill that in-flight turn even though it is not actually
    // orphaned.
    //
    // We still accept a restartReason option so callers/tests can report the
    // intended recovery reason consistently elsewhere, but we intentionally do
    // not apply it as a blanket job-state rewrite here.
    void restartReason;
    await recoverOrphanedAcpTurns(client, {
      interruptedNotice: interruptedNoticeForRecoveryReason(restartReason),
      recoveryReason: restartReason,
      autoResume: true,
    });
  }
  await recoverOrphanedRunningAcpJobsWithoutLease({
    client,
    recoveryReason,
  });
  await recoverTerminalStaleAcpTurns(client, {
    recoveryReason,
  });
  await recoverPendingFailureRecoveryIntents({ client });
  reconcileOrphanedAcpSyncAttention(client);
}

function initializeAcpRuntime(client: ConatClient): void {
  if (!preferContainerExecutor()) installLiteCodexSpawner();
  // IMPORTANT: initialize sqlite with the same path used by the embedding
  // process before any ACP queue/lease tables are touched. Otherwise ACP can
  // accidentally lock the sqlite module onto a fallback cwd-relative file or a
  // Lite-only default that differs from project-host.
  const sqliteFilename =
    `${process.env.COCALC_LITE_SQLITE_FILENAME ?? ""}`.trim() ||
    path.join(data, "hub.db");
  initAcpDatabase({ legacyFilename: sqliteFilename });
  configureAcpSessionPublisher();
  conatClient = client;
  blobStore = getBlobstore(client);
}

let acpSessionPublisherConfigured = false;
let acpSessionPublisherOverride:
  | ((row: AcpSessionRow) => void | Promise<void>)
  | undefined;

export function setAcpSessionPublisherOverride(
  publisher: ((row: AcpSessionRow) => void | Promise<void>) | undefined,
): void {
  acpSessionPublisherOverride = publisher;
  if (acpSessionPublisherConfigured) {
    installAcpSessionPublisher();
  }
}

function installAcpSessionPublisher(): void {
  if (acpSessionPublisherOverride != null) {
    setAcpSessionPublisher(acpSessionPublisherOverride);
    return;
  }
  setAcpSessionPublisher(undefined);
}

function configureAcpSessionPublisher(): void {
  if (acpSessionPublisherConfigured) {
    return;
  }
  acpSessionPublisherConfigured = true;
  installAcpSessionPublisher();
}

export { publishActiveAcpSessions };

export function configureAcpDetachedWorkerRunning(
  ensureRunning: typeof ensureAcpWorkerRunning | undefined,
): void {
  ensureDetachedWorkerRunning = ensureRunning ?? ensureAcpWorkerRunning;
}

export async function runDetachedAcpQueueWorker(
  client: ConatClient,
  options: {
    idleExitMs?: number | null;
    restartReason?: string;
  } = {},
): Promise<void> {
  initializeAcpRuntime(client);
  acpExecutionOwnedByCurrentProcess = true;
  // A worker stopped by a signal exits without reaching the cleanup below;
  // remove its heartbeat file anyway, and those left by earlier workers.
  process.once("exit", () => clearAcpWorkerHeartbeatSync(process.pid));
  void sweepStaleAcpWorkerHeartbeats().catch(() => {});
  startAcpInterruptPoller();
  startAcpSteerPoller();
  if (typeof (client as any)?.waitUntilSignedIn === "function") {
    await (client as any).waitUntilSignedIn({ timeout: 5000 });
  }
  const idleExitMs =
    options.idleExitMs === undefined
      ? ACP_WORKER_IDLE_EXIT_MS
      : options.idleExitMs;
  const workerContext = projectHostWorkerContextFromEnv();
  if (workerContext) {
    const now = Date.now();
    workerContext.started_at = now;
    workerContext.last_heartbeat_at = now;
    workerContext.last_seen_running_jobs = 0;
    workerContext.last_queue_progress_at = now;
    workerContext.exit_requested_at ??=
      workerContext.state === "draining" ? now : null;
  }
  currentDetachedWorkerContext = workerContext ? { ...workerContext } : null;
  let workerStopReason: string | undefined;
  let workerHeartbeatTimer: NodeJS.Timeout | undefined;
  let workerControlService:
    | Awaited<ReturnType<typeof initAcpDaemonControlService>>
    | undefined;
  let workerFatalError: unknown;
  let workerHeartbeatFailureCount = 0;
  const markWorkerFatalError = ({
    err,
    reason,
  }: {
    err: unknown;
    reason: string;
  }): void => {
    if (workerFatalError != null) {
      return;
    }
    workerStopReason ??= reason;
    workerFatalError =
      err instanceof Error ? err : new Error(`${err ?? "unknown error"}`);
  };
  const throwIfWorkerFatalError = (): void => {
    if (workerFatalError != null) {
      throw workerFatalError;
    }
  };
  const snapshotDetachedWorkerState = (): AcpDaemonStatus | null => {
    if (!workerContext || !currentDetachedWorkerContext) {
      return null;
    }
    const runningTurnLeases = countRunningAcpTurnLeasesForWorker(
      workerContext.worker_id,
    );
    const runtimeStatus = getAcpAgentRuntimeStatus();
    return {
      worker_id: workerContext.worker_id,
      host_id: workerContext.host_id,
      pid: process.pid,
      bundle_version: workerContext.bundle_version,
      bundle_path: workerContext.bundle_path,
      state: currentDetachedWorkerContext.state,
      started_at: currentDetachedWorkerContext.started_at ?? Date.now(),
      last_heartbeat_at:
        currentDetachedWorkerContext.last_heartbeat_at ?? Date.now(),
      last_seen_running_jobs:
        currentDetachedWorkerContext.last_seen_running_jobs ?? 0,
      last_queue_progress_at:
        currentDetachedWorkerContext.last_queue_progress_at ??
        currentDetachedWorkerContext.started_at ??
        Date.now(),
      running_turn_leases: runningTurnLeases,
      live_app_server_runtimes: runtimeStatus.liveAppServerRuntimes,
      background_terminal_processes: runtimeStatus.backgroundTerminalProcesses,
      exit_requested_at: currentDetachedWorkerContext.exit_requested_at ?? null,
      stop_reason: currentDetachedWorkerContext.stop_reason ?? null,
    };
  };
  const requestDetachedWorkerDrain = ({
    reason,
  }: {
    reason?: string | null;
  } = {}): AcpDaemonStatus => {
    if (!workerContext || !currentDetachedWorkerContext) {
      throw new Error("detached ACP worker context is not initialized");
    }
    const runningJobs = countRunningAcpJobsForWorker(workerContext.worker_id);
    const runningTurnLeases = countRunningAcpTurnLeasesForWorker(
      workerContext.worker_id,
    );
    const runtimeStatus = getAcpAgentRuntimeStatus();
    const hasLiveWork =
      runningJobs > 0 ||
      runningTurnLeases > 0 ||
      runtimeStatus.activeTurns > 0 ||
      runtimeStatus.backgroundTerminalProcesses > 0 ||
      runtimeStatus.activeDescendantAgents > 0;
    if (hasLiveWork) {
      logger.info("draining ACP worker while its existing work continues", {
        worker_id: workerContext.worker_id,
        running_jobs: runningJobs,
        running_turn_leases: runningTurnLeases,
        active_turns: runtimeStatus.activeTurns,
        active_descendant_agents: runtimeStatus.activeDescendantAgents,
        background_terminal_processes:
          runtimeStatus.backgroundTerminalProcesses,
        reason,
      });
    }
    beginAcpWorkerDrain({
      context: currentDetachedWorkerContext,
      reason,
    });
    syncDetachedWorkerState();
    const status = snapshotDetachedWorkerState();
    if (status == null) {
      throw new Error("detached ACP worker status unavailable");
    }
    return status;
  };
  const syncDetachedWorkerState = (): {
    state: AcpWorkerState;
    runningJobs: number;
    runningTurnLeases: number;
    backgroundTerminalProcesses: number;
  } | null => {
    if (!workerContext || !currentDetachedWorkerContext) {
      return null;
    }
    const now = Date.now();
    const nextState = currentDetachedWorkerContext.state;
    currentDetachedWorkerContext.state = nextState;
    const runningJobs = countRunningAcpJobsForWorker(workerContext.worker_id);
    const runningTurnLeases = countRunningAcpTurnLeasesForWorker(
      workerContext.worker_id,
    );
    const runtimeStatus = getAcpAgentRuntimeStatus();
    currentDetachedWorkerContext.last_heartbeat_at = now;
    currentDetachedWorkerContext.last_seen_running_jobs = runningJobs;
    heartbeatAcpWorker({
      worker_id: workerContext.worker_id,
      pid: process.pid,
      state: nextState,
      last_seen_running_jobs: runningJobs,
      live_app_server_runtimes: runtimeStatus.liveAppServerRuntimes,
      background_terminal_processes: runtimeStatus.backgroundTerminalProcesses,
      last_queue_progress_at:
        currentDetachedWorkerContext.last_queue_progress_at ?? null,
    });
    if (
      shouldStopDetachedWorkerForDrain({
        isDraining: nextState === "draining",
        runningJobs,
        runningTurnLeases,
        activeTurns:
          runtimeStatus.activeTurns + runtimeStatus.activeDescendantAgents,
        backgroundTerminalProcesses: runtimeStatus.backgroundTerminalProcesses,
        exitRequestedAt: currentDetachedWorkerContext.exit_requested_at ?? null,
        quiesceMs: ACP_WORKER_DRAIN_QUIESCE_MS,
        now,
      })
    ) {
      workerStopReason ??=
        currentDetachedWorkerContext.stop_reason ?? "drained";
    }
    workerHeartbeatFailureCount = 0;
    return {
      state: nextState,
      runningJobs,
      runningTurnLeases,
      backgroundTerminalProcesses: runtimeStatus.backgroundTerminalProcesses,
    };
  };
  try {
    await recordAcpWorkerHeartbeat({ pid: process.pid });
    if (workerContext) {
      upsertAcpWorker({
        worker_id: workerContext.worker_id,
        host_id: workerContext.host_id,
        bundle_version: workerContext.bundle_version,
        bundle_path: workerContext.bundle_path,
        pid: process.pid,
        pid_start_time_ticks: processStartTimeTicks(process.pid),
        state: workerContext.state,
        started_at: workerContext.started_at ?? Date.now(),
        last_heartbeat_at: workerContext.last_heartbeat_at ?? Date.now(),
        last_seen_running_jobs: 0,
        last_queue_progress_at:
          workerContext.last_queue_progress_at ?? Date.now(),
        exit_requested_at: workerContext.exit_requested_at ?? null,
        stopped_at: null,
        stop_reason: null,
      });
      syncDetachedWorkerState();
      workerControlService = await initAcpDaemonControlService({
        client,
        host_id: workerContext.host_id,
        worker_id: workerContext.worker_id,
        getStatus: () => {
          const status = snapshotDetachedWorkerState();
          if (status == null) {
            throw new Error("detached ACP worker status unavailable");
          }
          return status;
        },
        requestDrain: ({ reason } = {}) =>
          requestDetachedWorkerDrain({ reason }),
        fenceProject: async ({ project_id, reason, resume }) => ({
          project_id,
          ...(await fenceAcpProjectAfterStop({ project_id, reason, resume })),
        }),
      });
    }
    workerHeartbeatTimer = setInterval(() => {
      void recordAcpWorkerHeartbeat({ pid: process.pid });
      if (workerContext) {
        try {
          syncDetachedWorkerState();
        } catch (err) {
          workerHeartbeatFailureCount += 1;
          const fatalStorageError = isFatalAcpWorkerStorageError(err);
          const shouldExit = shouldExitAcpWorkerAfterHeartbeatFailure({
            consecutiveFailures: workerHeartbeatFailureCount,
            failureExitThreshold: ACP_WORKER_HEARTBEAT_FAILURE_EXIT_THRESHOLD,
            fatalStorageError,
          });
          logger.warn("ACP worker heartbeat failed", {
            instance: ACP_INSTANCE_ID,
            consecutive_failures: workerHeartbeatFailureCount,
            failure_exit_threshold: ACP_WORKER_HEARTBEAT_FAILURE_EXIT_THRESHOLD,
            fatal_storage_error: fatalStorageError,
            exits_worker: shouldExit,
            err,
          });
          // syncDetachedWorkerState only touches the ACP worker's own
          // coordination SQLite state. Project-scoped persist/storage failures
          // are handled by the affected turn and must not restart the
          // project-host-wide ACP worker.
          if (shouldExit) {
            markWorkerFatalError({
              err,
              reason: fatalStorageError
                ? "fatal_worker_storage_error"
                : "heartbeat_failed",
            });
            logger.warn(
              "ACP worker heartbeat failure is fatal; exiting for supervisor restart",
              {
                instance: ACP_INSTANCE_ID,
                pid: process.pid,
                reason: workerStopReason,
                consecutive_failures: workerHeartbeatFailureCount,
                fatal_storage_error: fatalStorageError,
                err,
              },
            );
          }
        }
      }
    }, ACP_WORKER_HEARTBEAT_MS);
    workerHeartbeatTimer.unref?.();
    logger.warn("starting ACP queue worker", {
      instance: ACP_INSTANCE_ID,
      pid: process.pid,
      poll_ms: ACP_WORKER_POLL_MS,
      idle_exit_ms: idleExitMs,
    });
    startRetiredAutomationJobSweep();
    const inProgress = new Set<string>();
    const lostWorkers = new RunBeside({
      maxMs: ACP_ORPHAN_RECOVERY_MAX_MS,
      run: async (isOver) => {
        if (workerContext) {
          await recoverOrphanedAcpTurns(client, {
            liveOwnerIds: liveWorkerOwnerIds(workerContext.host_id),
            interruptedNotice: WORKER_INTERRUPTED_NOTICE,
            recoveryReason: "ACP worker stopped unexpectedly",
            autoResume: true,
            isOver,
            inProgress,
          });
        }
        await recoverOrphanedRunningAcpJobsWithoutLease({
          client,
          recoveryReason:
            workerContext != null
              ? "ACP worker stopped unexpectedly"
              : "ACP worker stopped before turn startup",
          isOver,
        });
      },
      onError: (err) => {
        logger.warn("failed to clean up after lost ACP workers", err);
      },
    });
    let idleSince = 0;
    let lastRecoveryAt = Date.now();
    while (true) {
      throwIfWorkerFatalError();
      // Draining workers must keep polling so they can finish continuations
      // pinned to an app-server runtime that they still own. The claim guard
      // prevents them from accepting any unpinned or foreign work.
      kickAllQueuedAcpJobs();
      if (Date.now() - lastRecoveryAt >= ACP_ORPHAN_RECOVERY_POLL_MS) {
        lastRecoveryAt = Date.now();
        await recoverCurrentWorkerStuckAcpTurns(client, {
          recoveryReason: "backend lost live Codex turn",
        });
        // Also while this worker is busy, which can be for hours. The loop
        // doesn't wait: a chat that can't be opened takes 10 s per turn.
        lostWorkers.start();
        await recoverPendingFailureRecoveryIntents({ client });
        reconcileOrphanedAcpSyncAttention(client);
      }
      const runtimeStatus = getAcpAgentRuntimeStatus();
      const hasWork =
        hasQueuedOrRunningAcpJobs() ||
        runtimeStatus.activeTurns > 0 ||
        runtimeStatus.backgroundTerminalProcesses > 0 ||
        runtimeStatus.activeDescendantAgents > 0;
      if (hasWork) {
        idleSince = 0;
      } else if (!idleSince) {
        idleSince = Date.now();
      }
      throwIfWorkerFatalError();
      if (workerStopReason) {
        // (a turn that it has ended is still to be continued)
        await lostWorkers.finish();
        logger.warn("stopping ACP queue worker after drain", {
          instance: ACP_INSTANCE_ID,
          pid: process.pid,
          reason: workerStopReason,
        });
        return;
      } else if (
        !lostWorkers.isRunning() &&
        shouldStopDetachedWorkerForIdle({
          hasWork,
          idleSince,
          idleExitMs,
        })
      ) {
        logger.warn("stopping ACP queue worker after idle timeout", {
          instance: ACP_INSTANCE_ID,
          pid: process.pid,
          idle_ms: Date.now() - idleSince,
        });
        workerStopReason = "idle_timeout";
        return;
      }
      await sleep(ACP_WORKER_POLL_MS);
      throwIfWorkerFatalError();
    }
  } finally {
    if (workerHeartbeatTimer != null) {
      clearInterval(workerHeartbeatTimer);
    }
    await clearAcpWorkerHeartbeat({ pid: process.pid });
    workerControlService?.close();
    if (workerContext) {
      try {
        releaseAcpRuntimeOwnersForWorker(workerContext.worker_id);
        stopAcpWorker({
          worker_id: workerContext.worker_id,
          reason: workerStopReason ?? "shutdown",
        });
      } catch (err) {
        logger.warn("failed to mark ACP worker stopped during shutdown", {
          instance: ACP_INSTANCE_ID,
          worker_id: workerContext.worker_id,
          reason: workerStopReason ?? "shutdown",
          err,
        });
      }
      currentDetachedWorkerContext = null;
    }
  }
}

type ExecutorAdapters = {
  workspaceRoot: string;
  fileAdapter: FileAdapter;
  terminalAdapter: TerminalAdapter;
  commandHandlers?: Record<string, any>;
};

function buildExecutorAdapters(
  executor: AcpExecutor,
  workspaceRoot: string,
  hostRoot: string,
): ExecutorAdapters {
  // In container mode we expect:
  // - container paths to live under the in-container workspace root
  // - host paths to point to the bind mount on the host
  // This lets us distinguish whether an incoming absolute path is host-side or
  // container-side. Warn early if we can't tell the difference.
  if (workspaceRoot === hostRoot && workspaceRoot !== "/") {
    logger.warn("hostRoot unexpectedly looks like a container path", {
      workspaceRoot,
      hostRoot,
    });
  }

  const shellHandler = async ({ command, args, cwd, env }: any) => {
    logger.debug("shellHandler exec", {
      command,
      args,
      cwd,
      env,
      workspaceRoot: normalizedWorkspace,
      hostRoot: normalizedHostRoot,
    });
    const joined =
      args && Array.isArray(args) && args.length > 0
        ? `${command} ${args.join(" ")}`
        : command;
    const result = await executor.exec(joined, {
      cwd,
      env,
    });
    return {
      output: `${result.stdout ?? ""}${result.stderr ?? ""}`,
      exitStatus: result.exitCode ?? undefined,
      signal: result.signal,
    };
  };

  const normalizedWorkspace = path.normalize(workspaceRoot || "/");
  const normalizedHostRoot = hostRoot ? path.normalize(hostRoot) : undefined;

  const toRelative = (p: string): string => {
    const absolute = path.isAbsolute(p)
      ? path.normalize(p)
      : path.resolve(normalizedWorkspace, path.normalize(p));

    // If the path is under the host mount, prefer that mapping.
    if (normalizedHostRoot && absolute.startsWith(normalizedHostRoot)) {
      const relHost = path.relative(normalizedHostRoot, absolute);
      if (relHost.startsWith("..")) {
        throw new Error(`path ${absolute} is outside host root`);
      }
      return relHost || ".";
    }

    // Otherwise, treat it as a container path relative to the workspaceRoot.
    const rel = path.relative(normalizedWorkspace, absolute);
    if (rel.startsWith("..")) {
      throw new Error(`path ${absolute} is outside workspace root`);
    }
    return rel || ".";
  };

  const fileAdapter: FileAdapter = {
    readTextFile: async (p: string) => {
      const rel = toRelative(p);
      return await executor.readTextFile(rel);
    },
    writeTextFile: async (p: string, content: string) => {
      const rel = toRelative(p);
      await executor.writeTextFile(rel, content);
    },
    toString: () => `FileAdapter(${executor})`,
  };

  const terminalAdapter: TerminalAdapter = {
    toString: () => `TerminalAdapter(${executor})`,
    async start(options: TerminalStartOptions, onOutput) {
      const { command, args, cwd, env, limit } = options;
      const joined =
        args && Array.isArray(args) && args.length > 0
          ? `${command} ${args.join(" ")}`
          : command;
      const relCwd = cwd ? toRelative(cwd) : undefined;
      const result = await executor.exec(joined, {
        cwd: relCwd,
        env,
      });
      let output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
      let truncated = false;
      if (limit != null && output.length > limit) {
        output = output.slice(output.length - limit);
        truncated = true;
      }
      await onOutput(output);
      const exitStatus = {
        exitCode: result.exitCode ?? undefined,
        signal: result.signal,
      };
      return {
        async kill() {
          /* no-op for non-streaming exec */
        },
        async waitForExit() {
          return { exitStatus, output, truncated };
        },
      };
    },
  };

  return {
    workspaceRoot,
    fileAdapter,
    terminalAdapter,
    commandHandlers: {
      bash: shellHandler,
      sh: shellHandler,
      zsh: shellHandler,
    },
  };
}

async function ensureAgent(
  projectId: string,
  useNativeTerminal: boolean,
  bindings: ExecutorAdapters,
): Promise<AcpAgent> {
  const key = JSON.stringify([
    projectId,
    useNativeTerminal ? "native" : "proxy",
    bindings.workspaceRoot,
  ]);
  const existing = agents.get(key);
  if (existing != null) return existing;
  const mode = process.env.COCALC_ACP_MODE;
  logger.debug("ensureAgent", { mode, useNativeTerminal });
  if (mode === "echo") {
    logger.debug("ensureAgent: creating echo agent");
    const echo = new EchoAgent();
    agents.set(key, echo);
    agentProjectIds.set(echo, projectId);
    return echo;
  }
  if (mode === "mock") {
    logger.debug("ensureAgent: creating mock agent");
    const script = await loadAcpMockScript();
    const mock = new MockAgent(script);
    agents.set(key, mock);
    agentProjectIds.set(mock, projectId);
    return mock;
  }
  try {
    logger.debug("ensureAgent: creating codex app-server agent");
    const created = await CodexAppServerAgent.create({
      binaryPath: process.env.COCALC_CODEX_BIN,
      cwd: bindings.workspaceRoot ?? process.cwd(),
      attentionHandler: createCodexAttentionHandler(conatClient!, {
        onSyncResponseResolved: persistAttentionResponseProjection,
      }),
      uploadGeneratedImage: uploadGeneratedImageBlob,
      onOutstandingWorkChanged: async ({
        sessionId,
        projectId,
        accountId,
        chat,
        managerState,
        activeDescendantThreadIds,
        activeDescendants,
        backgroundTerminals,
        maxConcurrentSubagents,
      }) => {
        if (!chat?.message_id) return;
        const outstanding = activeDescendants + backgroundTerminals;
        let existingMetadata: Record<string, unknown> = {};
        const metadataJson = getAcpSessionByOpId(
          chat.message_id,
        )?.metadata_json;
        if (metadataJson) {
          try {
            const parsed = JSON.parse(metadataJson);
            if (
              parsed &&
              typeof parsed === "object" &&
              !Array.isArray(parsed)
            ) {
              existingMetadata = parsed;
            }
          } catch {
            // Invalid legacy metadata must not block retained-work monitoring.
          }
        }
        upsertAcpSession({
          session_id: sessionId,
          op_id: chat.message_id,
          project_id: projectId,
          account_id: accountId,
          approver_account_id: accountId,
          path: chat.path,
          thread_id: chat.thread_id,
          message_id: chat.message_id,
          parent_message_id: chat.parent_message_id,
          state: outstanding > 0 ? "possibly_active" : managerState,
          agent_kind: "codex",
          run_kind: "interactive",
          finished_at: outstanding > 0 ? null : Date.now(),
          last_heartbeat_at: Date.now(),
          metadata: {
            ...existingMetadata,
            active_descendant_thread_ids: activeDescendantThreadIds,
            active_descendant_agents: activeDescendants,
            max_concurrent_subagents: maxConcurrentSubagents,
            subagent_limit_exceeded:
              maxConcurrentSubagents != null &&
              activeDescendants > maxConcurrentSubagents,
            background_terminal_processes: backgroundTerminals,
            manager_finished: true,
            ai_usage_may_continue: outstanding > 0,
          },
        });
        if (conatClient) {
          await withChatSyncDB({
            client: conatClient,
            project_id: projectId,
            path: chat.path,
            fn: async (syncdb) => {
              syncdb.set({
                event: "chat",
                date: chat.message_date,
                sender_id: chat.sender_id,
                message_id: chat.message_id,
                thread_id: chat.thread_id,
                parent_message_id: chat.parent_message_id,
                acp_manager_finished: true,
                acp_active_descendant_thread_ids: activeDescendantThreadIds,
                acp_active_descendant_agents: activeDescendants,
                acp_max_concurrent_subagents: maxConcurrentSubagents,
                acp_subagent_limit_exceeded:
                  maxConcurrentSubagents != null &&
                  activeDescendants > maxConcurrentSubagents,
                acp_background_terminal_processes: backgroundTerminals,
                acp_ai_usage_may_continue: outstanding > 0,
              });
              syncdb.commit();
              await syncdb.save();
            },
          });
        }
      },
      onRuntimeOwnershipChanged: async ({
        state,
        sessionId,
        projectId,
        accountId,
        path,
      }) => {
        const worker = currentDetachedWorkerContext;
        if (!worker) return;
        if (state === "owned") {
          upsertAcpRuntimeOwner({
            session_id: sessionId,
            worker_id: worker.worker_id,
            project_id: projectId,
            account_id: accountId,
            path,
          });
        } else {
          releaseAcpRuntimeOwner({
            project_id: projectId,
            session_id: sessionId,
            worker_id: worker.worker_id,
          });
        }
      },
    });
    logger.info("codex agent ready", { key, backend: "app-server" });
    agents.set(key, created);
    agentProjectIds.set(created, projectId);
    return created;
  } catch (err) {
    // Fail loudly: use an echo agent that emits an explicit error to the user.
    logger.error("failed to start codex agent; using echo agent", err);
    const echo = new EchoAgent(
      `ERROR: codex failed to start (${(err as Error)?.message ?? "unknown error"})`,
    );
    agents.set(key, echo);
    agentProjectIds.set(echo, projectId);
    return echo;
  }
}

function agentsForProject(projectId: string): AcpAgent[] {
  return [...agents.values()].filter(
    (agent) => agentProjectIds.get(agent) === projectId,
  );
}

type AcpExecutionResult = {
  terminalState: "completed" | "error" | "interrupted";
  error?: string;
  recoveryCode?: CodexAcpRecoveryErrorCode;
  recoveryDetail?: string;
  outcome: TurnOutcome;
};

function paymentSourceFromAuthSource({
  authSource,
  accountId,
  projectId,
}: {
  authSource?: string | null;
  accountId?: string | null;
  projectId?: string | null;
}): {
  kind: string;
  id?: string | null;
  label: string;
  owner_account_id?: string | null;
} | null {
  switch (`${authSource ?? ""}`.trim()) {
    case "subscription":
      return {
        kind: "account_plan",
        id: accountId ?? null,
        label: "ChatGPT Plan",
        owner_account_id: accountId ?? null,
      };
    case "account-api-key":
      return {
        kind: "user_api_key",
        id: accountId ?? null,
        label: "OpenAI account API key",
        owner_account_id: accountId ?? null,
      };
    case "project-api-key":
      return {
        kind: "project_secret",
        id: projectId ?? null,
        label: "Project OpenAI API key",
      };
    case "site-api-key":
      return {
        kind: "site_api_key",
        label: "Site OpenAI API key",
      };
    case "shared-home":
      return {
        kind: "shared_home",
        label: "Shared Codex home",
      };
    default:
      return null;
  }
}

async function executeAcpRequest({
  stream,
  ...request
}: AcpRequest & {
  stream: (payload?: AcpStreamPayload | null) => Promise<void>;
}): Promise<AcpExecutionResult> {
  const reqId = randomUUID();
  // Auto: the subscription this turn runs on, picked now.
  const pool = await dispatchClaudePoolTurn(request);
  request = prepareHarnessRequest(pool.request);
  const harness = request.runtime?.kind === "acp";
  const startedAt = Date.now();
  const { config } = request;
  const projectId = request.chat?.project_id ?? request.project_id;
  const sessionMode = resolveCodexSessionMode(config);
  const workspaceRoot = harness
    ? request.runtime!.profile.cwd
    : resolveWorkspaceRoot(config);
  logger.debug("evaluate: start", {
    reqId,
    session_id: request.session_id,
    chat: redactChatForLog(request.chat),
    projectId,
    config,
    sessionMode,
    workspaceRoot,
  });
  if (!projectId) {
    throw Error("project_id must be set");
  }
  await authorizeAgentDeliveryExecution(request, hubApi.agent);
  const mentionReferences = harness
    ? []
    : await resolveHumanTurnMentions(request, hubApi.agent);
  // A project-host's agent worker has no artifact catalog: its chips are
  // named to the agent instead of bound (never a failed turn).
  const { references: artifactReferences, note: artifactNote } =
    await humanTurnArtifacts(request, hubApi.artifactCatalog);
  const executor: AcpExecutor = preferContainerExecutor()
    ? new ContainerExecutor({
        projectId,
        workspaceRoot,
        conatClient: conatClient!,
      })
    : new LocalExecutor(workspaceRoot);
  const effectiveConfig = {
    ...(config ?? {}),
    workingDirectory: workspaceRoot,
  };
  const useContainer = preferContainerExecutor();
  const runtimeEnv = harness
    ? undefined
    : await buildCodexRuntimeEnv({
        request,
        projectId,
        includeCliBin: !useContainer,
        useContainer,
      });
  const hostRoot =
    useContainer && executor instanceof ContainerExecutor
      ? executor.getMountPoint()
      : workspaceRoot;
  const hostProjectRoot =
    useContainer && executor instanceof ContainerExecutor
      ? executor.getProjectMountPoint()
      : undefined;
  // Container mode must always proxy terminals (useNativeTerminal=false) so ACP
  // routes commands through our adapter into the project container. In local
  // mode, respect "auto" behavior.
  const useNativeTerminal = useContainer ? false : sessionMode === "auto";
  logger.debug("evaluate: mode selection", {
    useContainer,
    workspaceRoot,
    project_id: projectId,
    useNativeTerminal,
  });
  if (useContainer && !conatClient) {
    throw Error("conat client must be initialized");
  }
  const bindings = buildExecutorAdapters(executor, workspaceRoot, hostRoot);
  const harnessKey = harness ? harnessRuntimeKey(request) : undefined;
  if (harnessKey) {
    const conversationKey = JSON.stringify([
      projectId,
      request.account_id,
      request.chat!.path,
      request.chat!.thread_id,
    ]);
    const previousKey = harnessConversationProfiles.get(conversationKey);
    if (previousKey && previousKey !== harnessKey && agents.has(previousKey)) {
      if (JSON.parse(previousKey)[0] !== harnessProfileKey(request)) {
        throw Error(
          "Start a fresh conversation to change a retained ACP harness profile",
        );
      }
      const previousAgent = agents.get(previousKey)!;
      if (!previousAgent.dispose)
        throw Error("Cannot retire the previous ACP harness runtime");
      await previousAgent.dispose();
      if (agents.get(previousKey) === previousAgent) agents.delete(previousKey);
      agentProjectIds.delete(previousAgent);
    }
    harnessConversationProfiles.set(conversationKey, harnessKey);
  }
  let currentAgent = harnessKey ? agents.get(harnessKey) : undefined;
  // This turn takes the agent, so it is not idle. Synchronous with the get
  // above, so an idle disposal cannot remove it in between.
  if (harnessKey) harnessIdle.acquire(harnessKey);
  // Once, when the turn ends: dispose the agent if no turn takes it soon.
  const releaseHarness = () => {
    if (!harnessKey) return;
    harnessIdle.release(
      harnessKey,
      currentAgent && agents.get(harnessKey) === currentAgent
        ? currentAgent
        : undefined,
    );
  };
  let materialized: Awaited<ReturnType<typeof materializeBlobs>>;
  try {
    if (harnessKey && !currentAgent) {
      currentAgent = await createHarnessAgent(
        request,
        createCodexAttentionHandler(conatClient!, {
          runtimeLabel:
            request.runtime?.profile.id === "claude-code" ? "Claude" : "Agent",
          onSyncResponseResolved: persistAttentionResponseProjection,
        }),
      );
      agents.set(harnessKey, currentAgent);
      agentProjectIds.set(currentAgent, projectId);
      harnessAgents.add(currentAgent);
    }
    currentAgent ??= await ensureAgent(projectId, useNativeTerminal, bindings);
    materialized = await materializeBlobs(
      request.prompt ?? "",
      projectId,
      useContainer && hostProjectRoot
        ? projectBlobMaterializationRoots({
            hostProjectRoot,
            runtimeProjectRoot: DEFAULT_PROJECT_RUNTIME_HOME,
          })
        : undefined,
      !!harness,
    );
  } catch (err) {
    releaseHarness();
    throw err;
  }
  const { prompt, local_images, image_attachments, cleanup } = materialized;
  try {
    if (!conatClient) {
      throw Error("conat client must be initialized");
    }
    const chatContext = request.chat
      ? {
          ...request.chat,
          started_at_ms:
            Number(request.chat.started_at_ms) > 0
              ? Number(request.chat.started_at_ms)
              : startedAt,
        }
      : undefined;
    const chatWriter = chatContext
      ? new ChatStreamWriter({
          metadata: chatContext,
          runtimeKind: harness ? "acp" : "codex",
          agentLabel:
            request.runtime?.profile.id === "claude-code"
              ? "Claude"
              : undefined,
          client: conatClient,
          approverAccountId: request.account_id,
          sessionKey: request.session_id,
          workspaceRoot,
          hostWorkspaceRoot: hostRoot,
          hostProjectRoot,
        })
      : null;

    let recoveryCode: CodexAcpRecoveryErrorCode | undefined;
    let recoveryDetail: string | undefined;
    // What the turn did and how it failed, for its outcome.
    const toolUse = toolUseTracker();
    let streamedFailure: TurnFailure | undefined;
    let streamedCode: string | undefined;
    const captureRecoveryCode = (payload?: AcpStreamPayload | null) => {
      toolUse.observe(payload);
      if (payload?.type === "error") {
        streamedFailure ??= payload.failure;
        streamedCode ??= payload.code;
      }
      if (harness) return;
      if (payload?.type !== "error") return;
      const directive = failureRecoveryDirective(payload.code, payload.error);
      if (!directive || recoveryCode) return;
      recoveryCode = directive.code;
      recoveryDetail = `${payload.error ?? ""}`.trim() || undefined;
    };
    let wrappedStream;
    stream({ type: "status", state: "init" });
    if (chatWriter != null) {
      await chatWriter.waitUntilReady();
      if (chatWriter.isClosed()) {
        throw Error(
          `failed to initialize chat writer -- ${chatWriter.syncdbError}`,
        );
      }
      wrappedStream = async (payload?: AcpStreamPayload | null) => {
        captureRecoveryCode(payload);
        reportAgentModelFromEvent(request, payload);
        try {
          await chatWriter.handle(payload);
        } catch (err) {
          if (harness) throw err;
          if (payload?.type === "event" && payload.event.type === "goal")
            throw err;
          logger.warn("chat writer handle failed", err);
        }
        if (payload == null) {
          stream(null);
        }
      };
    } else {
      wrappedStream = async (payload?: AcpStreamPayload | null) => {
        captureRecoveryCode(payload);
        reportAgentModelFromEvent(request, payload);
        await stream(payload);
      };
    }

    let terminalState: AcpExecutionResult["terminalState"] = "completed";
    let terminalError: string | undefined;
    // To tell whether a harness killed mid-turn hit the project's memory limit.
    const memoryBefore = harness
      ? await readProjectMemoryEvents(projectId)
      : {};
    try {
      logger.debug("evaluate: running", {
        reqId,
      });
      stream({ type: "status", state: "running" });
      let terminalFallbackError: string | undefined;
      try {
        // Host-computed for this turn's account and only for native Codex and
        // the qualified Claude harness; any wire value is dropped.
        const memory =
          !harness || isQualifiedClaudeCodeProfile(request.runtime?.profile)
            ? await loadAgentMemoryContext(
                projectId,
                request.account_id,
                request.chat,
              )
            : {};
        if (memory.event) {
          await wrappedStream({ type: "event", event: memory.event });
        }
        if (pool.hold) {
          // No subscription in Auto can take it (each is at its limit, or
          // needs reconnecting): held like a turn that ran into that.
          throw withTurnFailure(
            new Error(pool.hold.message),
            pool.hold.failure,
          );
        }
        if (pool.event) {
          await wrappedStream({ type: "event", event: pool.event });
        }
        beginClaudePoolTurnUsage(request);
        // The person's local time (and place, if they allow it), so the
        // agent does not assume UTC for "today" or "6am".
        const userTimeContext = agentUserTimeContext(
          request.account_id,
          request.chat?.user_locale,
        );
        await currentAgent.evaluate({
          ...request,
          agent_memory_context:
            [userTimeContext, memory.context].filter(Boolean).join("\n\n") ||
            undefined,
          mentionReferences,
          readPendingGoal: harness ? undefined : chatWriter?.readPendingGoal,
          prompt: withComputerNote(
            artifactReferences.length
              ? `${augmentPromptWithAgentMentions(prompt, mentionReferences)}\n\nBound artifact references for this human turn (identity only, not access permission):\n${JSON.stringify(artifactReferences)}\nUse these exact source locators, not the displayed @names. These artifacts are in the current project; read their current content through the project chat artifact tools before editing. Do not infer other artifacts or projects from names.`
              : augmentPromptWithAgentMentions(prompt, mentionReferences),
            [humanTurnComputerNote(request), artifactNote]
              .filter(Boolean)
              .join("\n\n"),
          ),
          local_images: harness ? undefined : local_images,
          image_attachments: harness ? image_attachments : undefined,
          runtime_env: runtimeEnv,
          config: harness ? undefined : effectiveConfig,
          stream: wrappedStream,
        });
        logger.debug("evaluate: done", { reqId });
      } catch (err) {
        logger.warn("evaluate: agent failed", { reqId, err });
        if (harnessKey) {
          await currentAgent.dispose?.();
          if (agents.get(harnessKey) === currentAgent)
            agents.delete(harnessKey);
          agentProjectIds.delete(currentAgent);
        }
        // A persisted, provider-confirmed cancellation is terminal, not a
        // failure. The adapter still throws so its retained process is disposed.
        if (!(harness && chatWriter?.getTerminalState() === "interrupted")) {
          terminalFallbackError = `${harness ? "ACP harness" : "codex agent"} failed: ${(err as Error)?.message ?? err}`;
          if (harness) {
            const killed = await harnessKilledFailure({
              err,
              projectId,
              memoryBefore,
              agent:
                request.runtime?.profile.id === "claude-code"
                  ? "Claude"
                  : "The agent",
              resumable:
                Number(request.recovery_count ?? 0) <
                HARNESS_KILLED_MAX_RECOVERIES,
            });
            if (killed) {
              terminalFallbackError = killed.message;
              recoveryCode = CODEX_ACP_RECOVERY_ERROR_CODE.harnessKilled;
              recoveryDetail = killed.detail;
            }
          }
          const failure = turnFailureOf(err);
          if (harness && failure?.kind === "sign-in" && failure.credential_id) {
            // Say which: Auto chose it, and it is otherwise only in the
            // activity log.
            const detail = `${(err as Error)?.message ?? err}`.replace(
              /^Claude refused the subscription's sign-in\.\s*/,
              "",
            );
            terminalFallbackError = `Claude refused the sign-in of ${claudeSubscriptionRef(failure.credential_id)}. ${detail}`;
            // On one chosen subscription: flags it in the payment settings
            // (the turn's end does not wait for that). Auto does so as it
            // picks another one.
            if (!request.harness_pool)
              void reportRefusedSignIn(
                request,
                failure,
                Date.now() - startedAt,
              );
          }
          try {
            await wrappedStream({
              type: "error",
              error: terminalFallbackError,
              ...(failure ? { failure } : {}),
            });
          } catch (streamErr) {
            logger.warn("evaluate: failed to stream error", streamErr);
          }
        }
      }
      if (chatWriter != null) {
        const snapshot = chatWriter.watchdogSnapshot();
        if (!snapshot.finished) {
          logger.warn("evaluate: forcing terminal ACP payload", {
            reqId,
            messageDate: snapshot.messageDate,
            path: snapshot.path,
            events: snapshot.events,
            fallback: terminalFallbackError ? "error" : "summary",
          });
          try {
            await chatWriter.handle(
              terminalFallbackError
                ? { type: "error", error: terminalFallbackError }
                : { type: "summary", finalResponse: "" },
            );
          } catch (err) {
            logger.warn("evaluate: failed forced terminal payload", {
              reqId,
              err,
            });
          }
        }
      }
    } finally {
      endClaudePoolTurnUsage(request);
      terminalState = chatWriter?.getTerminalState() ?? terminalState;
      terminalError =
        terminalState === "error"
          ? chatWriter?.getTerminalErrorText()
          : undefined;
      const elapsedMs = Date.now() - startedAt;
      logger.debug("evaluate: end", { reqId, elapsedMs });
      // TODO: we might not want to immediately close, since there is
      // overhead in creating the syncdoc each time.
      chatWriter?.dispose();
      if (
        chatWriter != null &&
        !(await waitForChatWriterDisposal(chatWriter))
      ) {
        logger.warn("timed out disposing ACP chat writer; continuing cleanup", {
          reqId,
          project_id: request.chat?.project_id,
          path: request.chat?.path,
          thread_id: request.chat?.thread_id,
          message_id: request.chat?.message_id,
          timeout_ms: ACP_CHAT_WRITER_DISPOSE_TIMEOUT_MS,
        });
      }
    }
    return {
      terminalState,
      error: terminalError,
      recoveryCode,
      recoveryDetail,
      outcome: turnOutcomeOf({
        terminalState,
        failure: streamedFailure,
        code: recoveryCode ?? streamedCode,
        error: terminalError,
        toolRan: toolUse.ran,
      }),
    };
  } finally {
    releaseHarness();
    await cleanup();
  }
}

async function waitForChatWriterDisposal(
  writer: Pick<ChatStreamWriter, "waitUntilDisposed">,
  timeoutMs: number = ACP_CHAT_WRITER_DISPOSE_TIMEOUT_MS,
): Promise<boolean> {
  try {
    await withTimeout({
      promise: writer.waitUntilDisposed(),
      timeoutMs,
      phase: "chat-writer-dispose",
    });
    return true;
  } catch {
    return false;
  }
}

function acpJobThreadKey({
  project_id,
  path,
  thread_id,
}: {
  project_id: string;
  path: string;
  thread_id: string;
}): string {
  return `${project_id}:${path}:${thread_id}`;
}

function maybeDecorateQueuedPromptForJob({
  prompt,
  job,
}: {
  prompt: string;
  job: Pick<AcpJobRow, "created_at" | "recovery_parent_op_id" | "send_mode">;
}): string {
  if (job.send_mode === "immediate") return prompt;
  const delayMs = Date.now() - job.created_at;
  if (
    !Number.isFinite(delayMs) ||
    delayMs < ACP_QUEUED_PROMPT_NOTE_THRESHOLD_MS
  ) {
    return prompt;
  }
  return [
    job.recovery_parent_op_id
      ? `System note: this automatic recovery continuation waited ${formatQueuedDelay(delayMs)} before running.`
      : `System note: this message was queued for ${formatQueuedDelay(delayMs)} while another turn was active, and is being sent automatically now.`,
    "",
    prompt,
  ].join("\n");
}

async function withChatSyncDB<T>({
  client,
  project_id,
  path,
  fn,
  readyTimeoutMs,
}: {
  client: ConatClient;
  project_id: string;
  path: string;
  fn: (syncdb: SyncDB) => Promise<T>;
  readyTimeoutMs?: number;
}): Promise<T> {
  const syncdb = await acquireChatSyncDB({
    client,
    project_id,
    path,
    readyTimeoutMs,
  });
  try {
    if (!syncdb.isReady()) {
      await once(syncdb, "ready");
    }
    return await fn(syncdb);
  } finally {
    await releaseChatSyncDB(project_id, path);
  }
}

function latestThreadMessageIdInSyncDB({
  syncdb,
  threadId,
  excludeMessageId,
}: {
  syncdb: SyncDB;
  threadId: string;
  excludeMessageId?: string;
}): string | undefined {
  const rows = syncdbRowsMatching(syncdb, {
    event: "chat",
    thread_id: threadId,
  });
  let bestMessageId: string | undefined;
  let bestDate = Number.NEGATIVE_INFINITY;
  for (const row of rows) {
    const messageId = `${syncdbField<string>(row, "message_id") ?? ""}`.trim();
    if (!messageId || messageId === excludeMessageId) continue;
    const date =
      normalizeIsoDateString(syncdbField<string>(row, "date")) ??
      `${syncdbField<string>(row, "date") ?? ""}`;
    const parsed = Date.parse(date);
    if (!Number.isFinite(parsed)) continue;
    if (parsed >= bestDate) {
      bestDate = parsed;
      bestMessageId = messageId;
    }
  }
  return bestMessageId;
}

function threadHasRunningState(syncdb: SyncDB, threadId: string): boolean {
  const rows = syncdbRowsMatching(syncdb, {
    event: THREAD_STATE_EVENT,
    thread_id: threadId,
  });
  return rows.some((row) => syncdbField<string>(row, "state") === "running");
}

function threadHasRunningBackendTurn({
  project_id,
  path,
  thread_id,
}: {
  project_id: string;
  path: string;
  thread_id: string;
}): boolean {
  const threadId = `${thread_id ?? ""}`.trim();
  if (!threadId) return false;
  return (
    listRunningAcpJobs().some(
      (row) =>
        row.project_id === project_id &&
        row.path === path &&
        row.thread_id === threadId,
    ) ||
    listRunningAcpTurnLeases().some(
      (row) =>
        row.project_id === project_id &&
        row.path === path &&
        row.thread_id === threadId &&
        row.state === "running",
    )
  );
}

// A job that orphan recovery ended instead of requeuing. Its chat may still
// show the message as queued (an earlier requeue wrote that), and an agent
// message's sender is owed a failure report. Both are best effort: the job's
// state is already final.
async function settleTerminalizedOrphanedJob({
  client,
  job,
  request,
}: {
  client?: ConatClient;
  job: AcpJobRow;
  request: AcpRequest;
}): Promise<void> {
  const ended = getAcpJobByOpId(job.op_id) ?? job;
  // Always bounded, even if the configured recovery timeout is 0 or less.
  const recoveryTimeoutMs =
    ACP_RECOVERY_SYNCDB_READY_TIMEOUT_MS > 0
      ? ACP_RECOVERY_SYNCDB_READY_TIMEOUT_MS
      : 10_000;
  try {
    reportFailedAgentMessageTurn(ended, request, ended.error ?? undefined);
  } catch (err) {
    logger.debug("failed reporting a terminalized orphaned ACP job", {
      op_id: job.op_id,
      err: `${err}`,
    });
  }
  if (client == null) return;
  try {
    await persistQueuedUserMessageProjection({
      client,
      project_id: job.project_id,
      path: job.path,
      thread_id: job.thread_id,
      user_message_id: job.user_message_id,
      queued: false,
      readyTimeoutMs: recoveryTimeoutMs,
      saveTimeoutMs: recoveryTimeoutMs,
    });
  } catch (err) {
    logger.warn(
      "failed to clear the queued projection of a terminalized ACP job",
      {
        op_id: job.op_id,
        project_id: job.project_id,
        path: job.path,
        thread_id: job.thread_id,
        err,
      },
    );
  }
}

// Bounds a chat save for callers that must not block on it (the recovery
// loop). The save itself goes on; only the wait ends.
async function withSaveDeadline(
  save: Promise<unknown>,
  timeoutMs: number | undefined,
  where: { project_id: string; path: string },
): Promise<void> {
  if (!(Number.isFinite(timeoutMs) && (timeoutMs ?? 0) > 0)) {
    await save;
    return;
  }
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      save,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(
                `timed out saving chat '${where.project_id}:${where.path}' after ${timeoutMs}ms`,
              ),
            ),
          timeoutMs,
        );
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer != null) clearTimeout(timer);
  }
}

async function persistQueuedUserMessageProjection({
  client,
  project_id,
  path,
  thread_id,
  user_message_id,
  queued: requestedQueued,
  readyTimeoutMs,
  saveTimeoutMs,
}: {
  client: ConatClient;
  project_id: string;
  path: string;
  thread_id: string;
  user_message_id: string;
  queued: boolean;
  readyTimeoutMs?: number;
  /** Bounds the save as well as the open (for callers in a recovery loop). */
  saveTimeoutMs?: number;
}): Promise<"queued" | "running" | null> {
  let shownAsNotSent = false;
  const projected = await withChatSyncDB({
    client,
    project_id,
    path,
    readyTimeoutMs,
    fn: async (syncdb) => {
      // Decided as it is written, not when it was asked for: a message
      // withdrawn meanwhile is never shown as queued again by a late write
      // (e.g. its admission's) landing after the withdrawal's own.
      // A job that has ended (canceled, or ended by recovery or an error) is
      // never shown as queued again.
      const jobState = getAcpJob({ project_id, path, user_message_id })?.state;
      const queued =
        requestedQueued &&
        (jobState == null || jobState === "queued" || jobState === "running");
      // Shown as not sent only for a job that recovery ended at the requeue
      // cap, as recorded on the job now: it never ran to an end of its own.
      // Not for other errors (a held turn may have run and queued its own
      // continuation), and not once the message was resent.
      const showFailed = endedAtRequeueCap(
        getAcpJob({ project_id, path, user_message_id }),
      );
      shownAsNotSent = showFailed;
      const versionCountBefore = syncdbVersionCount(syncdb);
      const waitingInLine =
        threadHasRunningState(syncdb, thread_id) ||
        threadHasRunningBackendTurn({
          project_id,
          path,
          thread_id,
        });
      const projectedMessageState = queued
        ? waitingInLine
          ? "queued"
          : "running"
        : null;
      let touched = false;
      const current = findChatRowByMessageId(syncdb, user_message_id);
      const currentDate =
        normalizeIsoDateString(syncdbField<string>(current, "date")) ??
        undefined;
      const currentSender = syncdbField<string>(current, "sender_id");
      if (currentDate && currentSender) {
        const currentState =
          syncdbField<string | null>(current, "acp_state") ?? null;
        const deliveredAtMs = Number(
          syncdbField(current, "acp_guidance_delivered_at_ms"),
        );
        // A turn that waits to go on, after its agent's program died: the page
        // offers to stop it (AcpJobRow.available_at).
        const resumeAt = queued
          ? deadAgentResumeAt(getAcpJob({ project_id, path, user_message_id }))
          : null;
        const nextState =
          queued && waitingInLine
            ? "queued"
            : Number.isFinite(deliveredAtMs) && deliveredAtMs > 0
              ? "sent"
              : !queued && showFailed
                ? "not-sent"
                : null;
        const resumeAtChanged =
          (syncdbField<number | null>(current, "acp_resume_at") ?? null) !==
          resumeAt;
        if (currentState !== nextState || resumeAtChanged) {
          syncdb.set({
            ...(resumeAtChanged ? { acp_resume_at: resumeAt } : {}),
            event: "chat",
            date: currentDate,
            sender_id: currentSender,
            message_id: user_message_id,
            thread_id: syncdbField<string>(current, "thread_id") ?? thread_id,
            acp_state: nextState,
          });
          touched = true;
        }
      }
      // The thread's state row. Queuing this message points it here; when the
      // message leaves the queue, only its own queued marker is replaced. A
      // row for other work (a running turn, a newer queued message) stays.
      const threadRow = preferredThreadStateRow(syncdb, thread_id);
      const ownQueuedMarker =
        syncdbField<string>(threadRow, "active_message_id") ===
          user_message_id &&
        syncdbField<string>(threadRow, "state") === "queued";
      if (queued && waitingInLine) {
        replaceThreadScopedRow(
          syncdb,
          THREAD_STATE_EVENT,
          thread_id,
          buildThreadStateRecord({
            thread_id,
            state: "queued",
            active_message_id: user_message_id,
            updated_at: new Date().toISOString(),
            schema_version: THREAD_STATE_SCHEMA_VERSION,
          }),
        );
        touched = true;
      } else if (!queued && ownQueuedMarker) {
        const nextQueued = listQueuedAcpJobsForThread({
          project_id,
          path,
          thread_id,
        }).find((row) => row.user_message_id !== user_message_id);
        const running = nextQueued
          ? undefined
          : listRunningAcpJobs().find(
              (row) =>
                row.project_id === project_id &&
                row.path === path &&
                row.thread_id === thread_id &&
                row.user_message_id !== user_message_id,
            );
        replaceThreadScopedRow(
          syncdb,
          THREAD_STATE_EVENT,
          thread_id,
          buildThreadStateRecord({
            thread_id,
            state: nextQueued ? "queued" : running ? "running" : "idle",
            active_message_id: nextQueued
              ? nextQueued.user_message_id
              : running?.assistant_message_id,
            updated_at: new Date().toISOString(),
            schema_version: THREAD_STATE_SCHEMA_VERSION,
          }),
        );
        touched = true;
      }

      if (touched) {
        syncdb.commit();
        await withSaveDeadline(syncdb.save(), saveTimeoutMs, {
          project_id,
          path,
        });
        logSyncdbPatchflowDelta({
          syncdb,
          before: versionCountBefore,
          phase: "queued-user-projection",
          extra: {
            project_id,
            path,
            thread_id,
            user_message_id,
            queued,
            projectedMessageState,
          },
        });
      }
      return projectedMessageState;
    },
  });
  // Checked again once saved: the job may have ended in another process
  // (a withdrawal canceled it, or recovery ended it) and that process written
  // its own projection while this one was being written, so that this one
  // landed last. The end is recorded before its projection, so it is seen
  // here, and corrected; the correction keeps newer work.
  const after = getAcpJob({ project_id, path, user_message_id });
  const endedState = after?.state;
  // Likewise a write that showed the message as not sent, if the message was
  // resent meanwhile: it is projected again as what it is now.
  if (shownAsNotSent && !endedAtRequeueCap(after))
    return await persistQueuedUserMessageProjection({
      client,
      project_id,
      path,
      thread_id,
      user_message_id,
      queued: endedState === "queued" || endedState === "running",
      readyTimeoutMs,
      saveTimeoutMs,
    });
  if (
    requestedQueued &&
    projected !== null &&
    endedState != null &&
    endedState !== "queued" &&
    endedState !== "running"
  )
    return await persistQueuedUserMessageProjection({
      client,
      project_id,
      path,
      thread_id,
      user_message_id,
      queued: false,
      readyTimeoutMs,
      saveTimeoutMs,
    });
  return projected;
}

async function persistAcpGuidanceDeliveryProjection({
  client,
  request,
  deliveredAtMs,
}: {
  client: ConatClient;
  request: AcpSteerRequest;
  deliveredAtMs: number;
}): Promise<boolean> {
  const chat = request.chat;
  const userMessageId = `${chat?.parent_message_id ?? ""}`.trim();
  const threadId = `${chat?.thread_id ?? ""}`.trim();
  const projectId = `${chat?.project_id ?? request.project_id ?? ""}`.trim();
  const path = `${chat?.path ?? ""}`.trim();
  if (
    !userMessageId ||
    !threadId ||
    !projectId ||
    !path ||
    !Number.isFinite(deliveredAtMs) ||
    deliveredAtMs <= 0
  ) {
    return false;
  }
  return await withChatSyncDB({
    client,
    project_id: projectId,
    path,
    fn: async (syncdb) => {
      const current = findChatRowByMessageId(syncdb, userMessageId);
      const currentDate = normalizeIsoDateString(
        syncdbField<string>(current, "date"),
      );
      const currentSender = syncdbField<string>(current, "sender_id");
      if (!currentDate || !currentSender) return false;
      const existingDeliveredAtMs = Number(
        syncdbField(current, "acp_guidance_delivered_at_ms"),
      );
      const effectiveDeliveredAtMs =
        Number.isFinite(existingDeliveredAtMs) && existingDeliveredAtMs > 0
          ? existingDeliveredAtMs
          : Math.floor(deliveredAtMs);
      const currentState = `${syncdbField(current, "acp_state") ?? ""}`;
      const currentSendMode = `${syncdbField(current, "acp_send_mode") ?? ""}`;
      if (
        existingDeliveredAtMs === effectiveDeliveredAtMs &&
        currentState === "sent" &&
        currentSendMode === "immediate"
      ) {
        return false;
      }
      const versionCountBefore = syncdbVersionCount(syncdb);
      syncdb.set({
        event: "chat",
        date: currentDate,
        sender_id: currentSender,
        message_id: userMessageId,
        thread_id: syncdbField<string>(current, "thread_id") ?? chat.thread_id,
        acp_send_mode: "immediate",
        acp_state: "sent",
        acp_guidance_delivered_at_ms: effectiveDeliveredAtMs,
      });
      syncdb.commit();
      await syncdb.save();
      logSyncdbPatchflowDelta({
        syncdb,
        before: versionCountBefore,
        phase: "guidance-delivered",
        extra: {
          project_id: projectId,
          path,
          thread_id: threadId,
          user_message_id: userMessageId,
          delivered_at_ms: effectiveDeliveredAtMs,
        },
      });
      return true;
    },
  });
}

async function recordAcpGuidanceDelivered(
  request: AcpSteerRequest,
): Promise<void> {
  if (!conatClient) return;
  try {
    await persistAcpGuidanceDeliveryProjection({
      client: conatClient,
      request,
      deliveredAtMs: Date.now(),
    });
  } catch (err) {
    logger.warn("failed to persist ACP guidance delivery time", {
      project_id: request.chat?.project_id ?? request.project_id,
      path: request.chat?.path,
      thread_id: request.chat?.thread_id,
      user_message_id: request.chat?.parent_message_id,
      err,
    });
  }
}

function queuedConversationSession(syncdb: SyncDB, request: AcpRequest) {
  const { rows, thread, context, standing, generation } = queuedContextStanding(
    syncdb,
    request,
  );
  if (!thread || thread.archived)
    throw new Error("target thread unavailable at execution");
  const current = prepareChatSend({
    projectId: request.project_id,
    accountId: request.account_id,
    path: request.chat!.path,
    thread,
    rows,
    prompt: request.prompt,
    guidance: request.chat?.send_mode === "immediate",
  }).request;
  // prepareChatSend intentionally hides the reset marker from session inference.
  // Execution must keep it to retire a warm worker, not resume its cached client.
  // A session saved by a turn from before the latest clear is a reset too.
  if (
    current.runtime &&
    current.session_id == null &&
    (thread.agent_session_id === "" || !storedSessionInContext(thread, context))
  )
    current.session_id = "";
  // A stale request's own session is gone: run in the current one rather
  // than fail as replaced.
  const session = queuedAgentSession(
    standing === "current" ? request : { ...request, session_id: undefined },
    current,
  );
  if (standing === "ahead") {
    // This hub has not synced the clear the sender saw, so its view of the
    // thread's session is the old one; the request's is the fresh one.
    session.session_id = request.runtime
      ? (request.session_id ?? "")
      : request.session_id;
    if (session.config)
      session.config = {
        ...session.config,
        sessionId: request.config?.sessionId,
      };
  }
  return {
    ...session,
    context_generation: generation,
    stale: standing === "stale",
    ahead: standing === "ahead",
  };
}

async function prepareQueuedUserMessageForExecution({
  client,
  project_id,
  path,
  thread_id,
  user_message_id,
  request,
}: {
  client: ConatClient;
  project_id: string;
  path: string;
  thread_id: string;
  user_message_id: string;
  request?: AcpJobRequest;
}): Promise<{
  latestContent?: string;
  currentAgentConfig?: AcpRequest["config"];
  currentAgentSessionId?: string;
  contextGeneration?: string;
  staleSession?: boolean;
}> {
  let latestContent: string | undefined;
  let currentAgentConfig: AcpRequest["config"] | undefined;
  let currentAgentSessionId: string | undefined;
  let contextGeneration: string | undefined;
  let staleSession: boolean | undefined;
  await withChatSyncDB({
    client,
    project_id,
    path,
    fn: async (syncdb) => {
      const versionCountBefore = syncdbVersionCount(syncdb);
      const current = findChatRowByMessageId(syncdb, user_message_id);
      if (
        request &&
        (request.runtime ||
          request.chat?.agent_rpc_execution ||
          request.chat?.sensor_wake ||
          request.chat?.agent_rpc_report)
      ) {
        const queued = queuedConversationSession(syncdb, request);
        currentAgentConfig = queued.config;
        currentAgentSessionId = queued.session_id;
        contextGeneration = queued.context_generation;
      } else if (request) {
        // A browser-built Codex request keeps its session unless the context
        // was cleared after it was built; then it runs in the current one.
        // Not knowing is an error: running the old session would resume the
        // context the user cleared.
        const fence = queuedContextStanding(syncdb, request);
        contextGeneration = fence.generation;
        if (fence.standing === "stale") {
          staleSession = true;
          try {
            const queued = queuedConversationSession(syncdb, request);
            currentAgentConfig = queued.config;
            currentAgentSessionId = queued.session_id;
          } catch (err) {
            // No usable thread settings: start a fresh session.
            logger.debug("starting a fresh session after a clear", err);
            currentAgentConfig = { ...request.config, sessionId: undefined };
            currentAgentSessionId = fence.generation || thread_id;
          }
        }
      }
      // Refreshing the queued message's content and parent is best effort for
      // an ordinary Codex turn; the context check above is not.
      try {
        if (current != null) {
          latestContent = getLatestQueuedUserMessageContent(
            syncdbField(current, "history"),
          );
          const rowDate =
            normalizeIsoDateString(syncdbField<string>(current, "date")) ??
            undefined;
          const rowSender = syncdbField<string>(current, "sender_id");
          if (rowDate && rowSender) {
            const latestParentMessageId = latestThreadMessageIdInSyncDB({
              syncdb,
              threadId: thread_id,
              excludeMessageId: user_message_id,
            });
            const currentParentMessageId = syncdbField<string>(
              current,
              "parent_message_id",
            );
            const currentAcpState = syncdbField<string | null>(
              current,
              "acp_state",
            );
            const effectiveParentMessageId =
              currentParentMessageId || latestParentMessageId;
            const shouldUpdateParent =
              effectiveParentMessageId &&
              effectiveParentMessageId !== currentParentMessageId;
            const shouldClearQueuedState = currentAcpState === "queued";
            const shouldClearResumeAt =
              syncdbField(current, "acp_resume_at") != null;
            if (
              shouldUpdateParent ||
              shouldClearQueuedState ||
              shouldClearResumeAt
            ) {
              const update: Record<string, unknown> = {
                event: "chat",
                date: rowDate,
                sender_id: rowSender,
                message_id: user_message_id,
                thread_id:
                  syncdbField<string>(current, "thread_id") ?? thread_id,
              };
              if (shouldUpdateParent) {
                update.parent_message_id = effectiveParentMessageId;
              }
              if (shouldClearQueuedState) {
                update.acp_state = null;
              }
              if (shouldClearResumeAt) {
                update.acp_resume_at = null;
              }
              syncdb.set(update);
              syncdb.commit();
              await syncdb.save();
              logSyncdbPatchflowDelta({
                syncdb,
                before: versionCountBefore,
                phase: "queued-user-prepare",
                extra: {
                  project_id,
                  path,
                  thread_id,
                  user_message_id,
                },
              });
            }
          }
        }
      } catch (err) {
        if (
          !request ||
          request.runtime ||
          request.chat?.agent_rpc_execution ||
          request.chat?.sensor_wake ||
          request.chat?.agent_rpc_report
        )
          throw err;
        logger.warn("failed refreshing queued acp user message", err);
      }
    },
  });
  return {
    latestContent,
    currentAgentConfig,
    currentAgentSessionId,
    contextGeneration,
    staleSession,
  };
}

const STOPPED_BEFORE_RESUME_TEXT =
  "System recovery canceled: this conversation was stopped before it resumed.";

async function markRecoveryMessageCanceled({
  client,
  project_id,
  path,
  thread_id,
  user_message_id,
  content = "System recovery canceled: a newer user turn superseded this automatic continuation.",
}: {
  client: ConatClient;
  project_id: string;
  path: string;
  thread_id: string;
  user_message_id: string;
  content?: string;
}): Promise<void> {
  await withChatSyncDB({
    client,
    project_id,
    path,
    fn: async (syncdb) => {
      const current = findChatRowByMessageId(syncdb, user_message_id);
      const date = normalizeIsoDateString(syncdbField<string>(current, "date"));
      const sender_id = syncdbField<string>(current, "sender_id");
      if (!current || !date || !sender_id) return;
      syncdb.set(
        buildChatMessage({
          sender_id,
          date,
          prevHistory: syncdbField<MessageHistory[]>(current, "history") ?? [],
          content,
          generating: false,
          message_id: user_message_id,
          thread_id,
          parent_message_id: syncdbField<string>(current, "parent_message_id"),
        }),
      );
      syncdb.commit();
      await syncdb.save();
      await saveChatFileToDiskBestEffort({
        syncdb,
        reason: "recovery-superseded",
        project_id,
        path,
      });
    },
  });
}

/** A person's Stop took this job's intent to go on. (So does the sender who
 * withdraws the message: that is recorded as its outcome.) */
function stoppedMeanwhile(op_id: string, intent?: string): boolean {
  const job = getAcpJobByOpId(op_id);
  if (!intent || !job || job.recovery_code === intent) return false;
  const outcome = parseTurnOutcome(job.outcome_json);
  return !(outcome?.state === "canceled" && outcome.by === "sender");
}

async function enqueueRecoveryContinuationForJob({
  client,
  job,
  interruptedNotice,
  recoveryReason,
  delayMs = 0,
  maxRetries = ACP_AUTO_RECOVERY_MAX_RETRIES,
  recoveryGuidance,
  agentEnded,
  restarted,
  requireParentFenceIntent,
}: {
  client: ConatClient;
  job: AcpJobRow;
  interruptedNotice: string;
  recoveryReason: string;
  delayMs?: number;
  maxRetries?: number;
  recoveryGuidance?: string;
  agentEnded?: boolean;
  restarted?: boolean;
  /** Enqueue only while the parent still holds this fence intent. */
  requireParentFenceIntent?: string;
}): Promise<AcpJobRow | undefined> {
  const parentOpId = `${job.op_id ?? ""}`.trim();
  if (!parentOpId) return undefined;
  if (
    listAcpJobsByRecoveryParent({
      recovery_parent_op_id: parentOpId,
    }).length > 0
  ) {
    return undefined;
  }
  const current = getAcpJobByOpId(parentOpId);
  const sourceJob = current ?? job;
  if (sourceJob.error === ACP_PROJECT_RESTART_FENCE_REASON) return undefined;
  // Its agent is told to go on: never against a person's Stop, which may have
  // come too late for the agent to confirm it.
  if (acpJobStopAsked(sourceJob)) return undefined;
  const request = decodeAcpJobRequest(sourceJob);
  // A harness job (Claude) takes the thread's current session and settings
  // when it starts, so it resumes the interrupted session even when this
  // request predates it.
  const harness = request.runtime !== undefined;
  const session_id =
    `${request.session_id ?? sourceJob.session_id ?? ""}`.trim();
  const thread_id =
    `${request.chat?.thread_id ?? sourceJob.thread_id ?? ""}`.trim();
  const project_id =
    `${request.chat?.project_id ?? request.project_id ?? sourceJob.project_id ?? ""}`.trim();
  const path = `${request.chat?.path ?? sourceJob.path ?? ""}`.trim();
  if (
    !project_id ||
    !path ||
    !thread_id ||
    (!session_id && !harness) ||
    !request.chat
  ) {
    return undefined;
  }
  const supersessionGuard = {
    source_op_id: sourceJob.op_id,
    source_created_at: sourceJob.created_at,
  };
  if (
    hasNewerNonRecoveryAcpJob({
      project_id,
      path,
      thread_id,
      guard: supersessionGuard,
    })
  ) {
    return undefined;
  }
  const recoveryCount = Math.max(
    1,
    Math.floor(Number(sourceJob.recovery_count ?? 0)) + 1,
  );
  const recoveryIdentity = `${parentOpId}:${recoveryCount}`;
  const user_message_id = uuidsha1(`acp-recovery-user:${recoveryIdentity}`);
  const assistant_message_id = uuidsha1(
    `acp-recovery-assistant:${recoveryIdentity}`,
  );
  const now = sourceJob.finished_at ?? Date.now();
  const userDate = new Date(now).toISOString();
  const assistantDate = new Date(now + 1).toISOString();
  const visibleRecoveryContent = buildRecoveryContinuationContent({
    interruptedNotice,
    recoveryCount,
    delayMs,
    maxRetries,
    agentLabel: !harness
      ? "Codex"
      : request.runtime?.profile.id === "claude-code"
        ? "Claude"
        : "agent",
  });
  await withChatSyncDB({
    client,
    project_id,
    path,
    fn: async (syncdb) => {
      const parent_message_id = latestThreadMessageIdInSyncDB({
        syncdb,
        threadId: thread_id,
      });
      syncdb.set(
        buildChatMessage({
          sender_id: ACP_RECOVERY_CHAT_SENDER_ID,
          date: userDate,
          prevHistory: [],
          content: visibleRecoveryContent,
          generating: false,
          message_id: user_message_id,
          thread_id,
          parent_message_id,
        }),
      );
      syncdb.commit();
      await syncdb.save();
      await saveChatFileToDiskBestEffort({
        syncdb,
        reason: "recovery-continuation",
        project_id,
        path,
      });
    },
  });
  const resumedRequest: AcpJobRequest = {
    ...request,
    prompt: buildRecoveryContinuationPrompt({
      interruptedNotice,
      recoveryCount,
      originalPrompt: request.prompt,
      recoveryGuidance,
      agentEnded,
      restarted,
      agentMessage: request.chat?.agent_message === true,
    }),
    // Never "" for a harness: that is the explicit session-reset marker.
    session_id: session_id || undefined,
    recovery_parent_op_id: parentOpId,
    recovery_reason: recoveryReason,
    recovery_count: recoveryCount,
    chat: {
      ...request.chat,
      project_id,
      path,
      thread_id,
      parent_message_id: user_message_id,
      message_id: assistant_message_id,
      message_date: assistantDate,
      recovery_parent_op_id: parentOpId,
      recovery_reason: recoveryReason,
      recovery_count: recoveryCount,
      user_message_content: visibleRecoveryContent,
    },
  };
  throwIfAcpAdmissionDenied(
    admitAcpJobCreation(
      resumedRequest,
      await resolveAcpAdmissionLimits(
        acpAdmissionContextFromRequest(resumedRequest),
      ),
    ),
    "recovery",
  );
  const queued = enqueueAcpJob(resumedRequest, {
    preferred_worker_id: preferredWorkerForRetainedSession(
      project_id,
      session_id,
    ),
    available_at: delayMs > 0 ? now + delayMs : null,
    reject_if_newer_non_recovery_than: supersessionGuard,
    ...(requireParentFenceIntent
      ? { require_parent_fence_intent: requireParentFenceIntent }
      : {}),
  });
  if (!queued) {
    // Queued by another caller at the same time (the worker and the recovery
    // poll, say): then this is its line in the chat, unless it was canceled.
    const next = continuationOf(sourceJob);
    if (next && next.state !== "canceled") return undefined;
    try {
      await markRecoveryMessageCanceled({
        client,
        project_id,
        path,
        thread_id,
        user_message_id,
        ...(stoppedMeanwhile(parentOpId, requireParentFenceIntent)
          ? { content: STOPPED_BEFORE_RESUME_TEXT }
          : {}),
      });
    } catch (err) {
      logger.warn("failed marking raced ACP recovery as superseded", {
        project_id,
        path,
        thread_id,
        user_message_id,
        err,
      });
    }
    return undefined;
  }
  if (queued.available_at != null) {
    scheduleNextDelayedAcpQueueWake();
  }
  await persistQueuedUserMessageProjection({
    client,
    project_id,
    path,
    thread_id,
    user_message_id,
    queued: true,
  });
  return queued;
}

async function enqueueFailureRecoveryContinuation({
  client,
  job,
  recoveryCode,
  recoveryDetail,
}: {
  client: ConatClient;
  job: AcpJobRow;
  recoveryCode?: CodexAcpRecoveryErrorCode;
  recoveryDetail?: string;
}): Promise<AcpJobRow | undefined> {
  const directive = failureRecoveryDirective(recoveryCode, recoveryDetail);
  if (!directive) return undefined;
  // Codex error codes apply to Codex jobs; a harness only has its own.
  const failed = decodeAcpJobRequest(job);
  // A delivery report starts one turn (the hub records it): a continuation
  // would be refused, and the report stays in the chat regardless.
  if (failed.chat?.agent_rpc_report) return undefined;
  const harnessJob = failed.runtime !== undefined;
  if (
    harnessJob !==
    (directive.code === CODEX_ACP_RECOVERY_ERROR_CODE.harnessKilled)
  )
    return undefined;
  if (harnessJob && acpJobStopAsked(getAcpJobByOpId(job.op_id) ?? job)) {
    // A person's Stop came while the turn was still recorded as running.
    await stopDeadAgentResumes({
      project_id: job.project_id,
      path: job.path,
      thread_id: job.thread_id,
      message_id: job.assistant_message_id,
    });
    return undefined;
  }
  const decision = shouldAutoResumeRecoveredTurn({
    turn: {
      started_at: job.started_at,
      message_date: job.assistant_message_date,
    },
    job,
    maxRetries: directive.maxRetries,
  });
  if (!decision.ok) {
    logger.warn("skipping ACP failure recovery continuation", {
      op_id: job.op_id,
      code: directive.code,
      reason: decision.reason,
      recovery_count: job.recovery_count ?? 0,
    });
    return undefined;
  }
  const resumed = await enqueueRecoveryContinuationForJob({
    client,
    job,
    interruptedNotice: directive.interruptedNotice,
    recoveryReason: directive.recoveryReason,
    delayMs: directive.delayMs,
    maxRetries: directive.maxRetries,
    recoveryGuidance: directive.recoveryGuidance,
    agentEnded: directive.agentEnded,
    restarted: directive.restarted,
    // Not after the sender withdrew it (that clears the intent).
    requireParentFenceIntent: directive.code,
  });
  if (resumed) {
    logger.warn("queued ACP failure recovery continuation", {
      failed_op_id: job.op_id,
      resumed_op_id: resumed.op_id,
      code: directive.code,
      delay_ms: directive.delayMs,
      available_at: resumed.available_at ?? null,
      recovery_count: resumed.recovery_count,
      thread_id: resumed.thread_id,
    });
  }
  return resumed;
}

/** How long a turn that ended this way is held before it resumes, if it is
 * held at all: a turn that hit a usage limit. */
function limitHoldDelayMs(
  outcome: TurnOutcome | undefined,
  now = Date.now(),
): number | undefined {
  if (outcome?.state !== "failed" || outcome.failure.kind !== "limit") return;
  const resets_at = outcome.failure.resets_at;
  return resets_at
    ? Math.max(
        ACP_LIMIT_HOLD_MARGIN_MS,
        resets_at - now + ACP_LIMIT_HOLD_MARGIN_MS,
      )
    : ACP_LIMIT_HOLD_UNKNOWN_RESET_MS;
}

/**
 * Hold a turn that hit a usage limit: a continuation that runs after the
 * limit resets, and tells the agent what happened, so it checks the state of
 * things and carries on (it may have run tools before it stopped). Like any
 * continuation, a newer message in the conversation comes first instead.
 */
async function enqueueLimitHold({
  client,
  job,
  outcome,
}: {
  client: ConatClient;
  job: AcpJobRow;
  outcome: TurnOutcome;
}): Promise<AcpJobRow | undefined> {
  // From when the turn ended, as the continuation is scheduled: a hold
  // recovered after a restart still resumes after the reset, not early.
  const base = job.finished_at ?? Date.now();
  let delayMs = limitHoldDelayMs(outcome, base);
  if (delayMs == null) return undefined;
  const failed = decodeAcpJobRequest(job);
  // Auto: continue on another subscription now, or hold until one has room.
  const moved =
    outcome.state === "failed" && failed.chat?.agent_rpc_report == null
      ? await claudePoolAfterLimit(failed, outcome.failure)
      : undefined;
  let notice = LIMIT_HOLD_NOTICE;
  let held_because =
    "The previous attempt stopped because a usage limit was reached; CoCalc held this turn until the limit reset.";
  if (moved?.credential_id) {
    delayMs = 0;
    const from = moved.current_label ?? "its Claude subscription";
    const to = moved.label ?? "another Claude subscription";
    notice = `**Usage limit reached on ${from}: continuing on ${to}.**`;
    held_because = `The previous attempt stopped because the usage limit of ${from} was reached; CoCalc continued this turn on ${to} (Auto).`;
  } else if (moved?.hold_until) {
    const until = Date.parse(moved.hold_until);
    if (Number.isFinite(until))
      delayMs = Math.max(
        ACP_LIMIT_HOLD_MARGIN_MS,
        until - base + ACP_LIMIT_HOLD_MARGIN_MS,
      );
    notice =
      "**Conversation paused because every Claude subscription in Auto reached a usage limit.**";
    held_because =
      "The previous attempt stopped because a usage limit was reached, and every Claude subscription in Auto was at its limit; CoCalc held this turn until one had room.";
  }
  // Another agent's message: resume while its report can still be sent
  // (its capability expires a week after the message). If the limit has
  // not reset by then, the turn ends there and the sender hears so.
  const reportable = agentRpcReportCapabilityExpiresAt(
    failed.chat?.agent_rpc_execution?.report_capability,
  );
  if (reportable != null) {
    delayMs = Math.min(delayMs, reportable - HOLD_REPORT_MARGIN_MS - base);
    if (delayMs < 60_000 && !moved?.credential_id) return undefined;
  }
  // A delivery report starts one turn (the hub records it).
  if (failed.chat?.agent_rpc_report) return undefined;
  if (Math.floor(Number(job.recovery_count ?? 0)) >= ACP_LIMIT_HOLD_MAX_RETRIES)
    return undefined;
  const held = await enqueueRecoveryContinuationForJob({
    client,
    job,
    interruptedNotice: notice,
    recoveryReason: LIMIT_HOLD_REASON,
    restarted: false,
    delayMs,
    maxRetries: ACP_LIMIT_HOLD_MAX_RETRIES,
    // Not after the sender withdrew it (that clears the intent).
    requireParentFenceIntent: ACP_HOLD_INTENT,
    recoveryGuidance: [held_because, toolsGuidance(job, outcome)].join(" "),
  });
  if (held && moved?.credential_id) {
    // Runs on the new one even if the next pick cannot reach the home bay.
    const from = failed.harness_credential;
    if (from?.mode === "account-subscription")
      repinHeldCredential(held, from.credentialId, moved.credential_id);
    dropLimitNotice(failed.chat?.message_id);
  }
  if (held)
    logger.info("held ACP turn until its usage limit resets", {
      failed_op_id: job.op_id,
      held_op_id: held.op_id,
      available_at: held.available_at ?? null,
      recovery_count: held.recovery_count,
    });
  return held;
}

/** Whether this turn, or an attempt it continues, may have run tools: a
 * retry refused at once must not hide what the first attempt did. */
function toolsGuidance(job: AcpJobRow, outcome: TurnOutcome): string {
  const attempts = [toolRanOf(outcome)];
  let parent = job.recovery_parent_op_id;
  for (let hops = 0; parent && hops < 50; hops++) {
    // An attempt whose row is gone is unknown, not "no tools".
    const row = getAcpJobByOpId(parent);
    attempts.push(toolRanOf(parseTurnOutcome(row?.outcome_json)));
    parent = row?.recovery_parent_op_id;
  }
  if (parent) attempts.push(undefined);
  const ran = chainToolRan(attempts);
  const check =
    "check the current state of what it was doing before you continue, and do not repeat completed steps.";
  return ran === false
    ? "It had not run any tools before it stopped."
    : ran
      ? `It had already run tools before it stopped: ${check}`
      : `It may already have run tools before it stopped: ${check}`;
}

/** How often in a row this turn was already held for a sign-in. */
function signInHoldsInARow(job: AcpJobRow): number {
  let holds = 0;
  let row: AcpJobRow | undefined = job;
  while (row?.recovery_reason === SIGNIN_HOLD_REASON && holds < 50) {
    holds += 1;
    row = row.recovery_parent_op_id
      ? getAcpJobByOpId(row.recovery_parent_op_id)
      : undefined;
  }
  return holds;
}

/** How often this turn just moved on because a sign-in was refused. */
function signInMovesInARow(job: AcpJobRow): number {
  let moves = 0;
  let row: AcpJobRow | undefined = job;
  while (row?.recovery_reason === SIGNIN_MOVE_REASON && moves < 50) {
    moves += 1;
    row = row.recovery_parent_op_id
      ? getAcpJobByOpId(row.recovery_parent_op_id)
      : undefined;
  }
  return moves;
}

/** When this job's chain was first held for its sign-in, if it was. */
function signInHoldStart(job: AcpJobRow): number | undefined {
  let start: number | undefined;
  let row: AcpJobRow | undefined = job;
  for (let hops = 0; row && hops < 50; hops++) {
    if (row.recovery_reason === SIGNIN_HOLD_REASON) start = row.created_at;
    row = row.recovery_parent_op_id
      ? getAcpJobByOpId(row.recovery_parent_op_id)
      : undefined;
  }
  return start;
}

/**
 * Hold a turn whose sign-in failed until the account signs in again (I4c):
 * a continuation due when the day since it was first held ends, released
 * early by releaseRenewedSignInHolds. A released turn that fails the same
 * way (the update was not a new sign-in) is held again, never past that day.
 */
async function enqueueSignInHold({
  client,
  job,
  outcome,
  now = Date.now(),
  credentialUpdatedAt = defaultCredentialUpdatedAt,
}: {
  client: ConatClient;
  job: AcpJobRow;
  outcome: TurnOutcome;
  now?: number;
  credentialUpdatedAt?: CredentialUpdatedAt;
}): Promise<AcpJobRow | undefined> {
  if (outcome.state !== "failed" || outcome.failure.kind !== "sign-in")
    return undefined;
  const failed = decodeAcpJobRequest(job);
  if (failed.chat?.agent_rpc_report) return undefined;
  // Only a subscription's sign-in can be renewed (and seen renewed): an
  // invalid API key ends the turn as an ordinary failure.
  if (!signInRenewable(failed, outcome)) return undefined;
  const count = Math.floor(Number(job.recovery_count ?? 0));
  if (count >= ACP_SIGNIN_HOLD_MAX) return undefined;
  const base = job.finished_at ?? now;
  // The day since it was first held, and for another agent's message no
  // later than its report can still be sent (as for limit holds).
  const reportable = agentRpcReportCapabilityExpiresAt(
    failed.chat?.agent_rpc_execution?.report_capability,
  );
  const deadline = Math.min(
    (signInHoldStart(job) ?? now) + ACP_SIGNIN_HOLD_MS,
    reportable != null ? reportable - HOLD_REPORT_MARGIN_MS : Infinity,
  );
  // From when the turn ended, as the continuation is scheduled.
  let delayMs = deadline - base;
  if (delayMs < 60_000) return undefined;
  let notice = SIGNIN_HOLD_NOTICE;
  let reason = SIGNIN_HOLD_REASON;
  let held_because =
    "The previous attempt stopped because the subscription's sign-in needed renewing; CoCalc held this turn until it was signed in again.";
  // Auto: leave that subscription out, and continue on another one now.
  const moved = await claudePoolAfterRefusedSignIn(
    failed,
    outcome.failure,
    job.started_at ? Math.max(0, now - job.started_at) : undefined,
  );
  // At most until then, and sooner after a new sign-in.
  const holdUntil = (ms: number) => {
    if (Number.isFinite(ms))
      delayMs = Math.min(
        delayMs,
        Math.max(ACP_LIMIT_HOLD_MARGIN_MS, ms - base),
      );
  };
  // By its id: all collaborators read this (see claudeSubscriptionRef).
  const from = outcome.failure.credential_id
    ? claudeSubscriptionRef(outcome.failure.credential_id)
    : undefined;
  const refused = `Claude refused the sign-in of ${from ?? "a subscription in Auto"}`;
  const settings = "in this agent's payment settings";
  if (
    moved?.credential_id &&
    signInMovesInARow(job) >= ACP_SIGNIN_MAX_MOVES_IN_A_ROW
  ) {
    // Several refused one after the other: rather a fault at Claude than all
    // of them expired. Do not walk through the rest.
    holdUntil(now + ACP_SIGNIN_MOVES_PAUSE_MS);
    notice = `Conversation paused: Claude refused the sign-in of ${ACP_SIGNIN_MAX_MOVES_IN_A_ROW + 1} subscriptions in Auto in a row, last ${from ?? "one more"}. This may be a passing problem at Claude; otherwise reconnect them ${settings}.`;
    held_because =
      "The previous attempts stopped because Claude refused the sign-in of several subscriptions in a row; CoCalc held this turn for a while.";
  } else if (moved?.credential_id) {
    delayMs = 0;
    reason = SIGNIN_MOVE_REASON;
    const to = claudeSubscriptionRef(moved.credential_id);
    // Without `from` the turn never started: at dispatch every one was
    // refused, and one can be used again since.
    notice = !from
      ? `A subscription in Auto can be used again: continuing on ${to}.`
      : moved.renewed
        ? `${refused}, which was reconnected since: continuing on ${to}.`
        : `${refused}: continuing on ${to}. Auto leaves the refused one out; reconnect it ${settings}.`;
    held_because =
      "The previous attempt stopped because Claude refused a subscription's sign-in; CoCalc continued this turn on another one (Auto).";
  } else if (moved?.hold_until) {
    // Whichever comes first: another has room again, or a new sign-in.
    holdUntil(Date.parse(moved.hold_until) + ACP_LIMIT_HOLD_MARGIN_MS);
    notice = `Conversation paused: ${refused}, and the others in Auto are at their usage limits. Reconnect it ${settings} to continue sooner.`;
    held_because =
      "The previous attempt stopped because Claude refused a subscription's sign-in, and the others in Auto were at their usage limits; CoCalc held this turn until one could be used.";
  } else if (moved?.reconnect?.length) {
    // Tried again by itself, too: it may be a passing fault at Claude.
    if (moved.retry_at) holdUntil(Date.parse(moved.retry_at) + 1000);
    notice = `Conversation paused: ${claudePoolReconnectMessage(moved.reconnect)}`;
  }
  if (!moved && failed.runtime !== undefined) {
    // One chosen subscription (or Auto without an answer from the home bay):
    // tried again as often as Auto does, on the same one. Claude may have
    // refused it for a moment only.
    holdUntil(now + claudeRefusedRetryMs(signInHoldsInARow(job) + 1));
    if (from)
      notice = `Conversation paused: ${refused}. Reconnect it ${settings} to continue sooner.`;
  }
  const continues = reason === SIGNIN_MOVE_REASON;
  const held = await enqueueRecoveryContinuationForJob({
    client,
    job,
    interruptedNotice: notice,
    recoveryReason: reason,
    restarted: false,
    delayMs,
    maxRetries: ACP_SIGNIN_HOLD_MAX,
    // Not after the sender withdrew it (that clears the intent).
    requireParentFenceIntent: ACP_HOLD_INTENT,
    recoveryGuidance: [held_because, toolsGuidance(job, outcome)].join(" "),
  });
  if (held && continues && moved?.credential_id) {
    // Runs on the new one even if the next pick cannot reach the home bay.
    const refusedCredential = failed.harness_credential;
    if (refusedCredential?.mode === "account-subscription")
      repinHeldCredential(
        held,
        refusedCredential.credentialId,
        moved.credential_id,
      );
    logger.info("continued ACP turn on another subscription", {
      failed_op_id: job.op_id,
      held_op_id: held.op_id,
    });
  } else if (held) {
    logger.info("held ACP turn until its sign-in is renewed", {
      failed_op_id: job.op_id,
      held_op_id: held.op_id,
      available_at: held.available_at ?? null,
    });
    await takeSignInHoldBaseline(held, credentialUpdatedAt);
  }
  return held;
}

const API_KEY_PAYMENT_SOURCES = [
  "project-api-key",
  "account-api-key",
  "site-api-key",
];

/** Whether this sign-in failure is a subscription's, which signing in again
 * renews: a Claude subscription credential, or a Codex turn whose failure
 * names its subscription credential (never an API key). */
function signInRenewable(
  request: AcpJobRequest,
  outcome: TurnOutcome,
): boolean {
  const failure = outcome.state === "failed" ? outcome.failure : undefined;
  if (failure?.kind !== "sign-in") return false;
  const harness = request.harness_credential as
    | { mode?: string; credentialId?: string }
    | undefined;
  if (request.runtime !== undefined)
    return harness?.mode === "account-subscription" && !!harness.credentialId;
  const source = `${(request.config as { paymentSource?: string } | undefined)?.paymentSource ?? ""}`;
  return !!failure.credential_id && !API_KEY_PAYMENT_SOURCES.includes(source);
}

/** The credential a held sign-in turn waits for, and its provider. */
function heldSignInCredential(
  job: AcpJobRow,
): { credential_id: string; provider: string } | undefined {
  const request = decodeAcpJobRequest(job);
  const harness = request.harness_credential as
    | { provider?: string; credentialId?: string }
    | undefined;
  if (harness?.credentialId && harness.provider)
    return { credential_id: harness.credentialId, provider: harness.provider };
  // A Codex turn: the failed attempt names its subscription.
  let row: AcpJobRow | undefined = job;
  for (let hops = 0; row && hops < 50; hops++) {
    const outcome = parseTurnOutcome(row.outcome_json);
    if (
      outcome?.state === "failed" &&
      outcome.failure.kind === "sign-in" &&
      outcome.failure.credential_id
    )
      return {
        credential_id: outcome.failure.credential_id,
        provider: request.runtime ? "anthropic" : "openai",
      };
    row = row.recovery_parent_op_id
      ? getAcpJobByOpId(row.recovery_parent_op_id)
      : undefined;
  }
  return undefined;
}

type CredentialUpdatedAt = (opts: {
  account_id: string;
  project_id: string;
  credential_id: string;
  provider: string;
}) => Promise<{
  updated_at?: number;
  revoked?: boolean;
  newest_updated_at?: number;
  newest_credential_id?: string;
}>;

/**
 * The credential a released turn should run with: the one it was held for,
 * unless signing in made a newer one of the same kind (or revoked it), in
 * which case that newer one, by id.
 */
function replacementCredentialId(
  held: string,
  answer: Awaited<ReturnType<CredentialUpdatedAt>>,
): string | undefined {
  const replacement = answer.newest_credential_id;
  if (!replacement || replacement === held) return undefined;
  return answer.revoked ||
    (answer.newest_updated_at ?? 0) > (answer.updated_at ?? 0)
    ? replacement
    : undefined;
}

/** Pin this queued job to another credential of the same kind (false if
 * it was pinned to the old one and could not be changed). */
function repinHeldCredential(
  job: AcpJobRow,
  from: string,
  to: string,
): boolean {
  const request = decodeAcpJobRequest(job) as AcpJobRequest & {
    harness_credential?: { credentialId?: string };
    config?: { credentialId?: string };
  };
  let changed = false;
  if (request.harness_credential?.credentialId === from) {
    request.harness_credential = {
      ...request.harness_credential,
      credentialId: to,
    };
    changed = true;
  }
  if (request.config?.credentialId === from) {
    request.config = { ...request.config, credentialId: to };
    changed = true;
  }
  // Nothing pinned to it: the turn takes the account's current credential.
  return !changed || setQueuedAcpJobRequest(job.op_id, request);
}

/** Slack for clock skew between this host and the account's home bay. */
const SIGNIN_HOLD_SKEW_MS = 2 * 60_000;

/** How long a turn's worker may take to record what it saw when it held it
 * (its lookup ends after 10 s). */
const SIGNIN_HOLD_BASELINE_MS = 15_000;

/**
 * The newest credential update this held turn, or an attempt it continues,
 * has seen: taken when it was held, and when an update released it. So one
 * update releases a turn once, however often it is held again. Timestamps
 * come from the home bay's clock, so comparing an answer with this never
 * mixes clocks; only a turn without one compares with its attempt's start.
 */
function signInHoldBaseline(job: AcpJobRow): number | undefined {
  let seen: number | undefined;
  let row: AcpJobRow | undefined = job;
  for (let hops = 0; row && hops < 50; hops++) {
    if (row.signin_seen_at != null)
      seen = Math.max(seen ?? 0, row.signin_seen_at);
    row = row.recovery_parent_op_id
      ? getAcpJobByOpId(row.recovery_parent_op_id)
      : undefined;
  }
  return seen;
}

/** When the attempt this held turn continues began (else, when the turn was
 * first held). It ran with the sign-in of that time: a later update may be a
 * new sign-in, even one made before the attempt failed. */
function failedAttemptStart(held: AcpJobRow): number {
  const failed = held.recovery_parent_op_id
    ? getAcpJobByOpId(held.recovery_parent_op_id)
    : undefined;
  return failed?.started_at ?? signInHoldStart(held) ?? held.created_at;
}

/** Whether this turn was held for its sign-in before this hold. Then an
 * update made while the failed attempt ran no longer counts as a sign-in: if
 * every attempt refreshes the token itself, each would release the next. */
function signInHeldBefore(held: AcpJobRow): boolean {
  const failed = held.recovery_parent_op_id
    ? getAcpJobByOpId(held.recovery_parent_op_id)
    : undefined;
  return !!failed && signInHoldStart(failed) !== undefined;
}

const defaultCredentialUpdatedAt: CredentialUpdatedAt = (opts) =>
  hubApi.agent.credentialUpdatedAt(opts);

/**
 * What counts for this held turn. One on a chosen Claude subscription waits
 * for that one only: connecting, reconnecting or renaming another must neither
 * resume it nor move it there, not even when its own was removed. (Auto may
 * use any, and picks again as the turn starts.)
 */
function signInAnswerFor(
  job: AcpJobRow,
  answer: Awaited<ReturnType<CredentialUpdatedAt>>,
): Awaited<ReturnType<CredentialUpdatedAt>> {
  const request = decodeAcpJobRequest(job);
  if (request.runtime === undefined || request.harness_pool) return answer;
  return { updated_at: answer.updated_at, revoked: answer.revoked };
}

/** The newest sign-in this answer shows, if it shows any. */
function signInSeen(answer: {
  updated_at?: number;
  revoked?: boolean;
  newest_updated_at?: number;
}): number | undefined {
  if (answer.updated_at == null && answer.newest_updated_at == null)
    return undefined;
  const own = !answer.revoked ? (answer.updated_at ?? 0) : 0;
  return Math.max(own, answer.newest_updated_at ?? 0);
}

/**
 * Record what the home bay shows when a turn is held, so that any update
 * after it (even a sign-in seconds later) releases the turn. An update made
 * while the failed attempt ran is not recorded: it may be a sign-in, which
 * that attempt did not use. That is so at the first hold only.
 */
async function takeSignInHoldBaseline(
  held: AcpJobRow,
  credentialUpdatedAt: CredentialUpdatedAt,
): Promise<void> {
  const credential = heldSignInCredential(held);
  if (!credential || !held.account_id) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const answer = await Promise.race([
      credentialUpdatedAt({
        account_id: held.account_id,
        project_id: held.project_id,
        ...credential,
      }),
      new Promise<{}>((resolve) => {
        timer = setTimeout(() => resolve({}), 10_000);
      }),
    ]);
    const seen = signInSeen(signInAnswerFor(held, answer));
    if (
      seen != null &&
      (signInHeldBefore(held) ||
        seen <= failedAttemptStart(held) - SIGNIN_HOLD_SKEW_MS)
    )
      recordAcpJobSignInSeen(held.op_id, seen);
  } catch {
    // Not recorded: releaseRenewedSignInHolds compares with the attempt.
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Release every held sign-in turn whose account signed in again since it
 * was first held: its credential, or a newer one of the same kind, was
 * updated (not just revoked). An unanswered lookup changes nothing.
 */
async function releaseRenewedSignInHolds(
  credentialUpdatedAt: CredentialUpdatedAt = defaultCredentialUpdatedAt,
  now = Date.now(),
): Promise<number> {
  // One lookup per account and credential per pass.
  const asked = new Map<string, ReturnType<CredentialUpdatedAt>>();
  let released = 0;
  const held = listHeldAcpJobs(SIGNIN_HOLD_REASON, now);
  for (const job of held) {
    // Held just now: its worker is still asking what the home bay shows.
    if (
      job.signin_seen_at == null &&
      now - job.created_at < SIGNIN_HOLD_BASELINE_MS
    )
      continue;
    const credential = heldSignInCredential(job);
    if (!credential || !job.account_id) continue;
    const key = JSON.stringify([
      job.account_id,
      job.project_id,
      credential.credential_id,
    ]);
    if (!asked.has(key))
      asked.set(
        key,
        credentialUpdatedAt({
          account_id: job.account_id,
          project_id: job.project_id,
          ...credential,
        }).catch(() => ({})),
      );
    const answer = signInAnswerFor(job, await asked.get(key)!);
    const seen = signInSeen(answer);
    if (seen == null) continue;
    const baseline = signInHoldBaseline(job);
    if (baseline != null && seen <= baseline) {
      if (job.signin_seen_at == null) recordAcpJobSignInSeen(job.op_id, seen);
      continue;
    }
    if (job.signin_seen_at == null) {
      // Nothing recorded when it was held (no answer, or an update made while
      // the failed attempt ran). At the first hold, only an update clearly
      // before that attempt is an old one; later, any not clearly after the
      // hold is.
      const old = signInHeldBefore(job)
        ? job.created_at + SIGNIN_HOLD_SKEW_MS
        : failedAttemptStart(job) - SIGNIN_HOLD_SKEW_MS;
      if (seen <= old) {
        recordAcpJobSignInSeen(job.op_id, seen);
        continue;
      }
    }
    recordAcpJobSignInSeen(job.op_id, seen);
    // Signed in as a new credential: the turn runs with it, not the old one.
    const replacement = replacementCredentialId(
      credential.credential_id,
      answer,
    );
    if (
      replacement &&
      !repinHeldCredential(job, credential.credential_id, replacement)
    )
      logger.warn("held sign-in turn not repinned to its new credential", {
        op_id: job.op_id,
      });
    if (releaseHeldAcpJob(job.op_id, now)) released += 1;
  }
  if (released > 0) scheduleNextDelayedAcpQueueWake();
  return released;
}

/** How a turn that ended this way is held, if it is (I4). */
function holdFor(outcome: TurnOutcome | undefined) {
  if (limitHoldDelayMs(outcome) != null) return enqueueLimitHold;
  if (outcome?.state === "failed" && outcome.failure.kind === "sign-in")
    return enqueueSignInHold;
  return undefined;
}

/**
 * The sender takes back its message (I2-E): its turn's job is canceled if it
 * has not started, and that is all. No delivery report: the sender asked.
 */
export async function withdrawAgentMessageTurn(
  source: AgentRpcSource,
  attempt: AgentRpcAttempt,
  accountId: string,
  retried = false,
): Promise<AgentRpcOutcome> {
  const found = agentRpcWithdrawable(source, attempt, accountId);
  if (!found)
    return rpcOutcome(attempt, "unknown", {
      reason: "The recipient's host has no record of this message's turn",
    });
  if ("reason" in found)
    return {
      ...rpcOutcome(attempt, "rejected", { reason: found.reason }),
      ...turnOf(source, attempt, accountId),
    };
  const { job, jobs, intent } = found;
  // Its "held until ..." report, taken back first: after an accepted
  // withdrawal it would be untrue (and the sender asked for none). If it is
  // being sent this moment, the withdrawal waits for that (tried again).
  const held = takeHeldReport(jobs);
  if (held === "in-flight")
    return {
      ...rpcOutcome(attempt, "rejected", {
        reason:
          "Its turn's hold was being reported just now; try withdrawing again.",
      }),
      ...turnOf(source, attempt, accountId),
    };
  // Not withdrawn after all: the report goes out as it would have.
  const keepHeld = () => {
    if (!held) return;
    // Only while its held turn still waits: one that started or ended
    // meanwhile reports for itself.
    const chain = jobs.map((row) => row.op_id);
    const next = continuationOf(jobs[jobs.length - 1] ?? job);
    restoreAgentRpcReport(held, next ? [...chain, next.op_id] : chain);
  };
  // A stopped turn waiting to be resumed: clearing its intent (only if
  // still set) means the worker or recovery poll never queues it again.
  // If it was queued meanwhile, that continuation is what is withdrawn.
  if (intent) {
    if (!clearAcpJobRecoveryIntentIf(job.op_id, intent)) {
      keepHeld();
      if (retried)
        return {
          ...rpcOutcome(attempt, "rejected", {
            reason: "Its turn changed just now, so it was not withdrawn.",
          }),
          ...turnOf(source, attempt, accountId),
        };
      return await withdrawAgentMessageTurn(source, attempt, accountId, true);
    }
    stopDeadAgentSession(getAcpJobByOpId(job.op_id), "withdrawn");
    // Queued just before the intent was cleared: withdrawn with it, unless
    // it already started (then it runs, and reports how it ends).
    const next = continuationOf(job);
    if (next) {
      const canceled =
        next.state === "queued" &&
        cancelQueuedAcpJobReportingChange({
          project_id: next.project_id,
          path: next.path,
          user_message_id: next.user_message_id,
          account_id: next.account_id ?? accountId,
          thread_id: next.thread_id,
        }).canceled;
      if (!canceled) {
        keepHeld();
        return {
          ...rpcOutcome(attempt, "rejected", {
            reason: "Its turn resumed just now, so it was not withdrawn.",
          }),
          ...turnOf(source, attempt, accountId),
        };
      }
      recordAcpJobOutcome(next.op_id, {
        version: 1,
        state: "canceled",
        by: "sender",
      });
      // Its chat row was projected as queued (perhaps still being written):
      // the recovery poll re-projects it once more, after this try.
      markAcpJobRecoveryIntent(next.op_id, ACP_WITHDRAWN_PROJECTION_INTENT);
      await projectWithdrawnMessage(next).catch((err) =>
        logger.warn("withdrawn continuation's chat not updated yet", {
          op_id: next.op_id,
          err: `${err}`,
        }),
      );
    }
    recordAcpJobOutcome(job.op_id, {
      version: 1,
      state: "canceled",
      by: "sender",
      ...(() => {
        const tool_ran = chainToolRan(
          jobs.map((row) => toolRanOf(parseTurnOutcome(row.outcome_json))),
        );
        return tool_ran !== undefined ? { tool_ran } : {};
      })(),
    });
    return {
      ...rpcOutcome(attempt, "accepted", {
        reason: "Withdrawn: its turn will not resume",
      }),
      ...turnOf(source, attempt, accountId),
    };
  }
  // A continuation whose parent still holds its hold intent (queued, but
  // the worker or poll has not claimed it yet): clear that first, so they
  // report nothing after this withdrawal.
  if (job.recovery_parent_op_id)
    clearAcpJobRecoveryIntentIf(job.recovery_parent_op_id, ACP_HOLD_INTENT);
  const { canceled } = cancelQueuedAcpJobReportingChange({
    project_id: job.project_id,
    path: job.path,
    user_message_id: job.user_message_id,
    account_id: job.account_id ?? accountId,
    thread_id: job.thread_id,
  });
  if (!canceled) {
    keepHeld();
    return {
      ...rpcOutcome(attempt, "rejected", {
        reason: "Its turn started or ended just now, so it was not withdrawn.",
      }),
      ...turnOf(source, attempt, accountId),
    };
  }
  if (job.recovery_parent_op_id)
    stopDeadAgentSession(
      getAcpJobByOpId(job.recovery_parent_op_id),
      "withdrawn",
    );
  // A continuation that never ran still belongs to a turn that may have.
  const tool_ran = chainToolRan(
    jobs.map((row) =>
      row === job ? false : toolRanOf(parseTurnOutcome(row.outcome_json)),
    ),
  );
  recordAcpJobOutcome(job.op_id, {
    version: 1,
    state: "canceled",
    by: "sender",
    ...(tool_ran !== undefined ? { tool_ran } : {}),
  });
  // Recorded first, even if the projection below succeeds: the send that
  // queued it may still be writing its "queued" projection, which would land
  // after ours. The recovery poll projects it once more, then clears this.
  markAcpJobRecoveryIntent(job.op_id, ACP_WITHDRAWN_PROJECTION_INTENT);
  try {
    await projectWithdrawnMessage(job);
  } catch (err) {
    // Withdrawn regardless; the recovery poll updates the chat later.
    logger.warn("withdrawn message's chat not updated yet", {
      op_id: job.op_id,
      err: `${err}`,
    });
  }
  return {
    ...rpcOutcome(attempt, "accepted", {
      reason: "Withdrawn: its turn will not run",
    }),
    ...turnOf(source, attempt, accountId),
  };
}

/** The chain's "held until ..." report, taken out of the outbox if it is
 * still waiting to be sent (see takeAgentRpcReportByOpId). */
function takeHeldReport(
  jobs: AcpJobRow[],
): ReturnType<typeof takeAgentRpcReportByOpId> {
  const root = jobs[0]?.op_id;
  return root ? takeAgentRpcReportByOpId(`${root}:held`) : undefined;
}

/** The chat stops showing a withdrawn message as queued. */
async function projectWithdrawnMessage(
  job: AcpJobRow,
  client: ConatClient | null | undefined = conatClient,
): Promise<void> {
  if (!client) throw new Error("conat client unavailable");
  await persistQueuedUserMessageProjection({
    client,
    project_id: job.project_id,
    path: job.path,
    thread_id: job.thread_id,
    user_message_id: job.user_message_id,
    queued: false,
  });
}

/** Retry the chat updates of withdrawn messages that failed. */
async function retryWithdrawnProjections(
  limit = 100,
  project: (job: AcpJobRow) => Promise<void> = projectWithdrawnMessage,
): Promise<number> {
  let done = 0;
  for (const job of listAcpJobsWithIntent(
    "canceled",
    ACP_WITHDRAWN_PROJECTION_INTENT,
    limit,
  )) {
    try {
      await project(job);
      if (
        clearAcpJobRecoveryIntentIf(job.op_id, ACP_WITHDRAWN_PROJECTION_INTENT)
      )
        done += 1;
    } catch (err) {
      logger.debug("withdrawn message's chat still not updated", {
        op_id: job.op_id,
        err: `${err}`,
      });
    }
  }
  return done;
}

function turnOf(
  source: AgentRpcSource,
  attempt: AgentRpcAttempt,
  accountId: string,
) {
  const turn = agentRpcTurnState(source, attempt, accountId);
  return turn ? { turn } : {};
}

/** This job still holds its hold intent (no withdrawal cleared it). */
function holdIntentStillSet(job: AcpJobRow): boolean {
  return getAcpJobByOpId(job.op_id)?.recovery_code === ACP_HOLD_INTENT;
}

/** Clear the hold intent after its held report was queued; if a
 * withdrawal cleared it first, take that report back (false). */
function claimHoldIntentAfterReport(job: AcpJobRow): boolean {
  if (clearAcpJobRecoveryIntentIf(job.op_id, ACP_HOLD_INTENT)) return true;
  let root = job;
  for (let hops = 0; root.recovery_parent_op_id && hops < 20; hops++) {
    const parent = getAcpJobByOpId(root.recovery_parent_op_id);
    if (!parent) break;
    root = parent;
  }
  deleteAgentRpcReportByOpId(`${root.op_id}:held`);
  return false;
}

/** This continuation waits for its time, as it is now: since it was queued it
 * may have been canceled or sent at once, and that is reported by itself. */
function waitsToResume(next: AcpJobRow | undefined): next is AcpJobRow {
  const now = next && getAcpJobByOpId(next.op_id);
  return now?.available_at != null && now.state !== "canceled";
}

/** The continuation queued for this job, if one was. */
function continuationOf(job: AcpJobRow): AcpJobRow | undefined {
  return listAcpJobsByRecoveryParent({
    recovery_parent_op_id: job.op_id,
  })[0];
}

async function recoverPendingFailureRecoveryIntents({
  client,
  limit = 100,
}: {
  client: ConatClient;
  limit?: number;
}): Promise<number> {
  let recovered = 0;
  for (const job of listAcpJobsWithRecoveryIntent(limit)) {
    if (job.recovery_code === ACP_HOLD_INTENT) {
      // A hold whose worker died before its continuation was queued.
      try {
        const outcome = parseTurnOutcome(job.outcome_json);
        const hold = holdFor(outcome);
        // Its worker may also have died after queueing the continuation,
        // before clearing the intent: then that continuation is the hold.
        const held =
          (outcome && hold
            ? await hold({ client, job, outcome })
            : undefined) ?? continuationOf(job);
        const request = decodeAcpJobRequest(job);
        // Withdrawn meanwhile (the sender cleared the intent): no report,
        // and its limit notice, if this process still has it, says it ended.
        if (!holdIntentStillSet(job)) {
          void publishLimitNoticeAfterHold(request.chat?.message_id, false);
          continue;
        }
        if (waitsToResume(held) && held.available_at! > Date.now())
          reportFailedAgentMessageTurn(
            job,
            request,
            job.error ?? undefined,
            outcome,
            { resume_at: held.available_at! },
          );
        // Resuming now (the reset passed while the host was down): the
        // continuation reports how it ends.
        else if (!held)
          reportFailedAgentMessageTurn(job, request, job.error ?? undefined);
        // Its limit notice, if this process still has it (a live hold that
        // failed, recovered here).
        void publishLimitNoticeAfterHold(
          request.chat?.message_id,
          waitsToResume(held),
        );
        // Last, once its report is durable (a failed write throws, and the
        // next poll tries again; the outbox keeps it to one report). A
        // withdrawal that won meanwhile takes the report back.
        if (!claimHoldIntentAfterReport(job)) continue;
        recovered += 1;
      } catch (err) {
        logger.warn("failed recovering a persisted ACP hold", {
          op_id: job.op_id,
          err,
        });
      }
      continue;
    }
    try {
      const resumed = await enqueueFailureRecoveryContinuation({
        client,
        job,
        recoveryCode: job.recovery_code as CodexAcpRecoveryErrorCode,
        recoveryDetail: job.recovery_detail ?? undefined,
      });
      // Withdrawn meanwhile (the sender cleared the intent): no report.
      if (!clearAcpJobRecoveryIntentIf(job.op_id, `${job.recovery_code}`))
        continue;
      recovered += 1;
      // Declined: the turn is over after all (unless a continuation was
      // queued before the worker died, and resumes it).
      if (!resumed && !continuationOf(job))
        reportFailedAgentMessageTurn(
          job,
          decodeAcpJobRequest(job),
          job.error ?? undefined,
        );
    } catch (err) {
      logger.warn("failed recovering persisted ACP failure intent", {
        op_id: job.op_id,
        recovery_code: job.recovery_code,
        err,
      });
    }
  }
  try {
    recovered += await retryWithdrawnProjections(limit);
  } catch (err) {
    logger.warn("failed retrying withdrawn messages' chats", { err });
  }
  return recovered;
}

// After a project fence (fenceAcpJobsForProject), each fenced job carries a
// durable intent. A stopped project's work stays stopped: its chat shows the
// interruption and the agents that sent its messages are told. A restarted
// project's work (also a lost runtime) resumes once the project runs again
// within ACP_FENCE_RESUME_MAX_AGE_MS; otherwise it is treated as stopped.
// Project-host owns this (startAcpTerminalRecoveryPoller), so it continues
// after the worker that ran the turns was killed.
const ACP_FENCE_RESUME_MAX_AGE_MS = envNumber(
  "COCALC_ACP_FENCE_RESUME_MAX_AGE_MS",
  60 * 60_000,
);
// A follow-up whose chat cannot be written is retried this long.
const ACP_FENCE_FOLLOWUP_MAX_AGE_MS = envNumber(
  "COCALC_ACP_FENCE_FOLLOWUP_MAX_AGE_MS",
  24 * 60 * 60_000,
);
const ACP_FENCE_GUIDANCE_MAX_CHARS = 16_000;
const PROJECT_STOPPED_NOTICE =
  "**Conversation interrupted because the project was stopped.** Send a message to continue.";
const PROJECT_RESTART_NOT_RESUMED_NOTICE =
  "**Conversation interrupted because the project restarted.** It was already resumed as often as CoCalc allows; send a message to continue.";
// A resume claimed by a pass that never finished (the process died) is
// picked up again after this long; resuming twice is prevented regardless.
const ACP_FENCE_RESUMING_STALE_MS = 5 * 60_000;

function fencedJobRestartCause(job: AcpJobRow): string {
  return job.error === ACP_PROJECT_RUNTIME_LOST_FENCE_REASON
    ? "the project stopped unexpectedly"
    : "the project restarted";
}

function fencePendingNotice(job: AcpJobRow): string {
  return `**Conversation interrupted because ${fencedJobRestartCause(job)}.** CoCalc resumes this turn if the project is running again within ${Math.round(ACP_FENCE_RESUME_MAX_AGE_MS / 60_000)} minutes.`;
}

function fenceResumedNotice(job: AcpJobRow): string {
  return `**Conversation interrupted because ${fencedJobRestartCause(job)}.**`;
}

// Guidance that arrived while the fenced turn ran may never have reached the
// model; the latest is the likeliest unseen. Steers that became their own
// turn have a job; skip those.
function guidanceDeliveredIntoFencedTurn(job: AcpJobRow): string | undefined {
  const since = Number(job.started_at ?? 0);
  const until = Number(job.finished_at ?? 0);
  if (!(since > 0) || !(until >= since)) return undefined;
  const prompts: string[] = [];
  let total = 0;
  for (const steer of listHandledAcpSteersForThread({
    project_id: job.project_id,
    path: job.path,
    thread_id: job.thread_id,
    since,
    until,
  })) {
    if (
      getAcpJob({
        project_id: job.project_id,
        path: job.path,
        user_message_id: steer.user_message_id,
      })
    )
      continue;
    let prompt = "";
    try {
      prompt = `${decodeAcpSteerRequest(steer).prompt ?? ""}`.trim();
    } catch {
      continue;
    }
    if (!prompt) continue;
    if (total + prompt.length > ACP_FENCE_GUIDANCE_MAX_CHARS) break;
    total += prompt.length;
    prompts.unshift(prompt);
  }
  if (prompts.length === 0) return undefined;
  return [
    "While the interrupted turn was running, these messages arrived as guidance. Some may already have been handled; check before acting on any of them again.",
    ...prompts.map((prompt) => `---\n${prompt}`),
  ].join("\n\n");
}

// Mark the fenced turn's assistant row interrupted; true once that is durable.
async function finalizeFencedTurnChat({
  client,
  job,
  notice,
  reasonId,
}: {
  client: ConatClient;
  job: AcpJobRow;
  notice: string;
  reasonId: string;
}): Promise<boolean> {
  const request = decodeAcpJobRequest(job);
  const result = await repairInterruptedAcpTurnOnce({
    client,
    turn: {
      project_id: job.project_id,
      path: job.path,
      message_date: job.assistant_message_date,
      sender_id: request.chat?.sender_id,
      message_id: job.assistant_message_id,
      thread_id: job.thread_id,
      account_id: job.account_id,
    },
    interruptedNotice: notice,
    interruptedReasonId: reasonId,
    recoveryReason: job.error ?? notice,
    // Only this turn: a resumed or newer turn may already be running.
    exactMessageId: true,
  });
  return result.durable;
}

// Replace a notice shown while the project was down (e.g. "CoCalc resumes
// this turn") once it turns out not to hold.  An interrupted row is never
// repaired again, so this edits the notice alone.
async function replaceFencedTurnNotice({
  client,
  job,
  from,
  to,
}: {
  client: ConatClient;
  job: AcpJobRow;
  from: string;
  to: string;
}): Promise<void> {
  await withChatSyncDB({
    client,
    project_id: job.project_id,
    path: job.path,
    fn: async (syncdb) => {
      const current = findChatRowByMessageId(syncdb, job.assistant_message_id);
      if (
        current == null ||
        syncdbField<string>(current, "acp_interrupted_text") !== from
      ) {
        return;
      }
      const update: any = {
        event: "chat",
        date: syncdbField<string>(current, "date"),
        sender_id: syncdbField<string>(current, "sender_id"),
        message_id: job.assistant_message_id,
        thread_id: job.thread_id,
        acp_interrupted_text: to,
      };
      const history = historyToArray(syncdbField(current, "history"));
      const first = history[0] as MessageHistory | undefined;
      if (typeof first?.content === "string" && first.content.includes(from)) {
        update.history = [
          { ...first, content: first.content.replace(from, to) },
          ...history.slice(1),
        ];
      }
      syncdb.set(update);
      syncdb.commit();
      await syncdb.save();
    },
  });
}

// Project-host does not run turns itself: hand new work to a worker.
async function wakeAcpQueueForFencedWork(): Promise<void> {
  if (liteUseDetachedAcpWorker()) {
    await ensureDetachedWorkerRunning({ force: true });
  } else {
    kickAllQueuedAcpJobs();
  }
}

function reportFencedAgentMessage(
  job: AcpJobRow,
  detail: string,
  outcome: TurnOutcome,
): void {
  recordAcpJobOutcome(job.op_id, outcome);
  // A resumed turn reports for its whole chain (once: see
  // reportFailedAgentMessageTurn). A message that never ran still has a
  // reply cut-off: when it was sent.
  reportFailedAgentMessageTurn(
    { ...job, started_at: job.started_at ?? job.created_at },
    decodeAcpJobRequest(job),
    detail,
    outcome,
  );
}

/** A cut-off turn that a restart could not resume. Whether it ran tools is
 * not known here. */
const RESTART_NOT_RESUMED_OUTCOME: TurnOutcome = {
  version: 1,
  state: "failed",
  failure: { kind: "host-lost" },
};

// Why a cut-off turn must not resume, or undefined if it may.  These reasons
// do not change while it waits; newer messages winning can (see below).
function fencedTurnResumeBlocker(job: AcpJobRow): string | undefined {
  const chat = decodeAcpJobRequest(job).chat;
  // Their one-time authorization was spent by the turn that was cut off.
  if (chat?.sensor_wake) {
    return "**Conversation interrupted because the project restarted.** A sensor wake runs once and is not resumed; the sensor wakes it again if needed.";
  }
  if (chat?.agent_rpc_report) {
    return "**Conversation interrupted because the project restarted.** A delivery report runs once and is not resumed.";
  }
  // A turn that keeps getting cut off (e.g. it brings its own container
  // down) resumes at most as often as any other recovery.
  if (
    Math.max(0, Math.floor(Number(job.recovery_count ?? 0)) || 0) >=
    ACP_AUTO_RECOVERY_MAX_RETRIES
  ) {
    return PROJECT_RESTART_NOT_RESUMED_NOTICE;
  }
  return undefined;
}

// Messages sent after the cut-off turn run instead of resuming it (it would
// answer out of order); enqueueRecoveryContinuationForJob refuses it for the
// same reason.  Only known when resuming: a held message may still be
// canceled, so this is rechecked when the resume ends.
function fencedTurnSupersessionGuard(job: AcpJobRow) {
  return { source_op_id: job.op_id, source_created_at: job.created_at };
}

function fencedTurnSuperseded(job: AcpJobRow): boolean {
  return hasNewerNonRecoveryAcpJob({
    project_id: job.project_id,
    path: job.path,
    thread_id: job.thread_id,
    guard: fencedTurnSupersessionGuard(job),
  });
}

function fenceSupersededNotice(job: AcpJobRow): string {
  return `**Conversation interrupted because ${fencedJobRestartCause(job)}.** The newer messages in this thread run instead of resuming it; send a message to continue this one.`;
}

// Move an intent; on a failed attempt, also move it to the back of the poll.
function touchAcpJobFenceIntent(job: AcpJobRow): void {
  const code = `${job.recovery_code ?? ""}`;
  if (code) moveAcpJobFenceIntent({ op_id: job.op_id, from: code, to: code });
}

async function resumeFencedAcpJob(
  client: ConatClient,
  job: AcpJobRow,
  now: number,
): Promise<void> {
  // Claim first. A stop, another restart or an Interrupt replaces the claim,
  // and then the continuation's insert below refuses (same transaction).
  if (
    !moveAcpJobFenceIntent({
      op_id: job.op_id,
      from: `${job.recovery_code ?? ""}`,
      to: ACP_FENCE_INTENT_RESUMING,
    })
  ) {
    return;
  }
  const ran = job.state !== "canceled";
  if (!ran) {
    // Runnable from here on: the worker's own poll runs it even if the
    // projection or the wake below fails.
    const requeued = requeueFencedAcpJob(job.op_id);
    if (requeued) {
      try {
        await persistQueuedUserMessageProjection({
          client,
          project_id: requeued.project_id,
          path: requeued.path,
          thread_id: requeued.thread_id,
          user_message_id: requeued.user_message_id,
          queued: true,
        });
      } catch (err) {
        logger.warn("failed to show a resumed message as queued", {
          op_id: job.op_id,
          err,
        });
      }
      await wakeAcpQueueForFencedWork();
    }
    return;
  }
  const hasContinuation = () =>
    listAcpJobsByRecoveryParent({ recovery_parent_op_id: job.op_id }).length >
    0;
  const finish = (): boolean =>
    moveAcpJobFenceIntent({
      op_id: job.op_id,
      from: ACP_FENCE_INTENT_RESUMING,
      to: null,
    });
  const fencedAt = Number(job.finished_at ?? job.updated_at ?? 0);
  // Hand the resume back for the next poll (e.g. the chat was unavailable).
  const retryLater = (): boolean => {
    if (now - fencedAt > ACP_FENCE_RESUME_MAX_AGE_MS) return false;
    moveAcpJobFenceIntent({
      op_id: job.op_id,
      from: ACP_FENCE_INTENT_RESUMING,
      to: ACP_FENCE_INTENT_RESUME_READY,
    });
    return true;
  };
  const staticBlocker = fencedTurnResumeBlocker(job);
  const superseded = !staticBlocker && fencedTurnSuperseded(job);
  const blocker =
    staticBlocker ?? (superseded ? fenceSupersededNotice(job) : undefined);
  if (!hasContinuation()) {
    if (job.recovery_detail !== ACP_FENCE_CHAT_FINALIZED || blocker) {
      const durable = await finalizeFencedTurnChat({
        client,
        job,
        notice: blocker ?? fencePendingNotice(job),
        reasonId: "project_restarted",
      });
      if (!durable) {
        // The cut-off turn must show it ended before anything follows it.
        moveAcpJobFenceIntent({
          op_id: job.op_id,
          from: ACP_FENCE_INTENT_RESUMING,
          // Out of time: a stop keeps retrying the chat and tells the sender.
          to:
            now - fencedAt <= ACP_FENCE_RESUME_MAX_AGE_MS
              ? ACP_FENCE_INTENT_RESUME_READY
              : ACP_FENCE_INTENT_STOPPED,
        });
        return;
      }
    }
    if (blocker) {
      logger.warn("fenced ACP turn is not resumable", { op_id: job.op_id });
      if (job.recovery_detail === ACP_FENCE_CHAT_FINALIZED) {
        // The chat still promises a resume; say what happens instead.
        try {
          await replaceFencedTurnNotice({
            client,
            job,
            from: fencePendingNotice(job),
            to: blocker,
          });
        } catch (err) {
          logger.warn("failed to update a fenced turn's notice", {
            op_id: job.op_id,
            err,
          });
          if (retryLater()) return;
        }
      }
      // Newer messages may have been canceled during the chat update: end
      // the resume only if they still win (one transaction).
      const outcome = superseded
        ? finishSupersededFencedResume({
            op_id: job.op_id,
            project_id: job.project_id,
            path: job.path,
            thread_id: job.thread_id,
            guard: fencedTurnSupersessionGuard(job),
          })
        : finish()
          ? "finished"
          : "lost";
      if (outcome === "finished") {
        reportFencedAgentMessage(
          job,
          "The recipient's project restarted while it worked on your message, and that turn could not be resumed.",
          superseded
            ? { version: 1, state: "canceled", by: "superseded" }
            : RESTART_NOT_RESUMED_OUTCOME,
        );
      }
      return;
    }
    if (job.recovery_detail === ACP_FENCE_CHAT_FINALIZED) {
      // An earlier pass may have said newer messages win; they were canceled.
      try {
        await replaceFencedTurnNotice({
          client,
          job,
          from: fenceSupersededNotice(job),
          to: fencePendingNotice(job),
        });
      } catch (err) {
        logger.warn("failed to update a fenced turn's notice", {
          op_id: job.op_id,
          err,
        });
        if (retryLater()) return;
      }
    }
    try {
      await enqueueRecoveryContinuationForJob({
        client,
        job,
        interruptedNotice: fenceResumedNotice(job),
        recoveryReason: job.error ?? ACP_PROJECT_RESUME_FENCE_REASON,
        recoveryGuidance: guidanceDeliveredIntoFencedTurn(job),
        requireParentFenceIntent: ACP_FENCE_INTENT_RESUMING,
      });
    } catch (err) {
      // After the continuation is queued, a failure (e.g. showing it as
      // queued) does not undo it; before, it is retried below.
      logger.warn("resuming a fenced ACP turn hit an error", {
        op_id: job.op_id,
        continued: hasContinuation(),
        err,
      });
      if (!hasContinuation()) {
        const permanent = err instanceof AcpAdmissionDeniedError;
        if (!permanent && now - fencedAt <= ACP_FENCE_RESUME_MAX_AGE_MS) {
          // Hand it back for the next poll.
          moveAcpJobFenceIntent({
            op_id: job.op_id,
            from: ACP_FENCE_INTENT_RESUMING,
            to: ACP_FENCE_INTENT_RESUME_READY,
          });
          return;
        }
      }
    }
  }
  const continued = hasContinuation();
  // The claim must still be ours: an Interrupt or fence that won canceled
  // the continuation it raced with, so it must not be woken.
  const claimed = finish();
  if (claimed && !continued) {
    reportFencedAgentMessage(
      job,
      "The recipient's project restarted while it worked on your message, and that turn could not be resumed.",
      RESTART_NOT_RESUMED_OUTCOME,
    );
  }
  if (claimed && continued) {
    await wakeAcpQueueForFencedWork();
    logger.warn("resumed ACP turn after project restart", {
      fenced_op_id: job.op_id,
      thread_id: job.thread_id,
    });
  }
}

async function processAcpFenceIntent(
  client: ConatClient,
  job: AcpJobRow,
  now: number,
): Promise<void> {
  const ran = job.state !== "canceled";
  const fencedAt = Number(job.finished_at ?? job.updated_at ?? 0);
  switch (job.recovery_code) {
    case ACP_FENCE_INTENT_RESUME_PENDING: {
      if (now - fencedAt > ACP_FENCE_RESUME_MAX_AGE_MS) {
        // Not running again in time: from here on it is a stopped project.
        moveAcpJobFenceIntent({
          op_id: job.op_id,
          from: ACP_FENCE_INTENT_RESUME_PENDING,
          to: ACP_FENCE_INTENT_STOPPED,
        });
        return;
      }
      if (ran && job.recovery_detail !== ACP_FENCE_CHAT_FINALIZED) {
        const durable = await finalizeFencedTurnChat({
          client,
          job,
          notice: fencedTurnResumeBlocker(job) ?? fencePendingNotice(job),
          reasonId: "project_restarted",
        });
        if (durable) {
          moveAcpJobFenceIntent({
            op_id: job.op_id,
            from: ACP_FENCE_INTENT_RESUME_PENDING,
            to: ACP_FENCE_INTENT_RESUME_PENDING,
            detail: ACP_FENCE_CHAT_FINALIZED,
          });
        } else {
          touchAcpJobFenceIntent(job);
        }
      }
      return;
    }
    case ACP_FENCE_INTENT_RESUME_READY:
    case ACP_FENCE_INTENT_RESUMING: {
      await resumeFencedAcpJob(client, job, now);
      return;
    }
    case ACP_FENCE_INTENT_STOPPED: {
      // Stopped by a person, and cut off before its agent confirmed that.
      const byPerson =
        ran && acpJobStopAsked(getAcpJobByOpId(job.op_id) ?? job);
      let durable = true;
      try {
        if (ran) {
          durable = await finalizeFencedTurnChat({
            client,
            job,
            notice: byPerson ? INTERRUPT_STATUS_TEXT : PROJECT_STOPPED_NOTICE,
            reasonId: byPerson ? "interrupt" : "project_stopped",
          });
        } else {
          await persistQueuedUserMessageProjection({
            client,
            project_id: job.project_id,
            path: job.path,
            thread_id: job.thread_id,
            user_message_id: job.user_message_id,
            queued: false,
          });
        }
      } catch (err) {
        durable = false;
        logger.warn("failed to show a stopped project's ACP turn", {
          op_id: job.op_id,
          err,
        });
      }
      // Retry the chat later; past the follow-up window, give up on it.
      if (!durable && now - fencedAt < ACP_FENCE_FOLLOWUP_MAX_AGE_MS) {
        touchAcpJobFenceIntent(job);
        return;
      }
      if (
        moveAcpJobFenceIntent({
          op_id: job.op_id,
          from: ACP_FENCE_INTENT_STOPPED,
          to: null,
        })
      ) {
        reportFencedAgentMessage(
          job,
          byPerson
            ? "A person stopped the recipient's turn on your message; it did not finish."
            : ran
              ? "The recipient's project was stopped while it worked on your message; that turn did not finish."
              : "The recipient's project was stopped before your message ran; it was not run.",
          byPerson
            ? { version: 1, state: "canceled", by: "person" }
            : ran
              ? {
                  version: 1,
                  state: "failed",
                  failure: { kind: "project-stopped" },
                }
              : {
                  version: 1,
                  state: "never-started",
                  reason: "project-stopped",
                },
        );
      }
      return;
    }
  }
}

export async function processAcpProjectFenceIntents(
  client: ConatClient,
  { limit = 100, now = Date.now() }: { limit?: number; now?: number } = {},
): Promise<number> {
  let processed = 0;
  for (const job of listAcpJobsWithFenceIntent({
    limit,
    now,
    pendingMaxAgeMs: ACP_FENCE_RESUME_MAX_AGE_MS,
    resumingStaleMs: ACP_FENCE_RESUMING_STALE_MS,
  })) {
    try {
      await processAcpFenceIntent(client, job, now);
      processed += 1;
    } catch (err) {
      logger.warn("failed processing fenced ACP job", {
        op_id: job.op_id,
        recovery_code: job.recovery_code,
        err,
      });
      touchAcpJobFenceIntent(job);
    }
  }
  return processed;
}

/** The project runs again: resume its fenced work (from project start). */
export function releaseAcpProjectFenceResumesAfterStart(
  project_id: string,
): number {
  const released = releaseAcpProjectFenceResumes({
    project_id,
    maxAgeMs: ACP_FENCE_RESUME_MAX_AGE_MS,
  });
  if (released > 0) kickAcpTerminalRecoveryPoll();
  return released;
}

async function clearCanceledRecoveryProjections({
  client,
  project_id,
  path,
  thread_id,
  canceled,
}: {
  client: ConatClient;
  project_id: string;
  path: string;
  thread_id: string;
  canceled: AcpJobRow[];
}): Promise<void> {
  for (const row of canceled) {
    try {
      await persistQueuedUserMessageProjection({
        client,
        project_id,
        path,
        thread_id,
        user_message_id: row.user_message_id,
        queued: false,
      });
    } catch (err) {
      logger.warn("failed clearing superseded ACP recovery projection", {
        project_id,
        path,
        thread_id,
        op_id: row.op_id,
        err,
      });
    }
  }
  if (canceled.length) {
    scheduleNextDelayedAcpQueueWake();
    logger.info("canceled ACP recovery continuations superseded by user turn", {
      project_id,
      path,
      thread_id,
      canceled_op_ids: canceled.map((row) => row.op_id),
    });
  }
}

async function writeQueuedJobFailureToChat({
  request,
  error,
}: {
  request: AcpRequest;
  error: string;
}): Promise<void> {
  if (!request.chat || !conatClient) return;
  try {
    const workspaceRoot = resolveWorkspaceRoot(request.config);
    const hostRoots = resolveHostRoots({
      projectId: request.chat.project_id,
      workspaceRoot,
    });
    const writer = new ChatStreamWriter({
      metadata: request.chat,
      runtimeKind: request.runtime?.kind === "acp" ? "acp" : "codex",
      agentLabel:
        request.runtime?.profile.id === "claude-code" ? "Claude" : undefined,
      client: conatClient,
      approverAccountId: request.account_id,
      sessionKey: request.session_id,
      workspaceRoot,
      hostWorkspaceRoot: hostRoots.workspace,
      hostProjectRoot: hostRoots.project,
    });
    await writer.waitUntilReady();
    if (writer.isClosed()) {
      throw new Error(
        `failed to initialize chat writer -- ${writer.syncdbError ?? "unknown"}`,
      );
    }
    await writer.handle({ type: "error", error });
    await writer.handle(null);
  } catch (writerErr) {
    logger.warn("failed to write queued acp job failure to chat", {
      chat: redactChatForLog(request.chat),
      error,
      writerErr,
    });
  }
}

function resolveHostRoots({
  projectId,
  workspaceRoot,
}: {
  projectId: string;
  workspaceRoot: string;
}): { workspace: string; project?: string } {
  if (!preferContainerExecutor()) {
    return { workspace: workspaceRoot };
  }
  if (!conatClient) {
    throw Error("conat client must be initialized");
  }
  const executor = new ContainerExecutor({
    projectId,
    workspaceRoot,
    conatClient,
  });
  return {
    workspace: executor.getMountPoint(),
    project: executor.getProjectMountPoint(),
  };
}

async function runQueuedAcpJob(job: AcpJobRow): Promise<void> {
  const request = decodeAcpJobRequest(job);
  const project_id = `${job.project_id}`.trim();
  const path = `${job.path}`.trim();
  const thread_id = `${job.thread_id}`.trim();
  const user_message_id = `${job.user_message_id}`.trim();
  // Ended before anything ran: an agent that sent it is told so.
  const endWithoutRunning = (
    state: "error" | "canceled",
    error: string,
  ): void => {
    const outcome = turnOutcomeOf({
      terminalState: "error",
      error,
      toolRan: false,
    });
    // A fence (project stop) may have taken the job meanwhile: it reports.
    const ended = setAcpJobState({
      onlyIfRunning: true,
      op_id: job.op_id,
      state,
      error,
      worker_id: job.worker_id ?? currentDetachedWorkerContext?.worker_id,
      outcome,
    });
    if (ended) reportFailedAgentMessageTurn(job, request, error, outcome);
  };
  if (!project_id || !path || !thread_id || !user_message_id) {
    endWithoutRunning(
      "error",
      "queued acp job missing required thread identity",
    );
    return;
  }
  if (!conatClient) {
    endWithoutRunning("error", "conat client must be initialized");
    return;
  }
  let latestQueuedMessageContent: string | undefined;
  let currentAgentConfig: AcpRequest["config"] | undefined;
  let currentAgentSessionId: string | undefined;
  let contextGeneration: string | undefined;
  let staleSession = false;
  try {
    const prepared = await prepareQueuedUserMessageForExecution({
      client: conatClient,
      project_id,
      path,
      thread_id,
      user_message_id,
      request,
    });
    latestQueuedMessageContent = prepared.latestContent;
    currentAgentConfig = prepared.currentAgentConfig;
    currentAgentSessionId = prepared.currentAgentSessionId;
    contextGeneration = prepared.contextGeneration;
    staleSession = prepared.staleSession === true;
  } catch (err) {
    logger.warn("failed preparing queued acp user message for execution", {
      job: job.op_id,
      project_id,
      path,
      thread_id,
      user_message_id,
      err,
    });
    // Without the context check, the turn could resume a cleared context.
    if (
      request.runtime ||
      (!request.chat?.agent_rpc_execution &&
        !request.chat?.sensor_wake &&
        !request.chat?.agent_rpc_report)
    )
      await writeQueuedJobFailureToChat({ request, error: `${err}` });
    endWithoutRunning("canceled", `${err}`);
    return;
  }

  const refreshedRequest = applyQueuedUserMessageEditToRequest({
    request,
    latestContent: latestQueuedMessageContent,
  });
  if (
    request.runtime ||
    request.chat?.agent_rpc_execution ||
    request.chat?.sensor_wake ||
    request.chat?.agent_rpc_report
  ) {
    refreshedRequest.config = currentAgentConfig;
    refreshedRequest.session_id = currentAgentSessionId;
  } else if (staleSession) {
    // Only the session moves to the current context; the browser's other
    // settings for this turn stay as sent.
    refreshedRequest.config = {
      ...refreshedRequest.config,
      sessionId: currentAgentConfig?.sessionId,
    };
    refreshedRequest.session_id = currentAgentSessionId;
  }
  if (contextGeneration != null && refreshedRequest.chat) {
    refreshedRequest.chat = {
      ...refreshedRequest.chat,
      context_generation: contextGeneration,
    };
  }
  refreshedRequest.prompt = maybeDecorateQueuedPromptForJob({
    prompt: refreshedRequest.prompt ?? "",
    job,
  });

  try {
    const result = await executeAcpRequest({
      ...refreshedRequest,
      stream: async () => {},
    });
    // The live-turn lease is released before the job state is recorded.
    // Record progress now so the host watchdog cannot mistake that gap for a
    // stall.
    noteDetachedWorkerExecutionSettled(job.op_id);
    // A fence (project stop) or cancel may have ended the job while the turn
    // unwound: then it, not this worker, resumes or reports the turn.
    const ended = setAcpJobState({
      onlyIfRunning: true,
      op_id: job.op_id,
      state: result.terminalState,
      error: result.terminalState === "error" ? result.error : undefined,
      worker_id: job.worker_id ?? currentDetachedWorkerContext?.worker_id,
      recovery_code:
        result.terminalState === "error"
          ? (result.recoveryCode ??
            (holdFor(result.outcome) ? ACP_HOLD_INTENT : undefined))
          : undefined,
      recovery_detail:
        result.terminalState === "error" ? result.recoveryDetail : undefined,
      outcome: result.outcome,
    });
    let resumed: AcpJobRow | undefined;
    let recoveryPending = false;
    // The sender withdrew it while its hold or recovery was being queued.
    let withdrawn = false;
    if (!ended) {
      logger.info("queued acp job was ended by another path while it ran", {
        op_id: job.op_id,
        state: getAcpJobByOpId(job.op_id)?.state,
      });
      return;
    }
    const hold = holdFor(result.outcome);
    if (result.terminalState === "error" && !result.recoveryCode && hold) {
      try {
        resumed = await hold({
          client: conatClient,
          job: getAcpJobByOpId(job.op_id) ?? job,
          outcome: result.outcome,
        });
        // The recovery poll may have queued this hold first (then
        // enqueueLimitHold finds that continuation and declines): it is
        // still held.
        resumed = resumed ?? continuationOf(getAcpJobByOpId(job.op_id) ?? job);
        // Already cleared means the sender withdrew the message meanwhile:
        // then nothing is reported (the withdrawal cancels any continuation).
        if (!holdIntentStillSet(job)) withdrawn = true;
        else {
          // The agent that sent the message hears it is paused, and until
          // when.
          if (waitsToResume(resumed))
            reportFailedAgentMessageTurn(
              job,
              refreshedRequest,
              result.error,
              result.outcome,
              { resume_at: resumed.available_at! },
            );
          // Queued (or declined), and its held report durable: the intent
          // has done its job (cleared last, so a crash before here is
          // recovered).
          if (!claimHoldIntentAfterReport(job)) withdrawn = true;
        }
        // The limit notice, held back until the hold was decided: held only
        // if it was not withdrawn meanwhile.
        void publishLimitNoticeAfterHold(
          refreshedRequest.chat?.message_id,
          !withdrawn && waitsToResume(resumed),
        );
      } catch (err) {
        // The persisted intent stays: the recovery poll holds it later.
        recoveryPending = true;
        logger.warn("failed to hold an ACP turn for its usage limit", {
          op_id: job.op_id,
          err,
        });
      }
    }
    if (result.terminalState === "error" && result.recoveryCode) {
      try {
        resumed = await enqueueFailureRecoveryContinuation({
          client: conatClient,
          job: getAcpJobByOpId(job.op_id) ?? job,
          recoveryCode: result.recoveryCode,
          recoveryDetail: result.recoveryDetail,
        });
        if (!clearAcpJobRecoveryIntentIf(job.op_id, result.recoveryCode))
          withdrawn = true;
      } catch (err) {
        // The persisted intent stays: the recovery poll decides later.
        recoveryPending = true;
        logger.warn("failed to enqueue ACP failure recovery continuation", {
          op_id: job.op_id,
          recovery_code: result.recoveryCode,
          err,
        });
      }
    }
    // A turn that is (or may still be) retried is not over; the others are
    // reported to the agent whose message started them.
    // Stopped by a person counts too: the sender would otherwise wait.
    // A completed turn too, when the sender asked to hear of no reply.
    if (
      (result.terminalState !== "completed" ||
        refreshedRequest.chat?.agent_rpc_execution?.report_no_reply === true) &&
      !resumed &&
      !recoveryPending &&
      !withdrawn
    )
      reportFailedAgentMessageTurn(
        job,
        refreshedRequest,
        result.error,
        result.outcome,
      );
    // A limit notice still waiting (the turn was not held, e.g. a recovery
    // code took over): it ended. One still being held is decided by the
    // recovery poll instead.
    if (!recoveryPending)
      void publishLimitNoticeAfterHold(
        refreshedRequest.chat?.message_id,
        !withdrawn && resumed?.available_at != null,
      );
  } catch (err) {
    noteDetachedWorkerExecutionSettled(job.op_id);
    const message = agentTurnRefusalMessage(err);
    // Whether anything ran before it threw is not known here.
    const outcome = turnOutcomeOf({
      terminalState: "error",
      failure: turnFailureOf(err),
      error: message,
    });
    logger.warn("queued acp job execution failed", {
      op_id: job.op_id,
      err,
    });
    await writeQueuedJobFailureToChat({
      request,
      error: message,
    });
    const ended = setAcpJobState({
      onlyIfRunning: true,
      op_id: job.op_id,
      state: "error",
      error: message,
      worker_id: job.worker_id ?? currentDetachedWorkerContext?.worker_id,
      outcome,
    });
    if (ended) reportFailedAgentMessageTurn(job, request, message, outcome);
  }
}

function reportSupersededRecovery(job: AcpJobRow): void {
  // It never ran; its chain's earlier attempts say whether tools ran.
  const outcome: TurnOutcome = {
    version: 1,
    state: "canceled",
    by: "superseded",
    tool_ran: false,
  };
  recordAcpJobOutcome(job.op_id, outcome);
  reportFailedAgentMessageTurn(
    job,
    decodeAcpJobRequest(job),
    undefined,
    outcome,
  );
}

/** Tell the agent whose message started this turn how it ended without a
 * reply: an error, a cancel, a stop (best effort). */
function reportFailedAgentMessageTurn(
  job: AcpJobRow,
  request: AcpRequest,
  error?: string,
  outcome: TurnOutcome | undefined = parseTurnOutcome(job.outcome_json),
  /** Held, not over: tell the sender when it resumes (I4). */
  held?: { resume_at: number },
): void {
  // A recovery continuation carries the same message: the turn began when
  // the first of them started, a reply from any of them counts, any of them
  // may have run tools, and the chain is reported once (as its first job).
  let started = job.started_at;
  let root = job.op_id;
  const toolRan = [toolRanOf(outcome)];
  let parent = job.recovery_parent_op_id;
  for (let hops = 0; parent && hops < 20; hops++) {
    const row = getAcpJobByOpId(parent);
    if (!row) break;
    root = row.op_id;
    if (row.started_at != null) started = row.started_at;
    toolRan.push(toolRanOf(parseTurnOutcome(row.outcome_json)));
    parent = row.recovery_parent_op_id;
  }
  const report = noteAgentMessageTurnFailed({
    op_id: root,
    request,
    error: `${error ?? ""}`.trim() || undefined,
    outcome,
    tool_ran: chainToolRan(toolRan) ?? null,
    turn_started_at: started,
    ...(held ? { held } : {}),
  });
  if (report)
    void drainAgentRpcReports(hubApi.agent).catch((err) =>
      logger.debug("delivery report drain failed", { err: `${err}` }),
    );
}

async function pumpQueuedAcpJobsForThread({
  project_id,
  path,
  thread_id,
}: {
  project_id: string;
  path: string;
  thread_id: string;
}): Promise<void> {
  while (true) {
    const nextQueued = nextQueuedAcpJobForThread({
      project_id,
      path,
      thread_id,
    });
    if (!nextQueued) {
      return;
    }
    if (!detachedWorkerCanClaimQueuedJob(nextQueued)) return;
    // Reaching the queued row proves the queue loop is responsive even when a
    // live turn or an admission limit intentionally prevents claiming it.
    noteDetachedWorkerQueuePoll();
    const admissionLimits = await resolveAcpAdmissionLimits({
      account_id: nextQueued.account_id ?? undefined,
      project_id,
      path,
      thread_id,
    });
    // Drain can be requested while admission lookup is in flight. Recheck at
    // the claim boundary so an old worker cannot take one final new job.
    if (!detachedWorkerCanClaimQueuedJob(nextQueued)) return;
    const executionDecision = admitAcpJobExecution(nextQueued, admissionLimits);
    if (!executionDecision.ok) {
      recordAcpAdmissionDenial(executionDecision, "claim");
      return;
    }
    const job = claimNextQueuedAcpJobForThread({
      project_id,
      path,
      thread_id,
      worker_id: currentDetachedWorkerContext?.worker_id,
      worker_bundle_version: currentDetachedWorkerContext?.bundle_version,
      max_running_for_account: admissionLimits.runningPerAccount,
      max_running_for_project: admissionLimits.runningPerProject,
    });
    if (!job) {
      return;
    }
    noteDetachedWorkerQueueProgress();
    try {
      await runQueuedAcpJob(job);
    } finally {
      noteDetachedWorkerQueueProgress();
    }
  }
}

function kickQueuedAcpJobsForThread({
  project_id,
  path,
  thread_id,
}: {
  project_id: string;
  path: string;
  thread_id: string;
}): void {
  const key = acpJobThreadKey({ project_id, path, thread_id });
  if (queuedAcpJobThreadRetryTimers.has(key)) return;
  const nextQueued = nextQueuedAcpJobForThread({
    project_id,
    path,
    thread_id,
  });
  if (!nextQueued || !detachedWorkerCanClaimQueuedJob(nextQueued)) return;
  if (pumpingAcpJobThreads.has(key)) {
    return;
  }
  pumpingAcpJobThreads.add(key);
  void pumpQueuedAcpJobsForThread({
    project_id,
    path,
    thread_id,
  })
    .catch((err) => {
      logger.warn("queued acp thread pump failed", {
        project_id,
        path,
        thread_id,
        err,
      });
    })
    .finally(() => {
      pumpingAcpJobThreads.delete(key);
      scheduleQueuedAcpJobThreadRetry({ project_id, path, thread_id });
    });
}

function scheduleQueuedAcpJobThreadRetry({
  project_id,
  path,
  thread_id,
}: {
  project_id: string;
  path: string;
  thread_id: string;
}): void {
  if (
    countQueuedAcpJobsForThread({ project_id, path, thread_id }) === 0 ||
    acpThreadHasRunningJob({ project_id, path, thread_id })
  ) {
    return;
  }
  const key = acpJobThreadKey({ project_id, path, thread_id });
  if (queuedAcpJobThreadRetryTimers.has(key)) return;
  const timer = setTimeout(() => {
    queuedAcpJobThreadRetryTimers.delete(key);
    kickQueuedAcpJobsForThread({ project_id, path, thread_id });
  }, ACP_QUEUE_ADMISSION_RETRY_MS);
  timer.unref?.();
  queuedAcpJobThreadRetryTimers.set(key, timer);
}

function cancelQueuedAcpJobThreadRetries(): void {
  for (const timer of queuedAcpJobThreadRetryTimers.values()) {
    clearTimeout(timer);
  }
  queuedAcpJobThreadRetryTimers.clear();
}

let delayedAcpQueueWakeTimer: ReturnType<typeof setTimeout> | undefined;
let delayedAcpQueueWakeAt: number | undefined;

function cancelDelayedAcpQueueWake(): void {
  if (delayedAcpQueueWakeTimer != null) {
    clearTimeout(delayedAcpQueueWakeTimer);
  }
  delayedAcpQueueWakeTimer = undefined;
  delayedAcpQueueWakeAt = undefined;
}

function scheduleNextDelayedAcpQueueWake(): void {
  if (liteUseDetachedAcpWorker()) return;
  const availableAt = nextQueuedAcpJobAvailability();
  if (availableAt == null) {
    cancelDelayedAcpQueueWake();
    return;
  }
  if (
    delayedAcpQueueWakeTimer != null &&
    delayedAcpQueueWakeAt != null &&
    delayedAcpQueueWakeAt <= availableAt
  ) {
    return;
  }
  cancelDelayedAcpQueueWake();
  delayedAcpQueueWakeAt = availableAt;
  delayedAcpQueueWakeTimer = setTimeout(
    () => {
      delayedAcpQueueWakeTimer = undefined;
      delayedAcpQueueWakeAt = undefined;
      kickAllQueuedAcpJobs();
      scheduleNextDelayedAcpQueueWake();
    },
    Math.max(0, availableAt - Date.now()),
  );
  delayedAcpQueueWakeTimer.unref?.();
}

function kickAllQueuedAcpJobs(): void {
  const seen = new Set<string>();
  for (const job of listQueuedAcpJobThreadKeys()) {
    const key = acpJobThreadKey(job);
    if (seen.has(key)) continue;
    seen.add(key);
    kickQueuedAcpJobsForThread(job);
  }
}

function resolveInterruptCandidateIds({
  project_id,
  path,
  thread_id,
}: {
  project_id?: string;
  path?: string;
  thread_id?: string;
}): string[] {
  const ids = new Set<string>();
  const projectId = `${project_id ?? ""}`.trim();
  const chatPath = `${path ?? ""}`.trim();
  const threadId = `${thread_id ?? ""}`.trim();
  if (threadId) {
    ids.add(threadId);
  }
  try {
    for (const row of listRunningAcpTurnLeases()) {
      if (projectId && row.project_id !== projectId) continue;
      if (chatPath && row.path !== chatPath) continue;
      if (
        threadId &&
        row.thread_id !== threadId &&
        `${row.session_id ?? ""}`.trim() !== threadId
      ) {
        continue;
      }
      const sessionId = `${row.session_id ?? ""}`.trim();
      if (sessionId) {
        ids.add(sessionId);
      }
      const runningThreadId = `${row.thread_id ?? ""}`.trim();
      if (runningThreadId) {
        ids.add(runningThreadId);
      }
    }
  } catch (err) {
    logger.debug("failed to resolve interrupt candidates from leases", {
      project_id: projectId,
      path: chatPath,
      thread_id: threadId,
      err,
    });
  }
  return [...ids];
}

function expectedInterruptCandidateIds({
  project_id,
  path,
  thread_id,
  expected_message_id,
  expected_session_id,
}: {
  project_id: string;
  path: string;
  thread_id: string;
  expected_message_id: string;
  expected_session_id?: string;
}): string[] {
  const chatThread = chatThreadOfTurn({
    project_id,
    path,
    thread_id,
    expected_message_id,
    expected_session_id,
  });
  if (!chatThread) return [];
  const matching = listRunningAcpTurnLeases().filter(
    (row) =>
      row.project_id === project_id &&
      row.path === path &&
      row.message_id === expected_message_id &&
      (row.thread_id === chatThread || row.session_id === thread_id) &&
      // (a turn that is just starting has none yet)
      (!expected_session_id ||
        !row.session_id ||
        row.session_id === expected_session_id),
  );
  return [
    ...new Set(
      matching.flatMap((row) =>
        [row.session_id, row.thread_id].filter((id): id is string => !!id),
      ),
    ),
  ];
}

/** The chat thread of the turn that a Stop names. The page's Interrupt gives the
 * agent's session id as its thread, but jobs are kept by chat thread. The turn
 * may have ended, or not have its session yet: then it is the one that its job
 * was sent with. If neither matches, the id stays as given. Undefined: the Stop
 * is for another session, so it mustn't do anything. */
function chatThreadOfTurn({
  project_id,
  path,
  thread_id,
  expected_message_id,
  expected_session_id,
}: {
  project_id: string;
  path: string;
  thread_id: string;
  expected_message_id: string;
  expected_session_id?: string;
}): string | undefined {
  const lease = getAcpTurnLeaseByMessageId({
    project_id,
    path,
    message_id: expected_message_id,
  });
  const found = getAcpJobByOpId(expected_message_id);
  const job =
    found?.project_id === project_id && found.path === path ? found : undefined;
  if (expected_session_id) {
    const session_id = lease?.session_id || job?.session_id;
    // Without a lease its session may not be known: a harness job takes the
    // thread's current one when it starts, not the one it was sent with. The
    // message names the turn, so in doubt the Stop counts.
    const known =
      !!lease ||
      (!!job && !!session_id && decodeAcpJobRequest(job).runtime === undefined);
    if (known && session_id !== expected_session_id) return;
  }
  const chatThread = lease?.thread_id || job?.thread_id;
  return chatThread &&
    (lease?.session_id === thread_id || job?.session_id === thread_id)
    ? chatThread
    : thread_id;
}

function resolveSteerCandidateIds({
  project_id,
  path,
  thread_id,
  session_id,
  chat,
}: {
  project_id?: string;
  path?: string;
  thread_id?: string;
  session_id?: string;
  chat?: AcpChatContext;
}): string[] {
  const ids = new Set<string>();
  for (const id of resolveInterruptCandidateIds({
    project_id,
    path,
    thread_id,
  })) {
    const trimmed = `${id ?? ""}`.trim();
    if (trimmed) {
      ids.add(trimmed);
    }
  }
  const sessionId = `${session_id ?? ""}`.trim();
  if (sessionId) {
    ids.add(sessionId);
  }
  const writer = findChatWriter({ threadId: thread_id, chat });
  writer?.getKnownThreadIds().forEach((id) => {
    const trimmed = `${id ?? ""}`.trim();
    if (trimmed) {
      ids.add(trimmed);
    }
  });
  return [...ids];
}

type AcpSteerAttemptResult = {
  state: "steered" | "pending" | "missing" | "not_steerable";
  threadId?: string;
};

// Guidance joins only a turn of its own context. A turn that started before
// a clear finishes in the old context, and guidance written after the clear
// (stamped with its generation, even if this hub has not synced it yet)
// belongs to the next, fresh turn.
function guidanceFitsTurn(
  writer:
    | Pick<
        ChatStreamWriter,
        "contextClearedSinceStart" | "turnContextGeneration"
      >
    | undefined,
  request: AcpRequest,
): boolean {
  if (!writer) return true;
  const stamped = request.chat?.context_generation;
  return (
    !writer.contextClearedSinceStart() &&
    (typeof stamped !== "string" || stamped === writer.turnContextGeneration())
  );
}

async function trySteerCandidateIds({
  projectId,
  threadId,
  chat,
  request,
  candidateIds,
  claimGuard,
  hostProjectRoot,
}: {
  projectId: string;
  threadId?: string;
  chat?: AcpChatContext;
  request: AcpSteerRequest;
  candidateIds?: string[];
  claimGuard?: () => boolean;
  hostProjectRoot?: string;
}): Promise<AcpSteerAttemptResult> {
  const ids = new Set<string>();
  const writer = findChatWriter({ threadId, chat });
  writer?.assertSteerPrincipal(request.account_id);
  assertRunningJobSteerPrincipal(request);
  // Rechecked before each delivery: the awaits below can span a clear.
  const sameContext = () => guidanceFitsTurn(writer, request);
  if (!sameContext()) return { state: "not_steerable" };
  for (const id of candidateIds ?? []) {
    const trimmed = `${id ?? ""}`.trim();
    if (trimmed) {
      ids.add(trimmed);
    }
  }
  if (threadId) {
    ids.add(threadId);
  }
  writer?.getKnownThreadIds().forEach((id) => {
    const trimmed = `${id ?? ""}`.trim();
    if (trimmed) {
      ids.add(trimmed);
    }
  });

  let firstError: unknown;
  let sawNotSteerable = false;
  // Harness agents (Claude) take pasted images as content blocks, exactly as
  // for a new turn; prepared once, only if a harness agent is asked.
  let harnessRequest:
    | Promise<Awaited<ReturnType<typeof materializeBlobs>>>
    | undefined;
  try {
    for (const id of ids) {
      // Cached writer/lease aliases can outlive an ACP reset. Only the current
      // native session may receive guidance, never another candidate's context.
      if (request.runtime && id !== request.session_id) continue;
      for (const agent of agentsForProject(projectId)) {
        if (typeof agent.steer !== "function") {
          continue;
        }
        try {
          // Authorized RPC guidance, and a sensor wake joining the turn,
          // inherit the actual live turn's funding, not next-turn
          // preferences. Keep the original for durable/queue fallback.
          const steerRequest =
            request.chat.agent_rpc_execution?.guidance === true ||
            request.chat.sensor_wake
              ? {
                  ...request,
                  config: {
                    ...request.config,
                    paymentSource: undefined,
                    credentialId: undefined,
                  },
                }
              : request;
          let deliveredRequest: Parameters<NonNullable<AcpAgent["steer"]>>[1] =
            steerRequest;
          if (
            harnessAgents.has(agent) &&
            extractBlobReferences(request.prompt).length
          ) {
            harnessRequest ??= materializeBlobs(
              request.prompt,
              projectId,
              hostProjectRoot
                ? projectBlobMaterializationRoots({
                    hostProjectRoot,
                    runtimeProjectRoot: DEFAULT_PROJECT_RUNTIME_HOME,
                  })
                : undefined,
              true,
            );
            const { prompt, image_attachments } = await harnessRequest;
            deliveredRequest = { ...steerRequest, prompt, image_attachments };
          }
          // Only on delivery: a queued fallback becomes a turn of its own,
          // with its own context.
          const timedPrompt = withAgentUserTime(
            deliveredRequest.prompt,
            request.account_id,
            request.chat.user_locale,
          );
          if (timedPrompt !== deliveredRequest.prompt)
            deliveredRequest = { ...deliveredRequest, prompt: timedPrompt };
          if (!sameContext()) return { state: "not_steerable" };
          // After the last await: a claim (or its lease) can end during any.
          if (claimGuard && !claimGuard())
            throw Object.assign(Error("durable ACP steer claim was lost"), {
              code: "steer_claim_lost",
            });
          const result = await agent.steer(id, deliveredRequest);
          if (result.state === "steered") {
            return {
              state: "steered",
              threadId: result.threadId ?? id,
            };
          }
          if (result.state === "not_steerable") {
            sawNotSteerable = true;
          }
        } catch (err) {
          const code = (err as { code?: string }).code;
          if (code === "principal_mismatch" || code === "steer_claim_lost")
            throw err;
          if (firstError === undefined) {
            firstError = err;
          }
          logger.warn("failed to steer codex session", {
            threadId: id,
            err,
          });
        }
      }
    }
  } finally {
    if (harnessRequest) {
      void harnessRequest.then(
        ({ cleanup }) => cleanup(),
        () => {},
      );
    }
  }

  if (sawNotSteerable) {
    return { state: "not_steerable" };
  }
  if (firstError !== undefined) {
    throw firstError;
  }
  return { state: "missing" };
}

function hasOtherWorkerRunningAcpTurn({
  project_id,
  path,
  thread_id,
  candidateIds,
}: {
  project_id: string;
  path: string;
  thread_id: string;
  candidateIds?: string[];
}): boolean {
  const ids = new Set<string>();
  const threadId = `${thread_id ?? ""}`.trim();
  if (threadId) {
    ids.add(threadId);
  }
  for (const id of candidateIds ?? []) {
    const trimmed = `${id ?? ""}`.trim();
    if (trimmed) {
      ids.add(trimmed);
    }
  }
  for (const row of listRunningAcpTurnLeases({
    exclude_owner_instance_id: ACP_INSTANCE_ID,
  })) {
    if (row.project_id !== project_id || row.path !== path) {
      continue;
    }
    const runningThreadId = `${row.thread_id ?? ""}`.trim();
    const sessionId = `${row.session_id ?? ""}`.trim();
    if (
      (runningThreadId && ids.has(runningThreadId)) ||
      (sessionId && ids.has(sessionId))
    ) {
      return true;
    }
  }
  return false;
}

async function tryInterruptCandidateIds({
  projectId,
  threadId,
  chat,
  candidateIds,
  notifyText = INTERRUPT_STATUS_TEXT,
  expectedMessageId,
}: {
  projectId: string;
  threadId?: string;
  chat?: AcpChatContext;
  candidateIds?: string[];
  notifyText?: string;
  expectedMessageId?: string;
}): Promise<false | "requested" | "interrupted"> {
  const writer = findChatWriter({ threadId, chat });
  const ids = new Set<string>();
  for (const id of candidateIds ?? []) {
    const trimmed = `${id ?? ""}`.trim();
    if (trimmed) ids.add(trimmed);
  }
  if (threadId && !expectedMessageId) {
    ids.add(threadId);
  }
  if (!expectedMessageId)
    writer?.getKnownThreadIds().forEach((id) => {
      const trimmed = `${id ?? ""}`.trim();
      if (trimmed) ids.add(trimmed);
    });

  for (const id of ids) {
    const result = await interruptCodexSession(
      id,
      projectId,
      expectedMessageId,
    );
    if (result) {
      if (!expectedMessageId) writer?.notifyInterruptRequested(notifyText);
      return result;
    }
  }
  return false;
}

function enqueueInterruptRequestForExecution({
  project_id,
  path,
  thread_id,
  chat,
  candidateIds,
  expectedMessageId,
  expectedSessionId,
}: {
  project_id: string;
  path: string;
  thread_id: string;
  chat?: AcpChatContext;
  candidateIds?: string[];
  expectedMessageId?: string;
  expectedSessionId?: string;
}): void {
  enqueueAcpInterrupt({
    project_id,
    path,
    thread_id,
    candidate_ids: candidateIds,
    chat,
    expected_message_id: expectedMessageId,
    expected_session_id: expectedSessionId,
  });
}

function enqueueSteerRequestForExecution({
  request,
  candidateIds,
  fallbackConfig,
}: {
  request: AcpSteerRequest;
  candidateIds?: string[];
  fallbackConfig?: AcpSteerRequest["config"];
}) {
  return enqueueAcpSteer({
    request,
    candidate_ids: candidateIds,
    fallback_config: fallbackConfig,
  });
}

async function repairOrphanedAcpInterrupt({
  project_id,
  path,
  thread_id,
  chat,
}: {
  project_id: string;
  path: string;
  thread_id?: string;
  chat?: AcpChatContext;
}): Promise<boolean> {
  if (!conatClient) return false;
  const turn = resolveInterruptedAcpTurnTarget({
    project_id,
    path,
    message_date: chat?.message_date,
    sender_id: chat?.sender_id,
    message_id: chat?.message_id,
    thread_id: thread_id || chat?.thread_id,
  });
  if (!(await turnNeedsInterruptedRepair({ client: conatClient, turn }))) {
    return false;
  }
  return await repairInterruptedAcpTurn({
    client: conatClient,
    turn,
    interruptedNotice: INTERRUPT_STATUS_TEXT,
    interruptedReasonId: "interrupt",
    recoveryReason: INTERRUPT_STATUS_TEXT,
  });
}

async function processPendingAcpInterruptsOnce(): Promise<void> {
  if (acpInterruptPollInFlight) return;
  acpInterruptPollInFlight = true;
  try {
    for (const row of listPendingAcpInterrupts()) {
      const ageMs = Date.now() - row.created_at;
      const chat = decodeAcpInterruptChat(row);
      const expectedMessageId = row.expected_message_id || undefined;
      const guardedIds = expectedMessageId
        ? expectedInterruptCandidateIds({
            project_id: row.project_id,
            path: row.path,
            thread_id: row.thread_id,
            expected_message_id: expectedMessageId,
            expected_session_id: row.expected_session_id || undefined,
          })
        : undefined;
      if (expectedMessageId && !guardedIds?.length) {
        markAcpInterruptError({
          id: row.id,
          error: "original turn is no longer active",
        });
        continue;
      }
      const handled = await tryInterruptCandidateIds({
        projectId: row.project_id,
        threadId: row.thread_id,
        chat,
        candidateIds: guardedIds ?? [
          ...decodeAcpInterruptCandidateIds(row),
          ...resolveInterruptCandidateIds({
            project_id: row.project_id,
            path: row.path,
            thread_id: row.thread_id,
          }),
        ],
        expectedMessageId,
      });
      if (handled === "requested") {
        // The worker retains the running job/lease until the prompt settles.
        markAcpInterruptHandled({ id: row.id });
      } else if (handled) {
        finalizeInterruptedAcpBackendState({
          turn: {
            project_id: row.project_id,
            path: row.path,
            message_date: chat?.message_date,
            sender_id: chat?.sender_id,
            message_id: chat?.message_id,
            thread_id: row.thread_id || chat?.thread_id,
          },
          recoveryReason: INTERRUPT_STATUS_TEXT,
          exactMessageId: !!expectedMessageId,
        });
        markAcpInterruptHandled({ id: row.id });
      } else if (
        !expectedMessageId &&
        (await repairOrphanedAcpInterrupt({
          project_id: row.project_id,
          path: row.path,
          thread_id: row.thread_id,
          chat,
        }))
      ) {
        markAcpInterruptHandled({ id: row.id });
      } else if (ageMs >= ACP_INTERRUPT_MAX_AGE_MS) {
        markAcpInterruptError({
          id: row.id,
          error: "unable to interrupt codex session",
        });
      }
    }
  } finally {
    acpInterruptPollInFlight = false;
  }
}

async function processPendingAcpSteersOnce(): Promise<void> {
  if (acpSteerPollInFlight) return;
  acpSteerPollInFlight = true;
  try {
    for (const row of listPendingAcpSteers()) {
      const claimToken = claimAcpSteer({ id: row.id });
      if (!claimToken) {
        continue;
      }
      let claimHeartbeatFailed = false;
      const claimHeartbeat = setInterval(() => {
        try {
          if (
            !heartbeatAcpSteerClaim({
              id: row.id,
              claim_token: claimToken,
            })
          ) {
            claimHeartbeatFailed = true;
          }
        } catch (err) {
          claimHeartbeatFailed = true;
          logger.warn("failed to heartbeat durable ACP steer claim", {
            id: row.id,
            project_id: row.project_id,
            path: row.path,
            err,
          });
        }
      }, 10_000);
      claimHeartbeat.unref?.();
      const request = decodeAcpSteerRequest(row);
      const ownsClaim = () =>
        !claimHeartbeatFailed &&
        ownsAcpSteerClaim({ id: row.id, claim_token: claimToken });
      try {
        if (!ownsClaim()) {
          throw new Error("durable ACP steer claim was lost");
        }
        const result = await attemptAcpSteerRequest(
          request,
          decodeAcpSteerCandidateIds(row),
          ownsClaim,
        );
        if (result.state === "steered") {
          markAcpSteerHandled({ id: row.id, claim_token: claimToken });
          continue;
        }
        if (!ownsClaim()) {
          throw new Error("durable ACP steer claim was lost");
        }
        if (result.state === "pending") {
          // Another worker owns the live turn. Release the claim so that owner
          // can atomically claim and deliver the same durable steer row.
          releaseAcpSteerClaim({ id: row.id, claim_token: claimToken });
          continue;
        }
        await fallbackAcpSteerToQueuedTurn(decodeAcpSteerFallbackRequest(row));
        markAcpSteerHandled({ id: row.id, claim_token: claimToken });
      } catch (err) {
        markAcpSteerError({
          id: row.id,
          claim_token: claimToken,
          error: `${(err as Error)?.message ?? err}`,
        });
      } finally {
        clearInterval(claimHeartbeat);
      }
    }
  } finally {
    acpSteerPollInFlight = false;
  }
}

function startAcpInterruptPoller(): void {
  if (acpInterruptPollerStarted) return;
  acpInterruptPollerStarted = true;
  const timer = setInterval(() => {
    void processPendingAcpInterruptsOnce().catch((err) => {
      logger.warn("ACP interrupt poll failed", err);
    });
  }, ACP_INTERRUPT_POLL_MS);
  timer.unref?.();
  void processPendingAcpInterruptsOnce().catch((err) => {
    logger.warn("ACP initial interrupt poll failed", err);
  });
}

function startAcpSteerPoller(): void {
  if (acpSteerPollerStarted) return;
  acpSteerPollerStarted = true;
  const timer = setInterval(() => {
    void processPendingAcpSteersOnce().catch((err) => {
      logger.warn("ACP steer poll failed", err);
    });
  }, ACP_STEER_POLL_MS);
  timer.unref?.();
  void processPendingAcpSteersOnce().catch((err) => {
    logger.warn("ACP initial steer poll failed", err);
  });
}

async function assertThreadRuntimeAtAdmission(
  request: AcpJobRequest,
): Promise<void> {
  if (!request.chat?.path || !request.chat.thread_id) return;
  if (!conatClient) throw Error("conat client must be initialized");
  await withChatSyncDB({
    client: conatClient,
    project_id: request.project_id,
    path: request.chat.path,
    fn: async (syncdb) => {
      const row = preferredThreadConfigRow(syncdb, request.chat!.thread_id!);
      const value: any = syncdbField(row, "agent_runtime");
      assertConfiguredHarnessRuntime(request, value?.toJS?.() ?? value);
    },
  });
}

async function enqueueChatAcpTurn({
  request,
  stream,
}: {
  request: AcpRequest;
  stream: (payload?: AcpStreamPayload | null) => Promise<void>;
}): Promise<void> {
  if (!conatClient) {
    throw new Error("conat client must be initialized");
  }
  // Every turn submitted here (a new message, or guidance that could not
  // steer a running turn) is new; only the worker creates recovery
  // continuations, and they bypass this function.
  request = withoutRecoveryLineage(request);
  await assertThreadRuntimeAtAdmission(request);
  request = await pinCodexCredentialAtAdmission(request);
  if (!request.chat) {
    throw new Error("chat metadata is required to enqueue an ACP turn");
  }
  throwIfAcpAdmissionDenied(
    admitAcpJobCreation(
      request,
      await resolveAcpAdmissionLimits(acpAdmissionContextFromRequest(request)),
      { supersedesQueuedRecoveries: true },
    ),
    "chat",
  );
  const projectId =
    `${request.chat.project_id ?? request.project_id ?? ""}`.trim();
  const chatPath = `${request.chat.path ?? ""}`.trim();
  const threadId = `${request.chat.thread_id ?? ""}`.trim();
  // Unanswered questions stay answerable when another turn starts (an
  // answer to a sibling question, a new message, a wake): people answer
  // them, or dismiss them, in their own time.
  const { job: row, canceled } = enqueueAcpJobCancelingQueuedRecoveries(
    request,
    {
      preferred_worker_id: preferredWorkerForRetainedSession(
        request.chat.project_id ?? request.project_id,
        request.session_id,
      ),
    },
  );
  // Turns cut off and waiting to resume that this message replaces: an agent
  // that sent one of them is told it will not continue.
  for (const superseded of canceled) reportSupersededRecovery(superseded);
  if (projectId && chatPath && threadId && canceled.length) {
    await clearCanceledRecoveryProjections({
      client: conatClient,
      project_id: projectId,
      path: chatPath,
      thread_id: threadId,
      canceled,
    });
  }
  const projectedState = await persistQueuedUserMessageProjection({
    client: conatClient,
    project_id: row.project_id,
    path: row.path,
    thread_id: row.thread_id,
    user_message_id: row.user_message_id,
    queued: row.state === "queued",
  });
  // A job that recovery ended at the requeue cap (already, for a retry with
  // the same message id, or while the projection was being written) is not
  // queued: say so, so that the client does not persist "queued" again.
  const current = getAcpJobByOpId(row.op_id) ?? row;
  if (endedAtRequeueCap(current)) {
    await stream({
      type: "error",
      error: current.error ?? "this turn was not restarted again",
    });
    await stream(null);
    return;
  }
  await stream({
    type: "status",
    state:
      row.state === "running" || projectedState === "running"
        ? "running"
        : "queued",
  });
  await stream(null);
  if (liteUseDetachedAcpWorker()) {
    await ensureDetachedWorkerRunning({ force: true });
  } else {
    kickAllQueuedAcpJobs();
  }
}

async function fallbackAcpSteerToQueuedTurn(
  request: AcpSteerRequest,
): Promise<AcpSteerResponse> {
  let state: AcpSteerResponse["state"] = "queued";
  let threadId: string | null | undefined;
  await enqueueChatAcpTurn({
    request,
    stream: async (payload?: AcpStreamPayload | null) => {
      // The turn was not queued (it was ended at its requeue cap): fail,
      // so that neither the client nor the background steer poller takes
      // it as queued.
      if (payload?.type === "error") {
        throw new Error(payload.error);
      }
      if (payload?.type !== "status") {
        return;
      }
      if (payload.state === "running") {
        state = "running";
      } else if (payload.state === "queued") {
        state = "queued";
      }
      threadId = payload.threadId ?? threadId;
    },
  });
  return {
    ok: true,
    state,
    threadId,
  };
}

async function handleAcpSteerRequest(
  request: AcpSteerRequest,
): Promise<AcpSteerResponse> {
  if (request.runtime) {
    await assertThreadRuntimeAtAdmission(request);
    request = { ...request, ...(await pinCodexCredentialAtAdmission(request)) };
  }
  const result = await attemptAcpSteerRequest(request);
  if (result.state === "steered") {
    const threadId = `${request.chat?.thread_id ?? ""}`.trim();
    return {
      ok: true,
      state: "steered",
      threadId: result.threadId ?? threadId,
    };
  }
  if (result.state === "pending") {
    const threadId = `${request.chat?.thread_id ?? ""}`.trim();
    return {
      ok: true,
      state: "steered",
      // Handed to the worker running the turn: it may still run as a turn
      // of its own.
      pending: true,
      threadId: result.threadId ?? threadId,
    };
  }
  if (result.state === "not_steerable") {
    return await fallbackAcpSteerToQueuedTurn(request);
  }
  return await fallbackAcpSteerToQueuedTurn(request);
}

function publicAttentionRecord(
  record: NonNullable<ReturnType<typeof getAcpAttention>>,
) {
  const {
    chat: _chat,
    response: _response,
    response_id: _responseId,
    response_credential_id: _responseCredentialId,
    response_declined: _responseDeclined,
    dispatch_as_async: _dispatchAsAsync,
    ...publicRecord
  } = record;
  return publicRecord;
}

// The account's own saved answer, so a reloaded card can show (and the person
// can copy or resend) what they wrote. Only for "list", which is scoped to the
// authenticated account; other public records reach every chat viewer.
export function ownAttentionRecord(
  record: NonNullable<ReturnType<typeof getAcpAttention>>,
  account_id: string,
) {
  const publicRecord = publicAttentionRecord(record);
  if (
    record.account_id !== account_id ||
    record.response_submitted_at == null ||
    (record.response == null && !record.response_declined)
  )
    return publicRecord;
  return {
    ...publicRecord,
    own_response: {
      answers: record.response_declined ? {} : (record.response ?? {}),
      ...(record.response_declined ? { declined: true } : {}),
    },
  };
}

function formatAttentionAnswer(
  record: NonNullable<ReturnType<typeof getAcpAttention>>,
): string {
  const label = record.chat.sender_id === "acp-harness" ? "agent" : "Codex";
  if (record.response_declined) {
    return `I declined to answer the earlier ${label} question.`;
  }
  const lines = [`Answer to the earlier ${label} question:`];
  for (const question of record.questions) {
    const answers = record.response?.[question.id] ?? [];
    lines.push(`\n${question.header}: ${answers.join(", ")}`);
  }
  return lines.join("\n");
}

async function persistAttentionResponseProjection(
  submitted: AcpAttentionStoredRecord,
): Promise<void> {
  if (!submitted.response_id || submitted.response_submitted_at == null) return;
  if (!conatClient) throw new Error("conat client must be initialized");
  await withChatSyncDB({
    client: conatClient,
    project_id: submitted.project_id,
    path: submitted.path,
    fn: async (syncdb) => {
      // The runtime can acknowledge while the submit RPC is opening the chat.
      const record = getAcpAttention(submitted.attention_id) ?? submitted;
      const existing = findChatRowByMessageId(
        syncdb,
        attentionResponseMessageId(record),
      );
      const ownerDate = record.message_date ?? record.chat.message_date;
      const owner = ownerDate
        ? syncdb.get_one({ event: "chat", date: new Date(ownerDate) })
        : undefined;
      const projection = buildAttentionResponseProjection(
        record,
        record.chat.message_id ?? syncdbField<string>(owner, "message_id"),
      );
      if (!projection) return;
      if (existing) {
        // Preserve edits and any async continuation/queue state on this same row.
        syncdb.set({
          event: "chat",
          date: syncdbField(existing, "date"),
          sender_id: syncdbField(existing, "sender_id"),
          message_id: syncdbField(existing, "message_id"),
          thread_id: syncdbField(existing, "thread_id"),
          acp_attention_response: projection.acp_attention_response,
          ...(projection.acp_guidance_delivered_at_ms != null
            ? {
                acp_guidance_delivered_at_ms:
                  projection.acp_guidance_delivered_at_ms,
              }
            : {}),
        });
      } else {
        syncdb.set(projection);
      }
      syncdb.commit();
      await syncdb.save();
    },
  });
}

function asyncAttentionNotificationMetadata(
  record: AcpAttentionStoredRecord,
): Pick<
  AcpChatContext,
  "notify_on_turn_finish" | "completion_notification_enabled"
> {
  return {
    notify_on_turn_finish: record.chat.notify_on_turn_finish,
    completion_notification_enabled:
      record.chat.completion_notification_enabled,
  };
}

async function deliverAsyncAttentionAnswer(
  record: NonNullable<ReturnType<typeof getAcpAttention>>,
  { retryFailed = false }: { retryFailed?: boolean } = {},
): Promise<
  AcpSteerResponse | { ok: true; state: "pending"; threadId: string }
> {
  if (!conatClient) throw new Error("conat client must be initialized");
  const responseIdentity = `${record.attention_id}:${record.response_id ?? "response"}`;
  const responseSubmittedAt =
    record.response_submitted_at ?? record.updated_at ?? Date.now();
  const userDate = new Date(responseSubmittedAt);
  const assistantDate = new Date(userDate.valueOf() + 1);
  const userMessageId = attentionResponseMessageId(record);
  const assistantMessageId = uuidsha1(
    `acp-attention-assistant:${responseIdentity}`,
  );
  const content = formatAttentionAnswer(record);
  let config: any = {};
  let harnessExecution:
    | Pick<AcpSteerRequest, "runtime" | "harness_credential" | "session_id">
    | undefined;
  const senderId = record.account_id;
  let assistantSenderId = DEFAULT_AGENT_CHAT_SENDER_ID;
  let alreadyDelivered = false;
  let context: ThreadContext = { generation: "", clearedAtMs: -Infinity };
  let storedSession = true;
  await withChatSyncDB({
    client: conatClient,
    project_id: record.project_id,
    path: record.path,
    fn: async (syncdb) => {
      const threadConfig = preferredThreadConfigRow(syncdb, record.thread_id);
      context = hubThreadContext(syncdb, record.thread_id);
      storedSession = storedSessionInContext(threadConfig, context);
      const runtime: any = syncdbField(threadConfig, "agent_runtime");
      if (runtime != null || record.chat.sender_id === "acp-harness") {
        const sourceJob =
          record.chat.parent_message_id &&
          getAcpJob({
            project_id: record.project_id,
            path: record.path,
            user_message_id: record.chat.parent_message_id,
          });
        const source = sourceJob && decodeAcpJobRequest(sourceJob);
        if (
          runtime == null ||
          !source ||
          !source.runtime ||
          source.account_id !== record.account_id ||
          source.chat?.thread_id !== record.thread_id
        )
          throw Error(
            "The question's execution configuration is unavailable; send your answer in the agent conversation.",
          );
        assertAnswerHarnessProfile(source, runtime?.toJS?.() ?? runtime);
        // Admission can precede session creation. New questions carry the
        // actual native ID; old records are usable only with an admitted ID.
        const questionSessionId =
          record.chat.harness_session_id || source.session_id;
        if (!questionSessionId)
          throw Error(
            "The question's ACP context is unavailable; send your answer in the agent conversation.",
          );
        const session = queuedAgentSession(
          { ...source, session_id: questionSessionId },
          {
            ...source,
            session_id: syncdbField<string>(threadConfig, "agent_session_id"),
          },
        );
        harnessExecution = {
          // The question's harness profile (checked above) with the thread's
          // current model and effort, which the answer's turn then uses.
          runtime: parseAcpHarnessRuntime(runtime?.toJS?.() ?? runtime),
          harness_credential: source.harness_credential,
          session_id: session.session_id,
        };
      }
      config = syncdbField(threadConfig, "acp_config") ?? {};
      if (typeof config?.toJS === "function") {
        config = config.toJS();
      }
      // The account's payment selection picks the subscription, not shared
      // thread config.
      config = sharedCodexThreadConfig(config);
      // A session an old-context turn saved after the latest clear is not this
      // context's: the generation keys a fresh one.
      if (!storedSession) config = { ...config, sessionId: undefined };
      assistantSenderId = harnessExecution
        ? "acp-harness"
        : resolveAgentChatSenderId(
            syncdbField<string>(threadConfig, "agent_model") ?? config.model,
          );
      const existingAnswer = findChatRowByMessageId(syncdb, userMessageId);
      if (existingAnswer) {
        alreadyDelivered =
          Number(syncdbField(existingAnswer, "acp_guidance_delivered_at_ms")) >
          0;
        if (
          !alreadyDelivered &&
          syncdbField(existingAnswer, "post_only") === true
        ) {
          // A continued sync answer is now dispatchable, not transcript-only.
          // Keep its identity and history so queued/cancel/retry controls apply.
          syncdb.set({
            event: "chat",
            date: syncdbField(existingAnswer, "date"),
            sender_id: syncdbField(existingAnswer, "sender_id"),
            message_id: syncdbField(existingAnswer, "message_id"),
            thread_id: syncdbField(existingAnswer, "thread_id"),
            post_only: false,
          });
          syncdb.commit();
          await syncdb.save();
        }
        return;
      }
      const parentMessageId = latestThreadMessageIdInSyncDB({
        syncdb,
        threadId: record.thread_id,
      });
      syncdb.set({
        ...buildChatMessage({
          sender_id: senderId,
          date: userDate,
          prevHistory: [],
          content: formatAttentionResponseTranscript(record),
          historyEntryDate: userDate.toISOString(),
          generating: false,
          message_id: userMessageId,
          thread_id: record.thread_id,
          parent_message_id: parentMessageId,
        }),
        acp_attention_response: attentionResponseMetadata(record),
      });
      syncdb.commit();
      await syncdb.save();
      await saveChatFileToDiskBestEffort({
        syncdb,
        reason: "attention-answer",
        project_id: record.project_id,
        path: record.path,
      });
    },
  });
  if (alreadyDelivered) {
    return { ok: true, state: "steered", threadId: record.thread_id };
  }
  // Match normal sends: the subscription selector is private browser state,
  // not shared thread configuration. Keep it durable for deferred dispatch.
  // New-turn admission still resolves and authorizes this ID for the owner.
  if (
    !harnessExecution &&
    config.paymentSource === "subscription" &&
    record.response_credential_id
  ) {
    config = {
      ...config,
      paymentSource: "subscription-credential",
      credentialId: record.response_credential_id,
    };
  }
  const fallbackConfig = config;
  const activeJob = listRunningAcpJobs().find(
    (job) =>
      job.project_id === record.project_id &&
      job.path === record.path &&
      job.thread_id === record.thread_id &&
      job.account_id === record.account_id,
  );
  const activeRequest = activeJob ? decodeAcpJobRequest(activeJob) : undefined;
  if (activeRequest) {
    // An answer is guidance, not a request to change the active turn's funding.
    // Thread preferences are for the next turn and lack its admission-time pin.
    const activeConfig = activeRequest.config;
    config = {
      ...config,
      paymentSource: activeConfig?.paymentSource,
      credentialId: activeConfig?.credentialId,
    };
  }
  const request: AcpSteerRequest = {
    project_id: record.project_id,
    account_id: record.account_id,
    prompt: content,
    session_id:
      normalizeCodexSessionId(config?.sessionId) ??
      (context.generation || record.thread_id),
    config: harnessExecution ? undefined : config,
    ...harnessExecution,
    chat: {
      project_id: record.project_id,
      path: record.path,
      sender_id: assistantSenderId,
      send_mode: "immediate",
      ...contextStamp(context),
      user_message_date: userDate.toISOString(),
      user_message_content: content,
      message_date: assistantDate.toISOString(),
      thread_id: record.thread_id,
      message_id: assistantMessageId,
      parent_message_id: userMessageId,
      ...asyncAttentionNotificationMetadata(record),
    },
  };
  const existingJob = getAcpJob({
    project_id: record.project_id,
    path: record.path,
    user_message_id: userMessageId,
  });
  if (existingJob) {
    return {
      ok: true,
      state: existingJob.state === "running" ? "running" : "queued",
      threadId: record.thread_id,
    };
  }
  const existingSteer = getAcpSteer({
    project_id: record.project_id,
    path: record.path,
    user_message_id: userMessageId,
  });
  if (existingSteer?.state === "handled") {
    return { ok: true, state: "steered", threadId: record.thread_id };
  }
  if (existingSteer?.state === "error" && !retryFailed) {
    throw new Error(existingSteer.error ?? "queued Codex guidance failed");
  }
  enqueueSteerRequestForExecution({
    request,
    fallbackConfig: harnessExecution ? undefined : fallbackConfig,
  });
  if (liteUseDetachedAcpWorker()) {
    try {
      await ensureDetachedWorkerRunning({ force: true });
    } catch (err) {
      logger.debug("failed waking detached ACP worker for attention answer", {
        project_id: record.project_id,
        path: record.path,
        thread_id: record.thread_id,
        err,
      });
    }
  }
  // The unique durable steer row serializes delivery before any worker calls
  // the non-idempotent agent.steer method. Try once here for low latency; a
  // detached owner will otherwise pick it up on the 250ms poller.
  await processPendingAcpSteersOnce();
  const queuedJob = getAcpJob({
    project_id: record.project_id,
    path: record.path,
    user_message_id: userMessageId,
  });
  if (queuedJob) {
    return {
      ok: true,
      state: queuedJob.state === "running" ? "running" : "queued",
      threadId: record.thread_id,
    };
  }
  const queuedSteer = getAcpSteer({
    project_id: record.project_id,
    path: record.path,
    user_message_id: userMessageId,
  });
  if (queuedSteer?.state === "handled") {
    return { ok: true, state: "steered", threadId: record.thread_id };
  }
  if (queuedSteer?.state === "error") {
    throw new Error(queuedSteer.error ?? "queued Codex guidance failed");
  }
  return { ok: true, state: "pending", threadId: record.thread_id };
}

async function dispatchClaimedAsyncAttentionResponse(
  record: AcpAttentionStoredRecord,
): Promise<AcpAttentionResponse> {
  try {
    const delivery = await deliverAsyncAttentionAnswer(record);
    if (delivery.state === "pending") {
      const deferred = deferAcpAttentionResponseDispatch({
        attention_id: record.attention_id,
        response_id: record.response_id!,
      });
      return {
        ok: true,
        state: "pending",
        record: deferred ? publicAttentionRecord(deferred) : undefined,
      };
    }
    const label = record.chat.sender_id === "acp-harness" ? "agent" : "Codex";
    const resolved = resolveAcpAttention({
      attention_id: record.attention_id,
      state: record.response_declined ? "declined" : "answered",
      reason:
        delivery.state === "steered"
          ? `Answer submitted as guidance to the active ${label} turn`
          : `Answer queued as a new ${label} message`,
    });
    if (resolved && conatClient) {
      void publishStoredAttentionNoticeBestEffort({
        client: conatClient,
        record: resolved,
      });
    }
    return resolved
      ? {
          ok: true,
          state: resolved.state,
          record: publicAttentionRecord(resolved),
        }
      : { ok: false, state: "missing" };
  } catch (err) {
    const stale = resolveAcpAttention({
      attention_id: record.attention_id,
      state: "stale",
      reason: `Unable to deliver the answer: ${(err as Error)?.message ?? err}`,
    });
    if (stale && conatClient) {
      void publishStoredAttentionNoticeBestEffort({
        client: conatClient,
        record: stale,
      });
    }
    return {
      ok: false,
      state: stale?.state ?? "stale",
      record: stale ? publicAttentionRecord(stale) : undefined,
      error: stale?.resolution_reason,
    };
  }
}

async function continueStaleAttentionAnswer(
  request: Extract<AcpAttentionRequest, { action: "continue" }>,
): Promise<AcpAttentionResponse> {
  const current = getAcpAttention(request.attention_id);
  if (
    !current ||
    current.account_id !== request.account_id ||
    current.project_id !== request.project_id
  ) {
    return { ok: false, state: "missing" };
  }
  if (
    !["codex_sync_question", "codex_async_question"].includes(
      current.source_kind,
    ) ||
    current.state !== "stale" ||
    !current.response_id
  ) {
    return {
      ok: false,
      state: current.state,
      record: publicAttentionRecord(current),
      error: "This response cannot be continued.",
    };
  }
  const claimed = claimStaleAcpAttentionContinue({
    codex_credential_id: request.codex_credential_id,
    attention_id: request.attention_id,
    account_id: request.account_id,
    project_id: request.project_id,
  });
  if (!claimed) {
    const latest = getAcpAttention(request.attention_id);
    return {
      ok: latest?.state === "answered",
      state: latest?.state ?? "missing",
      record: latest ? publicAttentionRecord(latest) : undefined,
    };
  }
  try {
    const delivery = await deliverAsyncAttentionAnswer(claimed, {
      retryFailed: true,
    });
    if (delivery.state === "pending") {
      const deferred = deferAcpAttentionResponseDispatch({
        attention_id: request.attention_id,
        response_id: claimed.response_id!,
      });
      return {
        ok: true,
        state: "pending",
        record: deferred ? publicAttentionRecord(deferred) : undefined,
      };
    }
    const resolved = resolveAcpAttention({
      attention_id: request.attention_id,
      state: "answered",
      reason:
        delivery.state === "steered"
          ? "Stored answer submitted as guidance to the active Codex turn"
          : "Stored answer continued as a new Codex message",
    });
    if (resolved && conatClient) {
      void publishStoredAttentionNoticeBestEffort({
        client: conatClient,
        record: resolved,
      });
    }
    return {
      ok: true,
      state: resolved?.state ?? "answered",
      record: resolved ? publicAttentionRecord(resolved) : undefined,
    };
  } catch (err) {
    const stale = resolveAcpAttention({
      attention_id: request.attention_id,
      state: "stale",
      reason: `Unable to continue the answer: ${(err as Error)?.message ?? err}`,
    });
    if (stale && conatClient) {
      void publishStoredAttentionNoticeBestEffort({
        client: conatClient,
        record: stale,
      });
    }
    return {
      ok: false,
      state: stale?.state ?? "stale",
      record: stale ? publicAttentionRecord(stale) : undefined,
      error: stale?.resolution_reason,
    };
  }
}

async function handleAcpAttentionRequest(
  request: AcpAttentionRequest,
): Promise<AcpAttentionResponse> {
  switch (request.action) {
    case "list": {
      const records = listAcpAttention({
        account_id: request.account_id,
        project_id: request.project_id,
        path: request.path,
        thread_id: request.thread_id,
        state: request.state,
      });
      if (conatClient) {
        await Promise.all(
          records.map(async (record) => {
            try {
              await reconcileCodexAction({ client: conatClient!, record });
              if (record.source_kind === "codex_sync_question") {
                await persistAttentionResponseProjection(record);
              }
            } catch (err) {
              logger.debug("failed to reconcile Codex action while listing", {
                attention_id: record.attention_id,
                err,
              });
            }
          }),
        );
      }
      return {
        ok: true,
        records: listAcpAttention({
          account_id: request.account_id,
          project_id: request.project_id,
          path: request.path,
          thread_id: request.thread_id,
          state: request.state,
        }).map((record) => ownAttentionRecord(record, request.account_id)),
      };
    }
    case "register_action": {
      if (!conatClient) throw new Error("conat client must be initialized");
      if (request.action_kind !== "fresh_auth") {
        throw new Error("unsupported Codex action kind");
      }
      const stored = await createCodexFreshAuthAttention({
        client: conatClient,
        account_id: request.account_id,
        project_id: request.project_id,
        path: request.path,
        thread_id: request.thread_id,
        turn_id: request.turn_id,
        message_date: request.message_date,
        challenge_id: request.action_reference,
      });
      const record = publicAttentionRecord(stored);
      findChatWriter({
        threadId: stored.thread_id,
        chat: stored.chat,
      })?.addLocalEvent({ type: "attention", request: record });
      void publishStoredAttentionNoticeBestEffort({
        client: conatClient,
        record: stored,
      });
      return { ok: true, state: record.state, record };
    }
    case "execute_action": {
      if (!conatClient) throw new Error("conat client must be initialized");
      const current = getAcpAttention(request.attention_id);
      if (
        !current ||
        current.account_id !== request.account_id ||
        current.project_id !== request.project_id
      ) {
        return { ok: false, state: "missing" };
      }
      const record = await reconcileCodexAction({
        client: conatClient,
        record: current,
      });
      return {
        ok: true,
        state: record.state,
        record: publicAttentionRecord(record),
      };
    }
    case "seen": {
      const record = updateAcpAttentionDelivery({
        attention_id: request.attention_id,
        account_id: request.account_id,
        project_id: request.project_id,
        seen_at: Date.now(),
      });
      return record
        ? {
            ok: true,
            state: record.state,
            record: publicAttentionRecord(record),
          }
        : { ok: false, state: "missing" };
    }
    case "acknowledge": {
      const record = updateAcpAttentionDelivery({
        attention_id: request.attention_id,
        account_id: request.account_id,
        project_id: request.project_id,
        acknowledged_at: Date.now(),
      });
      if (record && conatClient) {
        void publishStoredAttentionNoticeBestEffort({
          client: conatClient,
          record,
        });
      }
      return record
        ? {
            ok: true,
            state: record.state,
            record: publicAttentionRecord(record),
          }
        : { ok: false, state: "missing" };
    }
    case "snooze": {
      if (
        !Number.isFinite(request.snoozed_until) ||
        request.snoozed_until <= Date.now() ||
        request.snoozed_until > Date.now() + 24 * 60 * 60 * 1000
      ) {
        throw new Error("snoozed_until is outside the allowed range");
      }
      const record = updateAcpAttentionDelivery({
        attention_id: request.attention_id,
        account_id: request.account_id,
        project_id: request.project_id,
        snoozed_until: request.snoozed_until,
      });
      if (record && conatClient) {
        void publishStoredAttentionNoticeBestEffort({
          client: conatClient,
          record,
        });
      }
      return record
        ? {
            ok: true,
            state: record.state,
            record: publicAttentionRecord(record),
          }
        : { ok: false, state: "missing" };
    }
    case "dismiss": {
      const record = dismissAcpAsyncAttention({
        attention_id: request.attention_id,
        account_id: request.account_id,
        project_id: request.project_id,
      });
      if (!record) return { ok: false, state: "missing" };
      if (record.state === "canceled" && conatClient) {
        void publishStoredAttentionNoticeBestEffort({
          client: conatClient,
          record,
        });
      }
      // Answered meanwhile (or not an async question): nothing dismissed.
      return {
        ok: record.state === "canceled",
        state: record.state,
        record: publicAttentionRecord(record),
      };
    }
    case "continue":
      return await continueStaleAttentionAnswer(request);
    case "respond": {
      const current = getAcpAttention(request.attention_id);
      if (
        !current ||
        current.account_id !== request.account_id ||
        current.project_id !== request.project_id
      ) {
        return { ok: false, state: "missing" };
      }
      const normalized = validateAttentionAnswers({
        questions: current.questions,
        answers: request.answers,
        decline: request.decline,
      });
      const answers = Object.fromEntries(
        Object.entries(normalized).map(([id, value]) => [id, value.answers]),
      );
      // @agents in what the person wrote (not the agent's own option labels)
      // are checked as in their own message: each must name an available
      // agent, checked under this account. A retry of a stored response is
      // not checked again: it was accepted, and nothing new is stored.
      const custom = current.questions.flatMap((question) => {
        const labels = new Set(
          (question.options ?? []).map(({ label }) => label),
        );
        return (answers[question.id] ?? []).filter(
          (answer) => !labels.has(answer),
        );
      });
      if (!request.decline && !current.response_id && custom.length > 0) {
        try {
          await resolveHumanAgentMentions(
            custom.join("\n"),
            { account_id: request.account_id, project_id: request.project_id },
            hubApi.agent,
          );
        } catch (err) {
          return {
            ok: false,
            state: current.state,
            error: `${(err as Error)?.message ?? err}. Your answer was not sent.`,
          };
        }
      }
      const submitted = submitAcpAttentionResponse({
        codex_credential_id: request.codex_credential_id,
        attention_id: request.attention_id,
        account_id: request.account_id,
        project_id: request.project_id,
        response_id: request.response_id,
        answers,
        decline: request.decline,
        allow_stale_sync: current.state === "stale",
      });
      if (!submitted.record) {
        return { ok: false, state: submitted.state };
      }
      if (
        current.source_kind !== "codex_async_question" &&
        !(
          current.source_kind === "codex_sync_question" &&
          current.state === "stale"
        )
      ) {
        try {
          await persistAttentionResponseProjection(submitted.record);
        } catch (err) {
          logger.warn("failed to project saved Codex question response", {
            attention_id: current.attention_id,
            err,
          });
          return {
            ok: false,
            state: submitted.state,
            record: publicAttentionRecord(submitted.record),
            error:
              "Response saved, but chat history could not be updated. Please retry.",
          };
        }
        return {
          ok: true,
          state: submitted.state,
          record: publicAttentionRecord(submitted.record),
        };
      }
      if (
        submitted.state === "already_submitted" ||
        !claimAcpAttentionResponseDispatch({
          attention_id: request.attention_id,
          response_id: request.response_id,
        })
      ) {
        return {
          ok: submitted.record.state === "answered",
          state: submitted.record.state,
          record: publicAttentionRecord(submitted.record),
        };
      }
      return await dispatchClaimedAsyncAttentionResponse(submitted.record);
    }
  }
}

const CODEX_ACTION_RECONCILE_MS = 10_000;
let codexActionReconcileTimer: NodeJS.Timeout | undefined;
let codexActionReconcileRunning = false;

async function reconcilePendingCodexActions(
  client: ConatClient,
): Promise<void> {
  if (codexActionReconcileRunning) return;
  codexActionReconcileRunning = true;
  try {
    for (const record of listPendingAcpAttentionResponseDispatches()) {
      if (
        !record.response_id ||
        !claimAcpAttentionResponseDispatch({
          attention_id: record.attention_id,
          response_id: record.response_id,
        })
      ) {
        continue;
      }
      const result = await dispatchClaimedAsyncAttentionResponse(record);
      if (!result.ok) {
        logger.debug("failed to reconcile a submitted Codex answer", {
          attention_id: record.attention_id,
          state: result.state,
          error: result.error,
        });
      }
    }
    for (const record of listPendingAcpActions()) {
      try {
        await reconcileCodexAction({ client, record });
      } catch (err) {
        logger.debug("failed to reconcile pending Codex action", {
          attention_id: record.attention_id,
          err,
        });
      }
    }
  } finally {
    codexActionReconcileRunning = false;
  }
}

function startCodexActionReconcilePoller(client: ConatClient): void {
  if (codexActionReconcileTimer != null) return;
  void reconcilePendingCodexActions(client);
  let ticks = 0;
  codexActionReconcileTimer = setInterval(() => {
    void reconcilePendingCodexActions(client);
    // Held sign-in turns whose account signed in again (about once a minute).
    if (ticks % 6 === 3)
      void releaseRenewedSignInHolds().catch((err) =>
        logger.debug("sign-in hold release failed", { err: `${err}` }),
      );
    // Agent messages slow to confirm: their turn, once found (every 30 s).
    if (ticks % 3 === 1)
      void reconcileSlowAgentRpcReceiptsOnce({
        withChat: (project_id, path, fn) =>
          withChatSyncDB({ client, project_id, path, fn: fn as any }),
        turnState: agentRpcTurnState,
      }).catch((err) =>
        logger.debug("slow receipt reconcile failed", { err: `${err}` }),
      );
    // What each agent here is doing, for its peers and lists.
    void sweepAgentStatus().catch((err) =>
      logger.debug("agent status sweep failed", { err: `${err}` }),
    );
    // Delivery reports the hub could not take yet (about once a minute).
    if (++ticks % 6 === 0)
      void drainAgentRpcReports(hubApi.agent).catch((err) =>
        logger.debug("delivery report drain failed", { err: `${err}` }),
      );
  }, CODEX_ACTION_RECONCILE_MS);
  codexActionReconcileTimer.unref?.();
}

function assertRunningJobSteerPrincipal(request: AcpSteerRequest): void {
  const chat = request.chat;
  for (const job of listRunningAcpJobs()) {
    if (
      job.project_id === request.project_id &&
      job.path === chat.path &&
      job.thread_id === chat.thread_id
    ) {
      assertSameTurnPrincipal(job.account_id, request.account_id);
    }
  }
  findChatWriter({ threadId: chat.thread_id, chat })?.assertSteerPrincipal(
    request.account_id,
  );
}

async function attemptAcpSteerRequest(
  request: AcpSteerRequest,
  extraCandidateIds: string[] = [],
  claimGuard?: () => boolean,
): Promise<AcpSteerAttemptResult> {
  if (!request.chat?.sensor_wake)
    return await steerAcpRequest(request, extraCandidateIds, claimGuard);
  // A wake joins only a turn its approver runs (and so funds); a turn
  // another collaborator started gets it as a turn of its own instead.
  const otherPrincipal = (err: unknown) =>
    (err as { code?: string })?.code === "principal_mismatch";
  try {
    assertRunningJobSteerPrincipal(request);
  } catch (err) {
    if (otherPrincipal(err)) return { state: "not_steerable" };
    throw err;
  }
  // Handed off already (a retry of a new request; the durable steer's own
  // processing passes its claim guard): the worker running the turn, or the
  // fallback turn its handling queued, owns the permit. Claiming it here,
  // even briefly, could make that turn find it claimed and fail.
  const handedOff = claimGuard
    ? undefined
    : getAcpSteer({
        project_id: request.chat.project_id ?? request.project_id,
        path: request.chat.path,
        user_message_id: `${request.chat.parent_message_id ?? ""}`,
      });
  if (handedOff && handedOff.state !== "error")
    return {
      state: "pending",
      threadId: `${request.chat.thread_id ?? ""}` || undefined,
    };
  // A sensor wake's permit is one-time. Claim it (every check, atomically:
  // only one attempt can, and a revocation committed before leaves nothing
  // to claim) before injecting; consume the claim once it was injected, and
  // release it if it was not, so its own turn can consume it instead.
  // Its lease, from before the hub records the claim: no attempt to inject
  // it begins after this (approving the sensor again stops counting the
  // claim against later wakes once it ends).
  const leaseEnds = Date.now() + SENSOR_WAKE_CLAIM_LEASE_MS;
  await authorizeAgentDeliveryExecution(request, hubApi.agent, {
    phase: "claim",
  });
  let deliveryTried = false;
  // Checked immediately before each steer, after every await.
  const leaseGuard = () => {
    if (Date.now() >= leaseEnds) throw new SensorWakeClaimExpired();
    const owned = !claimGuard || claimGuard();
    if (owned) deliveryTried = true;
    return owned;
  };
  // Released only when it certainly was not injected. A throw may come
  // after the guidance reached the runtime (a lost acknowledgement): then
  // the claim stays, so the wake is never run twice (at most once, as for a
  // claim whose consume failed).
  let injected = false;
  let notInjected = false;
  let released = false;
  const release = async () => {
    released = true;
    await authorizeAgentDeliveryExecution(request, hubApi.agent, {
      phase: "release",
    }).catch((err) =>
      logger.warn("sensor wake claim not released", {
        run_id: request.chat?.sensor_wake?.run_id,
        err: `${err}`,
      }),
    );
  };
  try {
    const result = await steerAcpRequest(
      request,
      extraCandidateIds,
      leaseGuard,
      // Handing the wake to the worker running the turn: release the claim
      // first, so that worker (which claims it itself) never finds it held.
      { authorized: true, beforeHandoff: release },
    ).catch((err) => {
      if (otherPrincipal(err)) return { state: "not_steerable" as const };
      // The lease ended before any attempt to inject it: it certainly was
      // not, so it is released for its own turn.
      if (err instanceof SensorWakeClaimExpired && !deliveryTried)
        return { state: "not_steerable" as const };
      // Any other failure before a steer started (a durable claim lost, say)
      // certainly did not inject it either: released, never left claimed.
      if (!deliveryTried) notInjected = true;
      throw err;
    });
    // Only an injection by this attempt: a handed-off wake (pending) is the
    // other worker's to claim and consume, even if it was handled already.
    injected = result.state === "steered" && !released;
    // Not here: not steerable, no running turn, another principal, or
    // handed to the worker running the turn.
    notInjected = !injected;
    return result;
  } finally {
    if (injected) await consumeSensorWakeClaim(request);
    else if (notInjected && !released) await release();
  }
}

class SensorWakeClaimExpired extends Error {
  code = "steer_claim_lost";
  constructor() {
    super("sensor wake claim lease ended before it was delivered");
  }
}

// Injected: the claim must become consumed. Retried; if it still fails, the
// claim stays (never claimed or run again: no second delivery). It holds the
// sensor's later wakes back for ten minutes, and makes them turns of their
// own rather than guidance until the sensor is approved again.
async function consumeSensorWakeClaim(request: AcpSteerRequest) {
  for (let attempt = 1; ; attempt++) {
    try {
      await authorizeAgentDeliveryExecution(request, hubApi.agent, {
        phase: "consume-claim",
      });
      return;
    } catch (err) {
      if (attempt >= 3) {
        logger.error(
          "sensor wake joined a turn, but its claim was not consumed",
          { run_id: request.chat?.sensor_wake?.run_id, err: `${err}` },
        );
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 500 * attempt));
    }
  }
}

async function steerAcpRequest(
  request: AcpSteerRequest,
  extraCandidateIds: string[] = [],
  claimGuard?: () => boolean,
  {
    authorized = false,
    beforeHandoff,
  }: {
    authorized?: boolean;
    /** Runs before the steer is handed to the worker running the turn. */
    beforeHandoff?: () => Promise<void>;
  } = {},
): Promise<AcpSteerAttemptResult> {
  if (!request.chat) {
    throw new Error("chat metadata is required to steer an ACP turn");
  }
  const threadId = `${request.chat.thread_id ?? ""}`.trim();
  if (!threadId) {
    throw new Error("thread_id is required to steer an ACP turn");
  }
  if (!conatClient) {
    throw new Error("conat client must be initialized");
  }
  assertRunningJobSteerPrincipal(request);
  // A forwarded steer may outlive its admission authority. Recheck before
  // injecting into any runtime; ordinary human guidance needs no network grant.
  // (A sensor wake was claimed in attemptAcpSteerRequest.)
  if (!authorized) await authorizeAgentDeliveryExecution(request, hubApi.agent);
  if (request.runtime) {
    const session = await withChatSyncDB({
      client: conatClient,
      project_id: request.project_id,
      path: request.chat.path,
      fn: async (syncdb) => queuedConversationSession(syncdb, request),
    });
    // Not of the running turn's context: run it as the next turn instead.
    if (session.stale || session.ahead || !session.session_id)
      return { state: "not_steerable" };
    request = { ...request, session_id: session.session_id };
  } else {
    // Guidance written before a clear never joins a turn (whichever worker
    // runs it): it runs as the next, fresh turn instead.
    const fence = await withChatSyncDB({
      client: conatClient,
      project_id: request.project_id,
      path: request.chat.path,
      fn: async (syncdb) => queuedContextStanding(syncdb, request),
    });
    if (fence.standing === "stale") return { state: "not_steerable" };
  }

  const projectId = request.chat.project_id ?? request.project_id;
  if (!projectId) {
    throw new Error("project_id must be set");
  }
  const sessionMode = resolveCodexSessionMode(request.config);
  const workspaceRoot = resolveWorkspaceRoot(request.config);
  const executor: AcpExecutor = preferContainerExecutor()
    ? new ContainerExecutor({
        projectId,
        workspaceRoot,
        conatClient,
      })
    : new LocalExecutor(workspaceRoot);
  const useContainer = preferContainerExecutor();
  const hostRoot =
    useContainer && executor instanceof ContainerExecutor
      ? executor.getMountPoint()
      : workspaceRoot;
  const hostProjectRoot =
    useContainer && executor instanceof ContainerExecutor
      ? executor.getProjectMountPoint()
      : undefined;
  const useNativeTerminal = useContainer ? false : sessionMode === "auto";
  const bindings = buildExecutorAdapters(executor, workspaceRoot, hostRoot);
  if (!request.runtime) {
    const agent = await ensureAgent(projectId, useNativeTerminal, bindings);
    if (typeof agent.steer !== "function") {
      return { state: "not_steerable" };
    }
  }

  const candidateIds = resolveSteerCandidateIds({
    project_id: projectId,
    path: request.chat.path,
    thread_id: threadId,
    session_id: request.session_id,
    chat: request.chat,
  }).concat(extraCandidateIds);
  const result = await trySteerCandidateIds({
    projectId,
    threadId,
    chat: request.chat,
    request,
    candidateIds,
    claimGuard,
    hostProjectRoot,
  });
  if (result.state === "steered") {
    await recordAcpGuidanceDelivered(request);
    return result;
  }
  if (result.state === "not_steerable") {
    return result;
  }
  if (
    liteUseDetachedAcpWorker() &&
    hasOtherWorkerRunningAcpTurn({
      project_id: projectId,
      path: request.chat.path,
      thread_id: threadId,
      candidateIds,
    })
  ) {
    await beforeHandoff?.();
    const queued = enqueueSteerRequestForExecution({
      request,
      candidateIds,
    });
    try {
      await ensureDetachedWorkerRunning({ force: true });
    } catch (err) {
      logger.debug("failed waking detached ACP worker for steer", {
        project_id: projectId,
        path: request.chat.path,
        threadId,
        err,
      });
    }
    return {
      // A sensor wake's earlier handling may have been a fallback to a turn
      // of its own, not an injection: never report it as joined here.
      state:
        queued.state === "handled" && !request.chat?.sensor_wake
          ? "steered"
          : "pending",
      threadId: result.threadId ?? candidateIds[0] ?? threadId,
    };
  }

  return result;
}

// A control that replays a stored request (send now, resend) can reach this
// hub before a clear its caller already saw. The stored request would then
// look current and could join or resume the old context, so refuse it until
// this hub has synced that clear (normally well under a second); the usual
// fence then applies. Nothing is held meanwhile, so nothing needs undoing.
async function assertCallerContextSynced({
  client,
  project_id,
  path,
  thread_id,
  request,
}: {
  client: ConatClient;
  project_id: string;
  path: string;
  thread_id: string;
  request: { context_cleared_at?: string };
}): Promise<void> {
  const clearedAt = Date.parse(`${request.context_cleared_at ?? ""}`);
  if (!Number.isFinite(clearedAt)) return;
  const synced = await withChatSyncDB({
    client,
    project_id,
    path,
    fn: async (syncdb) =>
      hubThreadContext(syncdb, thread_id).clearedAtMs >= clearedAt,
  });
  if (!synced) throw Error(CONTEXT_NOT_SYNCED_ERROR);
}

// Controls that change one message's job (cancel, send now, resend) run one
// at a time per message: otherwise two could each act on the same job, e.g.
// both steer it, or a send-now could requeue a job someone just canceled.
const messageControlChains = new Map<string, Promise<unknown>>();

function serializeMessageControl<T>(
  key: string,
  fn: () => Promise<T>,
): Promise<T> {
  const next = (messageControlChains.get(key) ?? Promise.resolve())
    .catch(() => {})
    .then(fn);
  const tail = next.catch(() => {});
  messageControlChains.set(key, tail);
  void tail.then(() => {
    if (messageControlChains.get(key) === tail)
      messageControlChains.delete(key);
  });
  return next;
}

async function handleAcpControlRequest(
  request: AcpControlRequest,
): Promise<AcpControlResponse> {
  if (
    request.action === "cancel" ||
    request.action === "send_immediately" ||
    request.action === "resend" ||
    request.action === "resend_with_model" ||
    request.action === "resend_with_payment"
  ) {
    // The same trimmed identity the job lookup below uses.
    const key = [
      request.project_id,
      request.path,
      request.thread_id,
      request.user_message_id,
    ]
      .map((value) => `${value ?? ""}`.trim())
      .join("\0");
    return await serializeMessageControl(key, () =>
      handleAcpControlRequestNow(request),
    );
  }
  return await handleAcpControlRequestNow(request);
}

async function handleAcpControlRequestNow(
  request: AcpControlRequest,
): Promise<AcpControlResponse> {
  const project_id = `${request.project_id ?? ""}`.trim();
  if (request.action === "status") {
    const liveTurns = new Set(
      listRunningAcpTurnLeases()
        .filter(
          (turn) =>
            turn.project_id === project_id &&
            turn.thread_id &&
            turnStillLikelyOwnedByLiveWorker(turn),
        )
        .map((turn) => `${turn.path}\0${turn.thread_id}`),
    );
    const active = new Map<
      string,
      { path: string; thread_id: string; state: "queued" | "running" }
    >();
    for (const job of listQueuedAcpJobs()) {
      if (
        job.project_id !== project_id ||
        job.account_id !== request.account_id
      )
        continue;
      active.set(`${job.path}\0${job.thread_id}`, {
        path: job.path,
        thread_id: job.thread_id,
        state: "queued",
      });
    }
    for (const job of listRunningAcpJobs()) {
      if (
        job.project_id !== project_id ||
        job.account_id !== request.account_id
      )
        continue;
      if (
        !jobStillLikelyOwnedByLiveWorker(job) &&
        !liveTurns.has(`${job.path}\0${job.thread_id}`)
      )
        continue;
      active.set(`${job.path}\0${job.thread_id}`, {
        path: job.path,
        thread_id: job.thread_id,
        state: "running",
      });
    }
    return { ok: true, active_threads: [...active.values()] };
  }
  const path = `${request.path ?? ""}`.trim();
  const thread_id = `${request.thread_id ?? ""}`.trim();
  const user_message_id = `${request.user_message_id ?? ""}`.trim();
  if (!project_id || !path || !thread_id || !user_message_id) {
    throw new Error("ACP control request is missing required fields");
  }
  if (!conatClient) {
    throw new Error("conat client must be initialized");
  }
  const client = conatClient;
  if (request.action === "fork_harness_v1") {
    const running = () =>
      hasRunningAcpJobForThread({ project_id, path, thread_id }) ||
      listRunningAcpTurnLeases().some(
        (turn) =>
          turn.project_id === project_id &&
          turn.path === path &&
          turn.thread_id === thread_id,
      );
    const source = await withChatSyncDB({
      client,
      project_id,
      path,
      fn: async (syncdb) => {
        const row = preferredThreadConfigRow(syncdb, thread_id);
        const value: any = syncdbField(row, "agent_runtime");
        // Never copy a session from before the latest clear.
        const context = hubThreadContext(syncdb, thread_id);
        const forkPoint: any = syncdbField(row, "agent_session_fork_point");
        return {
          ...harnessForkSource({
            runtime: value?.toJS?.() ?? value,
            sessionId: storedSessionInContext(row, context)
              ? syncdbField(row, "agent_session_id")
              : undefined,
            expectedRuntime: request.expected_runtime,
            expectedSessionId: request.expected_session_id,
          }),
          forkPoint: forkPoint?.toJS?.() ?? forkPoint,
        };
      },
    });
    const claude = isQualifiedClaudeCodeProfile(source.runtime.profile);
    const result = await forkWithoutPartialTurn({
      claude,
      upToMessageId: harnessForkPoint({
        claude,
        sessionId: source.sessionId,
        forkPoint: source.forkPoint,
      }),
      running,
      turnMark: () => acpThreadTurnStartMark({ project_id, path, thread_id }),
      fork: async (upToMessageId) =>
        await forkHarnessSession(
          await withClaudePoolControlCredential({
            project_id,
            account_id: request.account_id,
            runtime: source.runtime,
            session_id: source.sessionId,
            harness_credential: request.harness_credential,
            prompt: "",
            chat: { project_id, path, thread_id },
          } as AcpRequest),
          { upToMessageId },
        ),
    });
    return { ok: true, forked_session_id: result.sessionId };
  }
  if (request.action === "discover_harness_v1") {
    const runtime = await withChatSyncDB({
      client,
      project_id,
      path,
      fn: async (syncdb) => {
        const row = preferredThreadConfigRow(syncdb, thread_id);
        const value: any = syncdbField(row, "agent_runtime");
        if (value == null) throw Error("This thread has no ACP harness");
        return value?.toJS?.() ?? value;
      },
    });
    return {
      ok: true,
      harness: await discoverHarnessControls(
        await withClaudePoolControlCredential({
          project_id,
          account_id: request.account_id,
          harness_credential: request.harness_credential,
          runtime,
          prompt: "",
          chat: { project_id, path, thread_id },
        } as AcpRequest),
      ),
    };
  }
  if (request.action === "prepare_fresh_conversation") {
    return {
      ok: true,
      successor_thread_id: await prepareFreshConversation(request, client),
    };
  }
  if (request.action === "cancel") {
    const { job: row, canceled: canceledNow } =
      cancelQueuedAcpJobReportingChange({
        project_id,
        path,
        user_message_id,
        account_id: request.account_id,
        thread_id,
      });
    if (!row || row.state !== "canceled") {
      return { ok: false, state: row?.state ?? "missing" };
    }
    // An agent that sent it is told it will not run, if this canceled it
    // (not an earlier cancel, or a fence that reports on its own). First:
    // the chat update below can fail, and a retried cancel changes nothing.
    if (canceledNow) {
      if (row.recovery_parent_op_id)
        stopDeadAgentSession(
          getAcpJobByOpId(row.recovery_parent_op_id),
          "stopped",
        );
      // A message a restart held may have run already.
      const canceled: TurnOutcome =
        row.started_at != null
          ? { version: 1, state: "canceled", by: "person" }
          : { version: 1, state: "never-started", reason: "canceled" };
      recordAcpJobOutcome(row.op_id, canceled);
      reportFailedAgentMessageTurn(
        { ...row, started_at: row.started_at ?? row.created_at },
        decodeAcpJobRequest(row),
        undefined,
        canceled,
      );
    }
    await persistQueuedUserMessageProjection({
      client: conatClient,
      project_id,
      path,
      thread_id,
      user_message_id,
      queued: false,
    });
    return { ok: true, state: "canceled" };
  }
  if (
    (request.action === "send_immediately" ||
      request.action === "resend" ||
      request.action === "resend_with_model" ||
      request.action === "resend_with_payment") &&
    acpJobHasLiveFenceResume(
      getOwnedAcpJob({
        project_id,
        path,
        user_message_id,
        account_id: request.account_id,
        thread_id,
      }),
    )
  ) {
    // A restart holds this message; it runs once the project is back.
    return { ok: false, state: "held" };
  }
  if (
    request.action === "send_immediately" ||
    request.action === "resend" ||
    request.action === "resend_with_model" ||
    request.action === "resend_with_payment"
  ) {
    await assertCallerContextSynced({
      client,
      project_id,
      path,
      thread_id,
      request,
    });
  }
  if (request.action === "send_immediately") {
    const { job: row, canceled } = cancelQueuedAcpJobForControl({
      project_id,
      path,
      user_message_id,
      account_id: request.account_id,
      thread_id,
    });
    // Only the control that took the job out of the queue may act on it.
    if (!row || !canceled) {
      return {
        ok: false,
        state: row?.state ?? "missing",
        ...(endedAtRequeueCap(row) ? { reason: "requeue_cap" as const } : {}),
      };
    }

    // What this control's own job is now, as a refusal if it has meanwhile
    // been ended at the requeue cap.
    const capRefusal = (): AcpControlResponse | undefined =>
      endedAtRequeueCap(getAcpJob({ project_id, path, user_message_id }))
        ? { ok: false, state: "error", reason: "requeue_cap" }
        : undefined;
    // Puts back in the queue the job this control took out of it: only that
    // job, only while it is still canceled, and at most once. A job that ran
    // and ended meanwhile (for example at the requeue cap) is never requeued
    // here; only an explicit resend does that.
    let restoreAttempted = false;
    const restoreQueuedImmediate = async (): Promise<AcpControlResponse> => {
      if (restoreAttempted) {
        return (
          capRefusal() ?? {
            ok: false,
            state:
              getAcpJob({ project_id, path, user_message_id })?.state ??
              "missing",
          }
        );
      }
      restoreAttempted = true;
      const resent = resendCanceledAcpJob({
        project_id,
        path,
        user_message_id,
        account_id: request.account_id,
        thread_id,
        onlyCanceledOpId: row.op_id,
      });
      if (!resent || resent.state !== "queued") {
        return capRefusal() ?? { ok: false, state: resent?.state ?? "missing" };
      }
      reprioritizeAcpJobImmediate({
        project_id,
        path,
        user_message_id,
        account_id: request.account_id,
        thread_id,
      });
      try {
        await persistQueuedUserMessageProjection({
          client,
          project_id,
          path,
          thread_id,
          user_message_id,
          queued: true,
        });
      } catch (err) {
        const refusal = capRefusal();
        if (refusal) return refusal;
        throw err;
      }
      const capped = capRefusal();
      if (capped) return capped;
      if (liteUseDetachedAcpWorker()) {
        await ensureDetachedWorkerRunning({ force: true });
      } else {
        kickAllQueuedAcpJobs();
      }
      // Checked again: the job can be claimed and ended while the worker
      // starts.
      return capRefusal() ?? { ok: true, state: "queued" };
    };

    try {
      const queuedRequest = decodeAcpJobRequest(row);
      if (!queuedRequest.chat || !("prompt" in queuedRequest)) {
        return await restoreQueuedImmediate();
      }
      const prepared = await prepareQueuedUserMessageForExecution({
        client,
        project_id,
        path,
        thread_id,
        user_message_id,
      });
      const refreshedRequest = applyQueuedUserMessageEditToRequest({
        request: queuedRequest,
        latestContent: prepared.latestContent,
      });
      const refreshedChat = refreshedRequest.chat ?? queuedRequest.chat;
      const steerResult = await attemptAcpSteerRequest({
        request_kind: refreshedRequest.request_kind,
        project_id: refreshedRequest.project_id,
        account_id: refreshedRequest.account_id,
        prompt: refreshedRequest.prompt,
        session_id: refreshedRequest.session_id,
        config: refreshedRequest.config,
        runtime_env: refreshedRequest.runtime_env,
        chat: refreshedChat,
      });
      if (steerResult.state !== "steered") {
        return await restoreQueuedImmediate();
      }
      await persistQueuedUserMessageProjection({
        client,
        project_id,
        path,
        thread_id,
        user_message_id,
        queued: false,
      });
      return { ok: true, state: "running" };
    } catch (err) {
      // A cap reached meanwhile is the answer, not the exception.
      const refusal = capRefusal();
      if (refusal) return refusal;
      const restored = await restoreQueuedImmediate().catch((restoreErr) => {
        logger.warn("failed to restore queued ACP job after steer failure", {
          project_id,
          path,
          thread_id,
          user_message_id,
          err: restoreErr,
        });
        return null;
      });
      logger.debug("failed to steer queued ACP turn", {
        project_id,
        path,
        thread_id,
        user_message_id,
        err,
        restored,
      });
      if (restored?.reason === "requeue_cap") return restored;
      throw err;
    }
  }
  if (
    request.action === "resend" ||
    request.action === "resend_with_model" ||
    request.action === "resend_with_payment"
  ) {
    if (request.action === "resend_with_model" && !request.model_recovery) {
      throw new Error("Model recovery requires a replacement model");
    }
    if (request.action === "resend_with_payment" && !request.payment_recovery) {
      throw new Error("Payment recovery requires a replacement source");
    }
    const found = getAcpJob({ project_id, path, user_message_id });
    // Only the account that sent a turn may resend it (it runs as, and is
    // funded by, that account); do not reveal another account's turn state.
    const current =
      found?.account_id === request.account_id && found.thread_id === thread_id
        ? found
        : undefined;
    if (!current || !["canceled", "error"].includes(current.state)) {
      return { ok: false, state: current?.state ?? "missing" };
    }
    const currentRequest = decodeAcpJobRequest(current);
    let fundingRecovery:
      | Parameters<typeof resendCanceledAcpJob>[0]["fundingRecovery"]
      | undefined;
    if (request.action === "resend_with_payment") {
      const payment = request.payment_recovery!;
      if (
        current.state !== "error" ||
        current.account_id !== request.account_id ||
        current.thread_id !== thread_id ||
        ![
          "auto",
          "subscription",
          "project-api-key",
          "account-api-key",
          "site-api-key",
          "shared-home",
        ].includes(payment.payment_source) ||
        (payment.credential_id && payment.payment_source !== "subscription")
      ) {
        return { ok: false, state: current.state };
      }
      const replacement = await pinCodexCredentialAtAdmission({
        ...currentRequest,
        config: {
          ...currentRequest.config,
          paymentSource: payment.payment_source,
          credentialId: payment.credential_id,
        },
      });
      fundingRecovery = {
        account_id: request.account_id,
        thread_id,
        expected_request: current.request_json,
        payment_source:
          replacement.config?.paymentSource ?? payment.payment_source,
        credential_id: replacement.config?.credentialId,
      };
    }
    throwIfAcpAdmissionDenied(
      admitAcpJobCreation(
        currentRequest,
        await resolveAcpAdmissionLimits(
          acpAdmissionContextFromRequest(currentRequest),
        ),
      ),
      "resend",
    );
    const row = resendCanceledAcpJob({
      project_id,
      path,
      user_message_id,
      account_id: request.account_id,
      thread_id,
      modelRecovery: request.model_recovery
        ? {
            ...request.model_recovery,
            account_id: request.account_id,
            thread_id,
          }
        : undefined,
      fundingRecovery,
    });
    if (!row || row.state !== "queued") {
      return { ok: false, state: row?.state ?? "missing" };
    }
    await persistQueuedUserMessageProjection({
      client: conatClient,
      project_id,
      path,
      thread_id,
      user_message_id,
      queued: true,
    });
    const after = getAcpJob({ project_id, path, user_message_id });
    if (endedAtRequeueCap(after))
      return { ok: false, state: "error", reason: "requeue_cap" };
    if (liteUseDetachedAcpWorker()) {
      await ensureDetachedWorkerRunning({ force: true });
    } else {
      kickAllQueuedAcpJobs();
    }
    // Checked again: the job can be claimed and ended while the worker
    // starts.
    if (endedAtRequeueCap(getAcpJob({ project_id, path, user_message_id })))
      return { ok: false, state: "error", reason: "requeue_cap" };
    return { ok: true, state: "queued" };
  }
  throw new Error(`unsupported ACP control action: ${request.action}`);
}

export async function evaluate({
  stream,
  ...request
}: AcpRequest & {
  stream: (payload?: AcpStreamPayload | null) => Promise<void>;
}): Promise<void> {
  if (request.chat) {
    await enqueueChatAcpTurn({ request, stream });
    return;
  }
  await executeAcpRequest({ ...request, stream });
}

export async function init(
  client: ConatClient,
  options: {
    manageDetachedWorker?: boolean;
  } = {},
): Promise<void> {
  logger.debug(
    "initializing ACP conat server",
    "preferContainerExecutor =",
    preferContainerExecutor(),
  );
  initializeAcpRuntime(client);
  reconcileOrphanedAcpSyncAttention(client);
  process.once("exit", () => {
    void disposeAcpAgents();
  });
  await initConatAcp(
    {
      evaluate,
      evaluateHarness: evaluate,
      interrupt: handleInterruptRequest,
      steer: handleAcpSteerRequest,
      forkSession: handleForkSessionRequest,
      // Older static clients may still request this after deleting a chat.
      // Codex now exclusively owns rollout maintenance, so acknowledge the
      // obsolete request without mutating a possibly live session file.
      truncateSession: async () => ({ ok: true, truncated: false }),
      control: handleAcpControlRequest,
      attention: handleAcpAttentionRequest,
    },
    client,
  );
  // Detached workers exit while idle, so terminal chat writes that failed
  // under temporary storage pressure need a project-host-owned retry path.
  startAcpTerminalRecoveryPoller(client);
  startCodexActionReconcilePoller(client);
  if (options.manageDetachedWorker !== false) {
    if (liteUseDetachedAcpWorker()) {
      acpExecutionOwnedByCurrentProcess = false;
      startAcpWorkerSupervisor();
      await ensureDetachedWorkerRunning();
    } else {
      acpExecutionOwnedByCurrentProcess = true;
      logger.warn(
        "ACP detached worker disabled in Lite; using same-process queue execution",
      );
      await recoverOrphanedAcpTurns(client);
      markRunningAcpJobsInterrupted("server restart");
      await recoverPendingFailureRecoveryIntents({ client });
      startAcpInterruptPoller();
      startAcpSteerPoller();
      kickAllQueuedAcpJobs();
      scheduleNextDelayedAcpQueueWake();
      startRetiredAutomationJobSweep();
    }
  } else {
    acpExecutionOwnedByCurrentProcess = false;
  }
}

async function materializeBlobs(
  prompt: string,
  projectId: string,
  projectRoots?: ReturnType<typeof projectBlobMaterializationRoots>,
  forHarness = false,
): Promise<{
  prompt: string;
  local_images: string[];
  image_attachments?: ReturnType<typeof acpImageAttachment>[];
  cleanup: () => Promise<void>;
}> {
  if (!blobStore && !attachmentBlobReader) {
    if (forHarness && extractBlobReferences(prompt).length)
      throw Error("ACP image attachment storage is unavailable");
    return { prompt, local_images: [], cleanup: async () => {} };
  }
  const refs = extractBlobReferences(prompt);
  if (!refs.length) {
    return { prompt, local_images: [], cleanup: async () => {} };
  }
  const unique = dedupeBlobReferences(refs);
  if (!unique.length) {
    return { prompt, local_images: [], cleanup: async () => {} };
  }
  const started = performance.now();
  // Harness agents keep pasted images as project files beyond the turn.
  const persist = forHarness && projectRoots != null;
  const projectStorage = projectRoots
    ? await openProjectBlobStorage({
        hostProjectRoot: projectRoots.project.host,
        runtimeProjectRoot: projectRoots.project.runtime,
        persist,
      })
    : undefined;
  // Non-container Lite runs in the same filesystem trust domain. Hosted
  // projects must use the descriptor-confined storage above, never this path.
  const tempDir = projectStorage
    ? undefined
    : await fs.mkdtemp(path.join(os.tmpdir(), `cocalc-blobs-${randomUUID()}-`));
  const removeTempDir = async () => {
    if (projectStorage) await projectStorage.finish();
    else if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
  };
  const attachments: MaterializedBlobAttachment[] = [];
  const imageAttachments: ReturnType<typeof acpImageAttachment>[] = [];
  let bytes = 0;
  try {
    for (const ref of unique) {
      try {
        let data: Buffer | Uint8Array | string | undefined;
        if (attachmentBlobReader) {
          try {
            data = await attachmentBlobReader({
              projectId,
              uuid: ref.uuid,
            });
          } catch (err) {
            logger.warn("failed to read project chat blob", {
              project_id: projectId,
              ref,
              err,
            });
          }
        }
        data ??= await blobStore?.get(ref.uuid);
        if (data == null) {
          if (forHarness) throw Error("ACP image attachment is unavailable");
          continue;
        }
        const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data);
        if (forHarness) {
          if (
            imageAttachments.length >= ACP_MAX_IMAGES ||
            bytes + buffer.byteLength > ACP_MAX_TOTAL_IMAGE_BYTES
          )
            throw Error("ACP image attachment limit exceeded");
          imageAttachments.push(acpImageAttachment(buffer));
        }
        const runtimeFilePath = projectStorage
          ? await projectStorage.write(ref, buffer)
          : path.join(tempDir!, buildSafeBlobFilename(ref));
        if (!projectStorage) await fs.writeFile(runtimeFilePath, buffer);
        bytes += buffer.byteLength;
        attachments.push({ ref, path: runtimeFilePath });
      } catch (err) {
        if (forHarness) throw err;
        logger.warn("failed to materialize blob", { ref, err });
      }
    }
    const durationMs = performance.now() - started;
    logger.debug("materialized chat blobs", {
      refs: unique.length,
      attachments: attachments.length,
      bytes,
      durationMs: roundMs(durationMs),
    });
    if (durationMs >= ACP_BLOB_MATERIALIZE_SLOW_MS) {
      logger.warn("materialize chat blobs slow", {
        refs: unique.length,
        attachments: attachments.length,
        bytes,
        durationMs: roundMs(durationMs),
      });
    }
    if (!attachments.length) {
      await removeTempDir();
      return { prompt, local_images: [], cleanup: async () => {} };
    }
    const sanitizedPrompt = rewriteBlobReferencesInPrompt(prompt, attachments);
    const info = attachments
      .map(
        (att, idx) => `Attachment ${idx + 1}: available locally at ${att.path}`,
      )
      .join("\n");
    const augmented = forHarness
      ? sanitizedPrompt + (persist ? harnessAttachmentNote(attachments) : "")
      : `${sanitizedPrompt}\n\nAttached images are already included with this request. Local fallback paths:\n${info}\n`;
    return {
      prompt: augmented,
      local_images: attachments.map((att) => att.path),
      image_attachments: forHarness ? imageAttachments : undefined,
      cleanup: removeTempDir,
    };
  } catch (err) {
    logger.warn("failed to prepare attachments", {
      refs: unique.length,
      attachments: attachments.length,
      bytes,
      durationMs: roundMs(performance.now() - started),
      err,
    });
    await removeTempDir();
    if (forHarness) throw err;
    return { prompt, local_images: [], cleanup: async () => {} };
  }
}

const SAFE_GENERATED_IMAGE_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".avif",
  ".bmp",
]);

function isPathInside(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return (
    relative === "" ||
    (!!relative && !relative.startsWith("..") && !path.isAbsolute(relative))
  );
}

function safeGeneratedImageFilename(filename: string): string {
  const safe = path
    .basename(filename || "generated-image.png")
    .replace(/[^\w.\-()+ ]+/g, "_");
  const ext = path.extname(safe).toLowerCase();
  if (!SAFE_GENERATED_IMAGE_EXTENSIONS.has(ext)) {
    throw Error(`unsupported generated image extension: ${ext || "(none)"}`);
  }
  return safe || `generated-image${ext}`;
}

async function resolveExistingRealPath(
  candidate: string,
): Promise<string | undefined> {
  try {
    return await fs.realpath(candidate);
  } catch {
    return undefined;
  }
}

async function generatedImageRoots(
  codexHomeHostPath?: string,
): Promise<string[]> {
  const candidates = [codexHomeHostPath, resolveLiteCodexHome()].filter(
    (value): value is string =>
      typeof value === "string" && value.trim().length > 0,
  );
  const roots: string[] = [];
  for (const candidate of candidates) {
    const root = await resolveExistingRealPath(
      path.join(candidate, "generated_images"),
    );
    if (root && !roots.includes(root)) {
      roots.push(root);
    }
  }
  return roots;
}

async function uploadGeneratedImageBlob(opts: {
  savedPath: string;
  hostPath: string;
  codexHomeHostPath?: string;
  filename: string;
  imageId?: string;
  revisedPrompt?: string;
  cwd: string;
  projectId?: string;
  accountId?: string;
  threadId?: string;
  turnId?: string;
}): Promise<{ uuid: string; filename: string; url: string } | undefined> {
  if (!blobStore && !generatedImageBlobWriter) {
    logger.warn(
      "generated image upload skipped because blob store is not ready",
    );
    return undefined;
  }
  const started = performance.now();
  const realFile = await fs.realpath(opts.hostPath);
  const roots = await generatedImageRoots(opts.codexHomeHostPath);
  if (!roots.some((root) => isPathInside(realFile, root))) {
    throw Error(
      `refusing to upload generated image outside Codex image cache: ${opts.savedPath}`,
    );
  }
  const filename = safeGeneratedImageFilename(opts.filename || realFile);
  const stat = await fs.stat(realFile);
  if (!stat.isFile()) {
    throw Error(`generated image is not a file: ${opts.savedPath}`);
  }
  if (stat.size > MAX_BLOB_SIZE) {
    throw Error(
      `generated image is too large (${stat.size} bytes; max ${MAX_BLOB_SIZE})`,
    );
  }
  const blob = await fs.readFile(realFile);
  const uuid = uuidsha1(blob);
  let storage: "custom" | "local" = "local";
  if (generatedImageBlobWriter) {
    storage = "custom";
    await generatedImageBlobWriter({
      uuid,
      blob,
      accountId: opts.accountId,
      projectId: opts.projectId,
    });
  } else {
    await blobStore!.set(uuid, blob);
  }
  const url = `/blobs/${encodeURIComponent(filename)}?uuid=${encodeURIComponent(
    uuid,
  )}`;
  logger.info("uploaded generated image to blob store", {
    uuid,
    filename,
    bytes: blob.byteLength,
    storage,
    elapsedMs: Math.round(performance.now() - started),
    imageId: opts.imageId,
    projectId: opts.projectId,
    threadId: opts.threadId,
  });
  return { uuid, filename, url };
}

/** The turn isn't to go on, that its agent didn't end: neither is that session's
 * next turn told to (see SessionOpenTurn). One that still runs has its mark too:
 * it is removed once the agent ends the turn, and stays if it can't. */
function stopDeadAgentSession(
  job: AcpJobRow | undefined,
  turn: "stopped" | "withdrawn",
): boolean {
  if (!job?.started_at || (!job.finished_at && job.state !== "running"))
    return false;
  const session_id =
    getAcpTurnLeaseByMessageId({
      project_id: job.project_id,
      path: job.path,
      message_id: job.assistant_message_id,
    })?.session_id ?? job.session_id;
  return (
    !!session_id &&
    stopSessionOpenTurn({
      session_id,
      from: job.started_at,
      to: job.finished_at ?? Date.now(),
      turn,
    })
  );
}

/** A person's Stop, for a turn whose agent had died, whose worker was lost,
 * that its project's restart cut off, or that is held (for a usage limit or a
 * sign-in): it isn't resumed, its chat says so, and an agent that sent it is told. With `message_id` only that turn
 * (stopAcpDeadAgentResumes). "asked": one is
 * still recorded as running (it may be just ending), and its worker does the
 * rest. */
async function stopDeadAgentResumes({
  message_id,
  ...thread
}: {
  project_id: string;
  path: string;
  thread_id: string;
  message_id?: string;
}): Promise<false | "asked" | "stopped"> {
  // (what it withdraws is shown and reported by processAcpFenceIntent)
  const fenced = stopAcpFenceResumesForThread({ ...thread, message_id });
  const dead = stopAcpDeadAgentResumes({
    ...thread,
    message_id,
    recovery_reasons: [
      ...Object.values(HARNESS_DEAD_REASONS),
      LIMIT_HOLD_REASON,
      SIGNIN_HOLD_REASON,
      SIGNIN_MOVE_REASON,
    ],
    recovery_codes: [
      CODEX_ACP_RECOVERY_ERROR_CODE.harnessKilled,
      ACP_LOST_WORKER_INTENT,
      ACP_HOLD_INTENT,
    ],
  });
  const { asked, withdrawn } = dead;
  const canceled = [...fenced.canceled, ...dead.canceled];
  for (const job of [
    // (its worker may be lost before the agent hears of the Stop)
    ...asked,
    ...fenced.withdrawn,
    ...withdrawn,
    ...canceled.map((row) => getAcpJobByOpId(row.recovery_parent_op_id ?? "")),
  ])
    stopDeadAgentSession(job, "stopped");
  const jobs = [
    ...canceled,
    // (one report for both)
    ...withdrawn.filter(
      ({ op_id }) =>
        !canceled.some((row) => row.recovery_parent_op_id === op_id),
    ),
  ];
  if (!jobs.length) {
    if (asked.length) return "asked";
    if (fenced.withdrawn.length) return "stopped";
    // Nothing waits to go on (it was resumed once already, say), but its session
    // may still be told to.
    const job = message_id ? getAcpJobByOpId(message_id) : undefined;
    return job?.project_id === thread.project_id &&
      job.path === thread.path &&
      job.thread_id === thread.thread_id &&
      stopDeadAgentSession(job, "stopped")
      ? "stopped"
      : false;
  }
  for (const job of jobs) {
    const waiting = canceled.includes(job);
    // (a continuation that never ran; its chain's earlier attempts say
    // whether tools ran)
    const tool_ran = waiting
      ? false
      : toolRanOf(parseTurnOutcome(job.outcome_json));
    const outcome: TurnOutcome = {
      version: 1,
      state: "canceled",
      by: "person",
      ...(tool_ran !== undefined ? { tool_ran } : {}),
    };
    if (waiting) recordAcpJobOutcome(job.op_id, outcome);
    reportFailedAgentMessageTurn(
      job,
      decodeAcpJobRequest(job),
      undefined,
      outcome,
    );
  }
  if (conatClient && canceled.length) {
    for (const { user_message_id } of canceled)
      await markRecoveryMessageCanceled({
        client: conatClient,
        ...thread,
        user_message_id,
        content: STOPPED_BEFORE_RESUME_TEXT,
      }).catch((err) => {
        logger.warn("failed marking a stopped ACP resume in its chat", {
          ...thread,
          err,
        });
      });
    await clearCanceledRecoveryProjections({
      client: conatClient,
      ...thread,
      canceled,
    });
  }
  // Without an id, another turn of the thread may be running: it isn't stopped.
  return asked.length ? "asked" : "stopped";
}

async function handleInterruptRequest(
  request: AcpInterruptRequest,
): Promise<AcpInterruptResponse> {
  const project_id =
    `${request.project_id ?? request.chat?.project_id ?? ""}`.trim();
  const path = `${request.chat?.path ?? ""}`.trim();
  const threadId =
    `${request.threadId ?? request.chat?.thread_id ?? ""}`.trim();
  const expectedMessageId = `${request.expected_message_id ?? ""}`.trim();
  const candidateIds = expectedMessageId
    ? expectedInterruptCandidateIds({
        project_id,
        path,
        thread_id: threadId,
        expected_message_id: expectedMessageId,
        expected_session_id: request.expected_session_id,
      })
    : resolveInterruptCandidateIds({
        project_id,
        path,
        thread_id: threadId,
      });
  if (
    expectedMessageId &&
    (!request.chat || request.chat.message_id !== expectedMessageId)
  ) {
    return { ok: false, state: "stale", threadId };
  }
  const chatThread = expectedMessageId
    ? chatThreadOfTurn({
        project_id,
        path,
        thread_id: threadId,
        expected_message_id: expectedMessageId,
        expected_session_id: request.expected_session_id,
      })
    : threadId;
  // A turn that was cut off (its agent's program died, its worker was lost, its
  // project restarted) or is held is resumed by itself: not after this.
  // Before "stale": that turn doesn't run any more.
  const deadAgent =
    !!project_id &&
    !!path &&
    !!chatThread &&
    (await stopDeadAgentResumes({
      project_id,
      path,
      thread_id: chatThread,
      message_id: expectedMessageId || undefined,
    }));
  if (expectedMessageId && !candidateIds.length) {
    if (deadAgent === "stopped")
      return { ok: true, state: "interrupted", threadId };
    // It has just ended, and its worker hasn't recorded how. (Not one that
    // hasn't begun: that has no lease yet.)
    if (
      deadAgent === "asked" &&
      getAcpTurnLeaseByMessageId({
        project_id,
        path,
        message_id: expectedMessageId,
      })
    )
      return { ok: true, state: "queued", threadId };
    return { ok: false, state: "stale", threadId };
  }
  const interruption = await tryInterruptCandidateIds({
    projectId: project_id,
    threadId,
    chat: request.chat,
    candidateIds,
    expectedMessageId: expectedMessageId || undefined,
  });
  if (interruption === "requested") {
    if (project_id && path && threadId) {
      if (expectedMessageId)
        markAcpInterruptsHandledForTurn({
          project_id,
          path,
          thread_id: threadId,
          expected_message_id: expectedMessageId,
          expected_session_id: request.expected_session_id,
        });
      else
        markAcpInterruptsHandledForThread({
          project_id,
          path,
          thread_id: threadId,
        });
    }
    return { ok: true, state: "queued", threadId };
  }
  if (interruption) {
    if (conatClient && request.chat && project_id && path) {
      try {
        await repairInterruptedAcpTurn({
          client: conatClient,
          turn: {
            project_id,
            path,
            message_date: request.chat.message_date,
            sender_id: request.chat.sender_id,
            message_id: request.chat.message_id,
            thread_id: threadId || request.chat.thread_id,
            account_id: request.account_id,
          },
          interruptedNotice: INTERRUPT_STATUS_TEXT,
          interruptedReasonId: "interrupt",
          recoveryReason: INTERRUPT_STATUS_TEXT,
          exactMessageId: !!expectedMessageId,
        });
      } catch (err) {
        logger.warn("failed to persist chat interrupt marker", {
          project_id,
          path,
          threadId,
          err,
        });
      } finally {
        finalizeInterruptedAcpBackendState({
          turn: {
            project_id,
            path,
            message_date: request.chat.message_date,
            sender_id: request.chat.sender_id,
            message_id: request.chat.message_id,
            thread_id: threadId || request.chat.thread_id,
            account_id: request.account_id,
          },
          recoveryReason: INTERRUPT_STATUS_TEXT,
          exactMessageId: !!expectedMessageId,
        });
      }
    } else if (project_id && path) {
      finalizeInterruptedAcpBackendState({
        turn: {
          project_id,
          path,
          thread_id: threadId,
          account_id: request.account_id,
        },
        recoveryReason: INTERRUPT_STATUS_TEXT,
      });
    }
    if (project_id && path && threadId) {
      if (expectedMessageId)
        markAcpInterruptsHandledForTurn({
          project_id,
          path,
          thread_id: threadId,
          expected_message_id: expectedMessageId,
          expected_session_id: request.expected_session_id,
        });
      else
        markAcpInterruptsHandledForThread({
          project_id,
          path,
          thread_id: threadId,
        });
    }
    return { ok: true, state: "interrupted", threadId };
  }
  // Nothing was running, only waiting to go on.
  if (deadAgent === "stopped")
    return { ok: true, state: "interrupted", threadId };
  if (
    !expectedMessageId &&
    conatClient &&
    request.chat &&
    project_id &&
    path &&
    (threadId || `${request.chat.message_id ?? ""}`.trim())
  ) {
    try {
      if (
        await repairOrphanedAcpInterrupt({
          project_id,
          path,
          thread_id: threadId || request.chat.thread_id,
          chat: request.chat,
        })
      ) {
        markAcpInterruptsHandledForThread({
          project_id,
          path,
          thread_id: threadId,
        });
        return { ok: true, state: "repaired", threadId };
      }
    } catch (err) {
      logger.warn("failed to repair stuck chat turn during interrupt", {
        project_id,
        path,
        threadId,
        err,
      });
    }
  }
  if (!project_id || !path || !threadId) {
    throw Error("unable to interrupt codex session");
  }
  enqueueInterruptRequestForExecution({
    project_id,
    path,
    thread_id: threadId,
    chat: request.chat,
    candidateIds,
    expectedMessageId: expectedMessageId || undefined,
    expectedSessionId: request.expected_session_id,
  });
  if (!acpExecutionOwnedByCurrentProcess) {
    try {
      await ensureDetachedWorkerRunning({ force: true });
    } catch (err) {
      logger.debug("failed waking detached ACP worker for interrupt", {
        project_id,
        path,
        threadId,
        err,
      });
    }
  }
  return { ok: true, state: "queued", threadId };
}

async function handleForkSessionRequest(
  request: AcpForkSessionRequest,
): Promise<{ sessionId: string }> {
  const sessionId = `${request.sessionId ?? ""}`.trim();
  if (!sessionId) {
    throw Error("sessionId must be a non-empty string");
  }
  return await forkCodexAppServerSession({
    projectId: request.project_id,
    accountId: request.account_id,
    sessionId,
    binaryPath: process.env.COCALC_CODEX_BIN,
  });
}

async function interruptCodexSession(
  threadId: string,
  projectId: string,
  expectedMessageId?: string,
): Promise<false | "requested" | "interrupted"> {
  for (const agent of agentsForProject(projectId)) {
    if (
      "interruptOutstanding" in agent &&
      typeof (agent as any).interruptOutstanding === "function"
    ) {
      try {
        if (
          await (agent as any).interruptOutstanding(threadId, expectedMessageId)
        ) {
          return harnessAgents.has(agent) ? "requested" : "interrupted";
        }
      } catch (err) {
        logger.warn("failed to stop outstanding Codex work", {
          threadId,
          err: `${err}`,
        });
      }
    }
    if (
      !expectedMessageId &&
      "interrupt" in agent &&
      typeof (agent as any).interrupt === "function"
    ) {
      try {
        if (await (agent as any).interrupt(threadId)) {
          return harnessAgents.has(agent) ? "requested" : "interrupted";
        }
      } catch (err) {
        logger.warn("failed to interrupt codex session", {
          threadId,
          err,
        });
      }
    }
  }
  return false;
}

export async function disposeAcpAgents(): Promise<void> {
  cancelQueuedAcpJobThreadRetries();
  const pending: Promise<void>[] = [];
  for (const [key, agent] of agents.entries()) {
    if (typeof agent.dispose !== "function") continue;
    pending.push(
      Promise.resolve(agent.dispose()).catch((err) => {
        logger.warn("failed to dispose ACP agent", { key, err });
      }),
    );
  }
  await Promise.all(pending);
  agents.clear();
  harnessConversationProfiles.clear();
}

export async function fenceAcpProjectAfterStop({
  project_id,
  resume = false,
  reason = resume
    ? ACP_PROJECT_RESUME_FENCE_REASON
    : ACP_PROJECT_RESTART_FENCE_REASON,
}: {
  project_id: string;
  reason?: string;
  resume?: boolean;
}): Promise<{
  queued_jobs: number;
  running_jobs: number;
  running_turns: number;
  queued_payloads: number;
  disposed_agents: number;
}> {
  const jobs = fenceAcpJobsForProject({ project_id, reason, resume });
  let running_turns = fenceAcpTurnLeasesForProject({ project_id, reason });
  let queued_payloads = clearAcpPayloadsForProject(project_id);
  const projectAgents = [...agents.entries()].filter(
    ([, agent]) => agentProjectIds.get(agent) === project_id,
  );
  await Promise.all(
    projectAgents.map(async ([key, agent]) => {
      try {
        await agent.dispose?.();
      } catch (err) {
        logger.warn(
          "failed to dispose project ACP agent during restart fence",
          {
            project_id,
            key,
            err,
          },
        );
        throw err;
      }
      // Retain failed cleanup for a later fence instead of losing its handle.
      if (agents.get(key) === agent) agents.delete(key);
      agentProjectIds.delete(agent);
    }),
  );
  // Disposal is asynchronous. Sweep again so a losing completion/recovery race
  // cannot recreate durable work after the first fence but before shutdown.
  const finalJobs = fenceAcpJobsForProject({ project_id, reason, resume });
  running_turns += fenceAcpTurnLeasesForProject({ project_id, reason });
  queued_payloads += clearAcpPayloadsForProject(project_id);
  return {
    queued_jobs: jobs.queued + finalJobs.queued,
    running_jobs: jobs.running + finalJobs.running,
    running_turns,
    queued_payloads,
    disposed_agents: projectAgents.length,
  };
}

export function getAcpAgentRuntimeStatus(): {
  liveAppServerRuntimes: number;
  activeTurns: number;
  backgroundTerminalProcesses: number;
  activeDescendantAgents: number;
} {
  let liveAppServerRuntimes = 0;
  let activeTurns = 0;
  let backgroundTerminalProcesses = 0;
  let activeDescendantAgents = 0;
  for (const agent of agents.values()) {
    const status = agent.getRuntimeStatus?.();
    if (!status) continue;
    liveAppServerRuntimes += Math.max(0, status.liveRuntimes);
    activeTurns += Math.max(0, status.activeTurns);
    backgroundTerminalProcesses += Math.max(0, status.backgroundTerminals);
    activeDescendantAgents += Math.max(0, status.activeDescendants);
  }
  return {
    liveAppServerRuntimes,
    activeTurns,
    backgroundTerminalProcesses,
    activeDescendantAgents,
  };
}

export const acpTestInternals = {
  instanceId: ACP_INSTANCE_ID,
  publishLimitNoticeAfterHold,
  signInRenewable,
  releaseRenewedSignInHolds,
  takeSignInHoldBaseline,
  signInHoldStart,
  retryWithdrawnProjections,
  harnessKilledFailure,
  loadAgentMemoryContext,
  handleAcpAttentionRequest,
  persistAttentionResponseProjection,
  handleAcpControlRequest,
  executeAcpRequest,
  handleInterruptRequest,
  processPendingAcpInterruptsOnce,
  reportSupersededRecovery,
  reportFailedAgentMessageTurn,
  registerInterruptAgentForTests: (
    key: string,
    projectId: string,
    agent: AcpAgent,
    harness: boolean,
  ) => {
    agents.set(key, agent);
    agentProjectIds.set(agent, projectId);
    if (harness) harnessAgents.add(agent);
    return () => agents.delete(key);
  },
  handleAcpSteerRequest,
  assertRunningJobSteerPrincipal,
  runQueuedAcpJob,
  asyncAttentionNotificationMetadata,
  deliverAsyncAttentionAnswer,
  initializeAcpRuntime,
  processPendingAcpSteersOnce,
  cancelDelayedAcpQueueWake,
  detachedWorkerCanClaimQueuedJob,
  enqueueFailureRecoveryContinuation,
  failureRecoveryDirective,
  recoverPendingFailureRecoveryIntents,
  hasOtherWorkerRunningAcpTurn,
  workerRowStillLikelyOwnsTurns,
  nextQueuedAcpJobForThread,
  noteDetachedWorkerQueuePoll,
  setDetachedWorkerContextForTests: (
    context: DetachedWorkerContext | null,
  ): void => {
    currentDetachedWorkerContext = context;
  },
  kickQueuedAcpJobsForThread,
  scheduleQueuedAcpJobThreadRetry,
  queuedAcpJobThreadRetryCount: () => queuedAcpJobThreadRetryTimers.size,
  cancelQueuedAcpJobThreadRetries,
  scheduleNextDelayedAcpQueueWake,
  delayedAcpQueueWakeAt: () => delayedAcpQueueWakeAt,
  persistAcpGuidanceDeliveryProjection,
  persistQueuedUserMessageProjection,
  prepareQueuedUserMessageForExecution,
  guidanceFitsTurn,
  terminalTurnNeedsPeriodicRepair,
  waitForChatWriterDisposal,
};

function withComputerNote(prompt: string, note: string): string {
  return note ? `${prompt}\n\n${note}` : prompt;
}
